#!/usr/bin/env python3
"""Rebuild www/docs/index.js from the kit notes in www/docs/notes and the PDFs in www/docs/pdf.
Needs: python3 (stdlib only) + pdftotext (poppler-utils).
Not needed to USE the kit - only to rebake the built-in index.
(You can also add PDFs straight from the Docs page in the browser, no Python.)

* Kit notes (.txt / .md): each "## " section is ONE passage, never split, so Ask the Manuals can show it in
  full. They get a ranking boost and Ask the Manuals lists them first. A note whose header (the lines before
  its first "## ") says "needs-review" is tagged review=True; the page labels it as awaiting review.
* PDFs: pages chunked to ~900 characters with a 150-character overlap.
* tools/superseded-passages.json: PDF passages known to be outdated (e.g. the 2002 US Army constricting band
  for snake bite) are dropped from the index. One data file; each entry names a PDF and the phrases that mark
  the passage. The build prints how many passages each entry dropped."""
import json, os, re, subprocess, sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PDF_DIR = os.path.join(ROOT, "www", "docs", "pdf")
NOTES_DIR = os.path.join(ROOT, "www", "docs", "notes")
OUT = os.path.join(ROOT, "www", "docs", "index.js")
SUPERSEDED = os.path.join(ROOT, "tools", "superseded-passages.json")
CHUNK, OVERLAP = 900, 150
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


def pages(path):
    txt = subprocess.run(["pdftotext", "-layout", path, "-"], capture_output=True, text=True).stdout
    return txt.split("\f")


def chunks(text):
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\.{4,}", " ", text)  # TOC leaders
    text = re.sub(r"\n\s*\n+", "\n", text).strip()
    i = 0
    while i < len(text):
        j = min(len(text), i + CHUNK)
        if j < len(text):
            k = text.rfind(" ", i + CHUNK - 200, j)
            j = k if k > i else j
        yield text[i:j].strip()
        if j >= len(text): break
        i = j - OVERLAP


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


def build(notes_dir=NOTES_DIR, pdf_dir=PDF_DIR, rules=None, titles=None, read_pages=pages):
    rules = load_superseded() if rules is None else rules
    titles = load_titles() if titles is None else titles
    docs, out, dropped = [], [], {i: 0 for i in range(len(rules))}
    if os.path.isdir(notes_dir):
        for fn in sorted(os.listdir(notes_dir)):
            if not fn.lower().endswith((".md", ".txt")): continue
            with open(os.path.join(notes_dir, fn), encoding="utf-8") as fh:
                title, cs = note_passages(fn, fh.read())
            docs.append({"file": fn, "title": title}); out.extend(cs)
            print(f"{fn}: {len(cs)} passages", file=sys.stderr)
    for fn in sorted(os.listdir(pdf_dir)) if os.path.isdir(pdf_dir) else []:
        if not fn.lower().endswith(".pdf"): continue
        docs.append({"file": fn, "title": titles.get(fn, fn[:-4])})
        n = 0
        for pno, ptxt in enumerate(read_pages(os.path.join(pdf_dir, fn)), 1):
            for c in chunks(ptxt):
                if len(c) <= 80: continue
                r = superseded_by(fn, c, rules)
                if r is not None:
                    dropped[rules.index(r)] += 1; continue
                out.append({"f": fn, "p": pno, "t": c}); n += 1
        print(f"{fn}: {n} chunks", file=sys.stderr)
    for i, r in enumerate(rules):
        print(f"superseded: {r['file']} {r['contains']}: dropped {dropped[i]} passage(s)", file=sys.stderr)
    return {"docs": docs, "chunks": out}, dropped


def main():
    index, _ = build()
    with open(OUT, "w", encoding="utf-8") as fh:
        fh.write("window.DOCS_INDEX = ")
        json.dump(index, fh, ensure_ascii=False)
        fh.write(";\n")
    print(f"wrote {OUT}: {len(index['chunks'])} passages from {len(index['docs'])} documents", file=sys.stderr)


if __name__ == "__main__":
    main()
