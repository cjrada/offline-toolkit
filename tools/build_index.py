#!/usr/bin/env python3
"""Rebuild www/docs/index.js from the kit notes in www/docs/notes and the PDFs in www/docs/pdf.
Needs: python3 (stdlib only) + pdftotext (poppler-utils); node to embed (kit builds).
Not needed to USE the kit - only to rebake the built-in index.
(You can also add PDFs straight from the Docs page in the browser, no Python.)

* Kit notes (.txt / .md): each "## " section is ONE passage, never split, so Ask the Manuals can show it in
  full. They get a ranking boost and Ask the Manuals lists them first. A note whose header (the lines before
  its first "## ") says "needs-review" is tagged review=True; the page labels it as awaiting review.
* PDFs: converted to clean Markdown pages by tools/convert_pdf.py (cached by content hash + converter version),
  checked by its quality gate (empty, garbled pages and broken tables are left out and reported in
  www/docs/index-report.json), then chunked: up to ~900 characters, never across a section or a page, tables kept
  with their header row, long paragraphs cut with a 150-character overlap. Each chunk has file, page and section.
* Embeddings: every chunk is embedded by tools/embed_index.mjs with the kit's fixed embedding model
  (www/docs/embed/embedding.json) into www/docs/vectors.bin; the index's manifest records the converter,
  chunking settings and embedding model, and the page refuses vectors whose manifest does not match the model.
* tools/superseded-passages.json: PDF passages known to be outdated (e.g. the 2002 US Army constricting band
  for snake bite) are dropped from the index. One data file; each entry names a PDF and the phrases that mark
  the passage. The build prints how many passages each entry dropped."""
import json, os, re, subprocess, sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))   # convert_pdf (run with python -I, which leaves the script folder out)
PDF_DIR = os.path.join(ROOT, "www", "docs", "pdf")
NOTES_DIR = os.path.join(ROOT, "www", "docs", "notes")
OUT = os.path.join(ROOT, "www", "docs", "index.js")
SUPERSEDED = os.path.join(ROOT, "tools", "superseded-passages.json")
CHUNK, OVERLAP, MIN_CHUNK = 900, 150, 80   # chunking settings: recorded in the index manifest
NOTE_BOOST = 1.6


def load_titles():
    # Display titles of the PDFs. Kept in tools/, not next to the PDFs, so the PDF shelf (a directory listing of
    # www/docs/pdf/) shows only PDFs. An old www/docs/pdf/titles.json is still read, and wins, if present.
    titles = {}
    for f in (os.path.join(ROOT, "tools", "pdf-titles.json"), os.path.join(PDF_DIR, "titles.json")):
        if os.path.exists(f):
            with open(f, encoding="utf-8") as fh:
                titles.update(json.load(fh))
    return titles


def chunks(text, size=None, overlap=None):
    """A long paragraph -> pieces of about `size` characters, cut at a space, each repeating the last `overlap`
    characters of the one before."""
    size, overlap = size or CHUNK, overlap or OVERLAP
    text = re.sub(r"\s+", " ", text).strip()
    i = 0
    while i < len(text):
        j = min(len(text), i + size)
        if j < len(text):
            k = text.rfind(" ", i + size - 200, j)
            j = k if k > i else j
        yield text[i:j].strip()
        if j >= len(text): break
        k = text.find(" ", max(i + 1, j - overlap), j)         # the overlap starts at a word; always move forward
        i = k + 1 if k > i else j


def table_pieces(table, size):
    """A Markdown table longer than `size` -> row groups, each headed by the table's header row."""
    rows = table.splitlines()
    head, body, out, cur = rows[:2], rows[2:], [], []
    for r in body:
        if cur and len("\n".join(head + cur + [r])) > size:
            out.append("\n".join(head + cur)); cur = []
        cur.append(r)
    return out + ["\n".join(head + cur)] if cur else out or [table]


def page_chunks(md, section="", size=None, min_chars=None):
    """One converted page (Markdown) -> ([(section, text)], section at the end of the page).
    Paragraphs and tables are packed into chunks of up to `size` characters; a chunk never spans two sections or
    two pages, a table is never split from its header row, and a section's first chunk starts with its heading.
    The section carries over to the next page until a new heading."""
    size, min_chars = size or CHUNK, min_chars or MIN_CHUNK
    out, cur, head = [], [], None

    def flush():
        nonlocal cur, head
        text = "\n".join(([head] if head else []) + cur).strip()
        if cur:
            if len(text) < min_chars and out and out[-1][0] == section:
                out[-1] = (section, out[-1][1] + "\n" + text)     # a short tail joins the chunk before it
            elif len(text.split()) >= 3:                           # a stray label or page mark is dropped
                out.append((section, text))
            head = None
        cur = []

    for b in (x.strip() for x in md.split("\n\n")):
        if not b: continue
        if re.match(r"^#{1,6} ", b):
            flush()
            section = head = b.lstrip("#").strip()
            continue
        pieces = table_pieces(b, size) if b.startswith("|") else [b] if len(b) <= size else list(chunks(b, size))
        for piece in pieces:
            if cur and len("\n".join(([head] if head else []) + cur + [piece])) > size:
                flush()
            cur.append(piece)
    flush()
    return out, section


def note_passages(fn, body):
    """A kit note -> (title, [chunk]): one chunk per "## " section, whole."""
    title = body.splitlines()[0].lstrip("# ").strip()
    secs = re.split(r"\n(?=## )", body)
    review = "needs-review" in secs[0]
    out = []
    for sec in secs[1:]:
        head = sec.splitlines()[0].lstrip("# ").strip()
        t = re.sub(r"[ \t]+", " ", re.sub(r"\n\s*\n+", "\n", sec)).strip()
        c = {"f": fn, "p": head, "t": t, "u": "notes/" + fn, "boost": NOTE_BOOST}
        if review: c["review"] = True
        out.append(c)
    return title, out


def load_superseded(path=SUPERSEDED):
    if not os.path.exists(path): return []
    with open(path, encoding="utf-8") as fh:
        rules = json.load(fh)["passages"]
    for r in rules:
        if not r.get("file") or not r.get("contains"):
            raise SystemExit(f"{path}: every entry needs 'file' and 'contains': {r}")
    return rules


def superseded_by(fn, text, rules):
    """The first rule that marks this passage as superseded, or None. Phrases match case-insensitively,
    across line breaks and repeated spaces."""
    flat = re.sub(r"\s+", " ", text).lower()
    for r in rules:
        if r["file"] == fn and any(re.sub(r"\s+", " ", p).lower() in flat for p in r["contains"]):
            return r
    return None


def convert_pdf_pages(cache):
    """The default PDF reader: tools/convert_pdf.py, through its cache. -> path -> (doc, cache hit)."""
    import convert_pdf
    return lambda path: convert_pdf.convert_cached(path, cache, log=lambda m: print(m, file=sys.stderr))


def chunking_settings():
    return {"chunk_chars": CHUNK, "overlap_chars": OVERLAP, "min_chars": MIN_CHUNK, "split": "section, page, paragraph; tables keep their header row"}


def build(notes_dir=NOTES_DIR, pdf_dir=PDF_DIR, rules=None, titles=None, read_pdf=None, cache=None):
    """-> (index, dropped, report). index = {"docs", "chunks", "manifest"}; a PDF chunk is
    {"f": file, "p": page, "s": section, "t": text}. Every PDF goes through the quality gate (convert_pdf.gate):
    only the pages it passes are chunked, and the report lists each PDF's status and problems."""
    import convert_pdf
    rules = load_superseded() if rules is None else rules
    titles = load_titles() if titles is None else titles
    read_pdf = read_pdf or convert_pdf_pages(cache)
    docs, out, dropped, report = [], [], {i: 0 for i in range(len(rules))}, []
    if os.path.isdir(notes_dir):
        for fn in sorted(os.listdir(notes_dir)):
            if not fn.lower().endswith((".md", ".txt")): continue
            with open(os.path.join(notes_dir, fn), encoding="utf-8") as fh:
                title, cs = note_passages(fn, fh.read())
            docs.append({"file": fn, "title": title}); out.extend(cs)
            print(f"{fn}: {len(cs)} passages", file=sys.stderr)
    converter = None
    for fn in sorted(os.listdir(pdf_dir)) if os.path.isdir(pdf_dir) else []:
        if not fn.lower().endswith(".pdf"): continue
        doc, hit = read_pdf(os.path.join(pdf_dir, fn))
        converter = converter or doc.get("converter")
        g = convert_pdf.gate(doc["pages"])
        entry = {"file": fn, "sha256": doc.get("pdf_sha256"), "cached": hit, "status": g["status"],
                 "pages": len(doc["pages"]), "usable_pages": len(g["pages"]), "problems": g["problems"], "chunks": 0}
        report.append(entry)
        if g["status"] == "failed":
            print(f"{fn}: FAILED the quality gate, not indexed ({g['problems'][-1]['detail']})", file=sys.stderr)
            continue
        docs.append({"file": fn, "title": titles.get(fn, fn[:-4])})
        section = ""
        for p in g["pages"]:
            cs, section = page_chunks(p["md"], section)
            for s, t in cs:
                r = superseded_by(fn, t, rules)
                if r is not None:
                    dropped[rules.index(r)] += 1; continue
                out.append({"f": fn, "p": p["page"], "s": s, "t": t}); entry["chunks"] += 1
        flags = f", {len(g['problems'])} problem(s) flagged" if g["problems"] else ""
        print(f"{fn}: {entry['chunks']} chunks from {entry['usable_pages']}/{entry['pages']} pages"
              f"{' (cached text)' if hit else ''}{flags}", file=sys.stderr)
    for i, r in enumerate(rules):
        print(f"superseded: {r['file']} {r['contains']}: dropped {dropped[i]} passage(s)", file=sys.stderr)
    manifest = {"format": 2, "converter": converter or convert_pdf.converter_info(), "chunking": chunking_settings(),
                "embedding": None, "vectors": None}
    return {"docs": docs, "chunks": out, "manifest": manifest}, dropped, report


NODE_MIN = (22, 12)   # tested; node 18 cannot load the kit's ES modules (.js files without "type": "module")


def check_node(run=subprocess.run):
    try:
        v = run(["node", "-p", "process.versions.node"], capture_output=True, text=True).stdout.strip()
        got = tuple(int(x) for x in v.split(".")[:2])
    except (OSError, ValueError):
        raise SystemExit("node is needed to embed the index (node %d.%d or newer)" % NODE_MIN)
    if got < NODE_MIN:
        raise SystemExit(f"node {v} is too old to embed the index: node {NODE_MIN[0]}.{NODE_MIN[1]} or newer is needed")


def embed(index, docs_dir, run=subprocess.run):
    """Embed every chunk with the kit's embedding model (tools/embed_index.mjs, the same code and model the page
    uses for questions). Writes <docs_dir>/vectors.bin and fills index["manifest"]. -> True, or False when the kit
    has no embedding model (www/docs/embed/embedding.json or its files missing)."""
    cfg = os.path.join(docs_dir, "embed", "embedding.json")
    if not os.path.exists(cfg):
        return False
    check_node(run)
    tmp = os.path.join(docs_dir, ".chunks.json")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(index["chunks"], fh, ensure_ascii=False)
    try:
        r = run(["node", os.path.join(ROOT, "tools", "embed_index.mjs"), "--docs", docs_dir, "--chunks", tmp],
                capture_output=True, text=True)
    finally:
        os.remove(tmp)
    sys.stderr.write(r.stderr or "")
    if r.returncode == 3:      # model files not in this checkout (a kit build downloads them)
        return False
    if r.returncode != 0:
        raise SystemExit("embedding the index failed (tools/embed_index.mjs)")
    res = json.loads(r.stdout)
    index["manifest"]["embedding"], index["manifest"]["vectors"] = res["embedding"], res["vectors"]
    return True


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(description="Rebuild www/docs/index.js (and vectors.bin) from the kit notes and PDFs.")
    ap.add_argument("--cache", default=os.environ.get("KIT_CONVERT_CACHE") or os.path.join(ROOT, "dist", "cache", "converted"),
                    help="converted-text cache (default dist/cache/converted)")
    ap.add_argument("--require-embeddings", action="store_true", help="fail if the embedding model is not in the kit (kit builds)")
    a = ap.parse_args(argv)
    index, _, report = build(cache=a.cache)
    docs_dir = os.path.dirname(OUT)
    if not embed(index, docs_dir):
        if a.require_embeddings:
            raise SystemExit("no embedding model in www/docs/embed (it is a kit-manifest item): cannot build the vector index")
        print("note: no embedding model here: keyword search only (a kit build embeds the index)", file=sys.stderr)
        if os.path.exists(os.path.join(docs_dir, "vectors.bin")): os.remove(os.path.join(docs_dir, "vectors.bin"))
    with open(OUT, "w", encoding="utf-8") as fh:
        fh.write("window.DOCS_INDEX = ")
        json.dump(index, fh, ensure_ascii=False)
        fh.write(";\n")
    with open(os.path.join(docs_dir, "index-report.json"), "w", encoding="utf-8") as fh:
        json.dump({"manifest": index["manifest"], "documents": report}, fh, indent=1, ensure_ascii=False)
        fh.write("\n")
    bad = [d for d in report if d["status"] != "ok"]
    for d in bad:
        print(f"quality gate: {d['file']}: {d['status']}: " + "; ".join(
            f"p{x['page']} {x['problem']} ({x['detail']})" if x["page"] else f"{x['problem']} ({x['detail']})" for x in d["problems"][:8])
            + (" ..." if len(d["problems"]) > 8 else ""), file=sys.stderr)
    print(f"wrote {OUT}: {len(index['chunks'])} passages from {len(index['docs'])} documents"
          f" ({'embedded' if index['manifest']['vectors'] else 'no vectors'}); report: www/docs/index-report.json", file=sys.stderr)


if __name__ == "__main__":
    main()
