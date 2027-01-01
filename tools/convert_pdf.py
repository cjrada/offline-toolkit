#!/usr/bin/env python3
"""Build-time PDF -> clean Markdown, one entry per page, for the manuals index (tools/build_index.py).
Needs: python3 (stdlib only) + pdftotext (poppler-utils), the tool the index always used.

  python3 tools/convert_pdf.py FILE.pdf [--cache DIR]   # print the Markdown, page by page, and the gate result

How: `pdftotext -bbox-layout` gives every page as blocks of lines in reading order (so two-column pages are not
interleaved), with the size and position of each line. From that:
  * headings: a short block whose lines are clearly taller than the document's body text, or a short ALL-CAPS
    block, becomes a Markdown heading (#, ## or ###, by size);
  * tables: lines of different blocks that sit on the same baseline, two or more rows of them, become one
    Markdown table (pdftotext's reading order would list every cell on its own line);
  * page furniture: running headers and footers (the same text at the top or bottom of many pages) and page
    numbers are dropped; hyphenated line breaks are joined, ligatures and TOC leader dots cleaned up.
Page boundaries are kept: the result is a list of pages, page n is the PDF's page n.

Quality gate (gate()): a page that is empty or near-empty (a scan, a picture) or garbled (mis-encoded fonts,
mojibake, control characters) is left out of the index; a table that could not be put back together (ragged rows,
or a run of orphaned cell fragments) is dropped from its page. Each is reported. A PDF with fewer than half of its
pages usable fails and is not indexed at all. Nothing is patched up later: what the gate lets through is the text.

Cache (convert_cached()): the converted pages are stored as <cache>/<sha256 of the PDF>-<converter key>.json, so a
PDF is only converted again when its content or the converter (this file's CONVERTER_VERSION, or poppler's
version) changes. Chunking and embedding settings are not part of the key: changing them re-chunks and re-embeds
from the cached text."""
import hashlib, json, os, re, subprocess, sys, unicodedata
import xml.etree.ElementTree as ET
from statistics import median

CONVERTER = "pdftotext -bbox-layout + tools/convert_pdf.py"
CONVERTER_VERSION = "2"    # bump whenever a change here changes the converted text: every PDF is converted again
NS = "{http://www.w3.org/1999/xhtml}"

HEADING_RATIO = 1.15       # a line this much taller than the body text is a heading
FURNITURE_BAND = 0.08      # top / bottom share of the page where running headers and footers live
MIN_LETTERS = 40           # fewer letters than this on a page: empty / near-empty
MIN_WORDLIKE = 0.6         # share of tokens that must look like words, numbers or punctuation
MAX_BAD_CHARS = 0.01       # share of U+FFFD, control, private-use characters or mojibake marks
MIN_USABLE = 0.5           # a PDF with fewer usable pages than this fails


# ---------------------------------------------------------------- converter identity
def poppler_version(run=subprocess.run):
    try:
        r = run(["pdftotext", "-v"], capture_output=True, text=True)
        m = re.search(r"version\s+([\w.]+)", (r.stderr or "") + (r.stdout or ""))
        return m.group(1) if m else "unknown"
    except OSError:
        return "missing"


def converter_info(run=subprocess.run):
    return {"name": CONVERTER, "version": CONVERTER_VERSION, "poppler": poppler_version(run)}


def converter_key(info):
    return hashlib.sha256(json.dumps(info, sort_keys=True).encode()).hexdigest()[:12]


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for b in iter(lambda: fh.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


# ---------------------------------------------------------------- parse pdftotext -bbox-layout
_XML_BAD = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f]")


def parse_bbox(xhtml):
    """-> [{"w", "h", "blocks": [[line, ...], ...]}], line = {"x0", "y0", "x1", "y1", "text", "n"} (n: words)."""
    root = ET.fromstring(_XML_BAD.sub("\ufffd", xhtml))   # a control character is garbling: keep it visible to the gate
    pages = []
    for pg in root.iter(NS + "page"):
        blocks = []
        for bl in pg.iter(NS + "block"):
            lines = []
            for ln in bl.iter(NS + "line"):
                words = [w.text or "" for w in ln.iter(NS + "word")]
                if not words: continue
                lines.append({k: float(ln.get(a)) for k, a in (("x0", "xMin"), ("y0", "yMin"), ("x1", "xMax"), ("y1", "yMax"))}
                             | {"text": " ".join(words), "n": len(words)})
            if lines: blocks.append(lines)
        pages.append({"w": float(pg.get("width")), "h": float(pg.get("height")), "blocks": blocks})
    return pages


def run_pdftotext(path, run=subprocess.run):
    r = run(["pdftotext", "-bbox-layout", "-enc", "UTF-8", path, "-"], capture_output=True)
    if r.returncode != 0:
        raise RuntimeError(f"pdftotext failed on {path}: {(r.stderr or b'').decode(errors='replace').strip()[:300]}")
    return r.stdout.decode("utf-8", errors="replace")


# ---------------------------------------------------------------- page text
# Bullets that symbol fonts (Symbol, Wingdings) put in the Private Use Area: they are bullets, not garbling.
PUA_BULLETS = dict.fromkeys(map(ord, "\uf0b7\uf0a7\uf0a8\uf0d8\uf0e0\uf06e\uf076\uf0fc\uf0f0\uf0de\uf02d"), "•")
# Symbol-font signs, which such fonts also put at U+F000 + their code: degree, plus-minus, less/greater or equal, times.
PUA_BULLETS.update({0xF0B0: "°", 0xF0B1: "±", 0xF0A3: "≤", 0xF0B3: "≥", 0xF0B4: "×"})
# A line that is only a list marker: a bullet, "(8)", "c.", "2)", "4-9.", "iv.".
MARKER = re.compile(r"^(?:[•▪●◦·*–-]|\(?\d{1,3}[.)]|\(?[a-zA-Z][.)]|\([0-9a-zA-Z]{1,4}\)|\d{1,2}-\d{1,3}\.?|[ivxIVX]{1,5}[.)])$")


def clean(s):
    # Ligatures (fi, fl, ...) and full-width forms to plain letters; symbol-font bullets; TOC leader dots; spacing.
    s = s.translate(PUA_BULLETS)
    s = "".join(unicodedata.normalize("NFKC", ch) if "\ufb00" <= ch <= "\ufb4f" or "\uff01" <= ch <= "\uff5e" else ch for ch in s)
    s = re.sub(r"(?:\s?\.){4,}", " ", s)
    return re.sub(r"[ \t\u00a0]+", " ", s).strip()


def height(ln):
    return ln["y1"] - ln["y0"]


def norm_furniture(t):
    return re.sub(r"\d+", "#", t.lower()).strip()


PAGE_NO = re.compile(r"^(?:page\s+)?(?:\d{1,4}|[ivxlc]{1,6})(?:\s+of\s+\d{1,4})?$|^[\w-]{0,6}\s?\d{1,4}$", re.I)


def furniture(pages):
    """Normalized texts of running headers / footers: seen in the top or bottom band of many pages."""
    seen = {}
    for pg in pages:
        texts = set()
        for bl in pg["blocks"]:
            for ln in bl:
                if ln["y1"] < pg["h"] * FURNITURE_BAND or ln["y0"] > pg["h"] * (1 - FURNITURE_BAND):
                    texts.add(norm_furniture(ln["text"]))
        for t in texts: seen[t] = seen.get(t, 0) + 1
    need = max(3, len(pages) // 2)
    return {t for t, n in seen.items() if n >= need}


def is_furniture(ln, pg, repeated):
    if not (ln["y1"] < pg["h"] * FURNITURE_BAND or ln["y0"] > pg["h"] * (1 - FURNITURE_BAND)):
        return False
    return norm_furniture(ln["text"]) in repeated or bool(PAGE_NO.match(ln["text"].strip()))


def merge_markers(blocks):
    """A hanging-indent list item: its marker ("•", "(8)", "c.") is often a block of its own on the line's
    baseline. Put the marker back at the start of the line to its right, so the item is one line (not a two-cell
    table row)."""
    # Matched by the top of the line, not its middle: some fonts report boxes that reach far below the text.
    lines = [ln for bl in blocks for ln in bl]
    gone = set()
    for m in lines:
        if not MARKER.match(clean(m["text"])): continue
        h = height(m)
        right = [ln for ln in lines if id(ln) not in gone and ln is not m and ln["x0"] >= m["x1"] - 1
                 and ln["x0"] - m["x1"] <= 4 * h and abs(ln["y0"] - m["y0"]) <= 0.5 * h]
        if right:
            ln = min(right, key=lambda l: (abs(l["y0"] - m["y0"]), l["x0"]))
            ln["text"], ln["x0"], ln["n"] = m["text"] + " " + ln["text"], m["x0"], ln["n"] + 1
            gone.add(id(m))
    return [b for b in ([ln for ln in bl if id(ln) not in gone] for bl in blocks) if b]


def cell_block(bl):
    # A table cell, or a column of cells: at most three lines, or only short lines. A column of prose has long lines.
    return len(bl) <= 3 or all(ln["n"] <= 5 for ln in bl)


def find_tables(blocks):
    """Rows: lines of two or more different cell blocks on one baseline; a table: two or more such rows in a row.
    -> [[row, ...]], row = [(block index, line)] sorted left to right."""
    cand = [(bi, ln) for bi, bl in enumerate(blocks) if cell_block(bl) for ln in bl]
    cand.sort(key=lambda c: (c[1]["y0"] + c[1]["y1"]) / 2)
    rows, cur = [], []
    for c in cand:
        mid = (c[1]["y0"] + c[1]["y1"]) / 2
        if cur and abs(mid - (cur[0][1]["y0"] + cur[0][1]["y1"]) / 2) <= 0.4 * min(height(c[1]), height(cur[0][1])):
            cur.append(c)
        else:
            if cur: rows.append(cur)
            cur = [c]
    if cur: rows.append(cur)
    tables, run, cols = [], [], []

    def close():
        if sum(len(r) >= 2 for r in run) >= 2: tables.append(list(run))
        run.clear(); cols.clear()
    over = lambda ln, c: ln["x0"] < c[1] and ln["x1"] > c[0]
    for r in rows:
        r = sorted(r, key=lambda c: c[1]["x0"])
        if run and r[0][1]["y0"] - max(ln["y1"] for _, ln in run[-1]) > 3 * height(r[0][1]):
            close()                                                  # too far below: a new table
        if len(r) >= 2 and len({bi for bi, _ in r}) == len(r) and all(x[1]["x1"] <= y[1]["x0"] for x, y in zip(r, r[1:])):
            if any(sum(over(ln, c) for c in cols) > 1 for _, ln in r):
                close()                                              # cells across the columns so far: not this table
            run.append(r)
            for _, ln in r:
                c = next((c for c in cols if over(ln, c)), None)
                if c: c[0], c[1] = min(c[0], ln["x0"]), max(c[1], ln["x1"])
                else: cols.append([ln["x0"], ln["x1"]])
        elif (run and len(r) == 1 and sum(over(r[0][1], c) for c in cols) == 1
              and r[0][1]["y0"] - max(ln["y1"] for _, ln in run[-1]) <= 0.5 * height(r[0][1])):
            run.append(r)                                            # a wrapped cell's next line, in one column
        else:
            close()
    close()
    return tables


def render_table(rows):
    """-> (markdown, broken). Columns from the cells' horizontal extents; a table whose rows mostly miss cells is
    taken as mis-assembled (broken)."""
    cols = []   # [x0, x1]
    for r in rows:
        for _, ln in r:
            for c in cols:
                if ln["x0"] < c[1] and ln["x1"] > c[0]:
                    c[0], c[1] = min(c[0], ln["x0"]), max(c[1], ln["x1"]); break
            else:
                cols.append([ln["x0"], ln["x1"]])
    cols.sort()
    base = []   # one entry per baseline: (cells, top, bottom)
    for r in rows:
        cells = [""] * len(cols)
        for _, ln in r:
            k = next(j for j, c in enumerate(cols) if ln["x0"] < c[1] and ln["x1"] > c[0])
            cells[k] = (cells[k] + " " + clean(ln["text"])).strip()
        base.append((cells, min(ln["y0"] for _, ln in r), max(ln["y1"] for _, ln in r)))
    # Cells that wrap over several lines: when the gaps between baselines are of two kinds, the small ones are lines
    # of one row and the large ones are between rows; a baseline with no first cell, set at line spacing (gap of at
    # most half a line), also continues the row above.
    gaps = [b[1] - a[2] for a, b in zip(base, base[1:])]
    split = min(gaps) * 1.6 + 1 if gaps else 0
    wrapped = bool(gaps) and max(gaps) > split
    logical = []
    for i, (cells, top, bottom) in enumerate(base):
        if logical and ((wrapped and gaps[i - 1] <= split) or (not cells[0] and gaps[i - 1] <= 0.5 * (bottom - top))):
            logical[-1] = [(x + " " + y).strip() for x, y in zip(logical[-1], cells)]
        else:
            logical.append(cells)
    out, short = [], 0
    for i, cells in enumerate(logical):
        short += any(not c for c in cells)
        out.append("| " + " | ".join(c.replace("|", "/") for c in cells) + " |")
        if i == 0: out.append("|" + " --- |" * len(cols))
    return "\n".join(out), short * 2 > len(logical)


def heading_levels(pages, body):
    sizes = sorted({round(height(ln) * 2) / 2 for pg in pages for bl in pg["blocks"] for ln in bl
                    if height(ln) >= body * HEADING_RATIO}, reverse=True)
    return {s: min(i + 1, 3) for i, s in enumerate(sizes)}


def block_text(lines):
    out = ""
    for ln in lines:
        t = clean(ln["text"])
        if not t: continue
        if re.match(r"^[•▪●◦·*–-]\s*\S", t):
            out += "\n- " + re.sub(r"^[•▪●◦·*–-]\s*", "", t)
        elif re.search(r"[A-Za-z]-$", out) and t[:1].islower():
            out = out[:-1] + t                       # hyphenated line break
        else:
            out += (" " if out and not out.endswith("\n") else "") + t
    return out.strip()


def bbox(bl):
    return (min(l["x0"] for l in bl), min(l["y0"] for l in bl), max(l["x1"] for l in bl), max(l["y1"] for l in bl))


def gaps(spans, lo, hi):
    """Free stretches (a, b) between lo and hi that no span covers."""
    out, cur = [], lo
    for a, b in sorted(spans):
        if a > cur: out.append((cur, a))
        cur = max(cur, b)
    if hi > cur: out.append((cur, hi))
    return [(a, b) for a, b in out if a > lo and b < hi]


def reading_order(blocks, min_gutter=6.0):
    """Blocks in reading order by recursive XY-cut: split at a vertical gutter (columns, left to right) when one runs
    through the whole region, else at a horizontal gap (top to bottom). pdftotext's own order alternates between
    columns when their paragraphs are staggered."""
    if len(blocks) <= 1: return list(blocks)
    bb = [bbox(b) for b in blocks]
    x0, y0, x1, y1 = min(b[0] for b in bb), min(b[1] for b in bb), max(b[2] for b in bb), max(b[3] for b in bb)
    for axis, (lo, hi), need in ((0, (x0, x1), min_gutter), (1, (y0, y1), 0.0)):
        g = [(a, b) for a, b in gaps([(b[axis], b[axis + 2]) for b in bb], lo, hi) if b - a >= need]
        if g:
            cut = max(g, key=lambda ab: ab[1] - ab[0])
            mid = (cut[0] + cut[1]) / 2
            first = [bl for bl, b in zip(blocks, bb) if b[axis + 2] <= mid]
            second = [bl for bl, b in zip(blocks, bb) if b[axis + 2] > mid]
            return reading_order(first, min_gutter) + reading_order(second, min_gutter)
    return sorted(blocks, key=lambda bl: (bbox(bl)[1], bbox(bl)[0]))


def is_orphan(text):
    # A loose table cell; a list item ("(2) Redness.", "- Nuts") is not one.
    return len(text.split()) <= 3 and "\n" not in text and not MARKER.match(text.split()[0]) and not text.startswith("- ")


def page_markdown(pg, body, levels, repeated):
    """-> (markdown, problems) for one page."""
    blocks = [b for b in ([dict(ln) for ln in bl if not is_furniture(ln, pg, repeated)] for bl in pg["blocks"]) if b]
    blocks = reading_order(merge_markers(blocks))
    tables, problems = find_tables(blocks), []
    in_table = {id(ln): ti for ti, t in enumerate(tables) for r in t for _, ln in r}
    first_block = {ti: min(bi for r in t for bi, _ in r) for ti, t in enumerate(tables)}
    parts = []   # (kind, text): kind heading / para / table
    for bi, bl in enumerate(blocks):
        for ti, b in first_block.items():
            if b == bi:
                md, broken = render_table(tables[ti])
                if broken: problems.append({"problem": "broken-table", "detail": md.splitlines()[0][:80]})
                else: parts.append(("table", md))
        rest = [ln for ln in bl if id(ln) not in in_table]
        if not rest: continue
        text = block_text(rest)
        if not text: continue
        h = median(height(ln) for ln in rest)
        caps = text.isupper() and len(re.findall(r"[A-Z]{2,}", text)) >= 1 and len(text.split()) <= 8
        if len(rest) <= 3 and len(text) <= 120 and (h >= body * HEADING_RATIO or caps) and re.search(r"[A-Za-z]{2}", text):
            lvl = levels.get(round(h * 2) / 2, 3) if h >= body * HEADING_RATIO else 3
            parts.append(("heading", "#" * lvl + " " + text.replace("\n- ", " ")))
        else:
            parts.append(("para", text))
    # Cells that could not be put back into a table: a run of 6+ tiny one-line paragraphs, half of them with a digit.
    out, i = [], 0
    while i < len(parts):
        j = i
        while j < len(parts) and parts[j][0] == "para" and is_orphan(parts[j][1]): j += 1
        run = parts[i:j]
        if len(run) >= 6 and sum(bool(re.search(r"\d", t)) for _, t in run) * 2 >= len(run):   # cells of numbers
            problems.append({"problem": "broken-table", "detail": " / ".join(t for _, t in run[:6])[:80]})
            i = j; continue
        out.extend(parts[i:max(j, i + 1)]); i = max(j, i + 1)
    return "\n\n".join(t for _, t in out), problems


def to_pages(pages):
    """Parsed bbox pages -> [{"page": n, "md": str, "problems": [...]}] (conversion problems only; see gate())."""
    hs = [height(ln) for pg in pages for bl in pg["blocks"] for ln in bl for _ in range(ln["n"])]
    body = median(hs) if hs else 10.0
    levels, repeated = heading_levels(pages, body), furniture(pages)
    out = []
    for n, pg in enumerate(pages, 1):
        md, problems = page_markdown(pg, body, levels, repeated)
        out.append({"page": n, "md": md, "problems": problems})
    return out


def convert(path, run=subprocess.run):
    return to_pages(parse_bbox(run_pdftotext(path, run)))


# ---------------------------------------------------------------- quality gate
BAD_CHAR = re.compile("[\ufffd\x00-\x08\x0b\x0c\x0e-\x1f\ue000-\uf8ff]|\\(cid:\\d+\\)|Ã.|â€|Â")
TOKEN_OK = re.compile(r"""^[("'\[“‘]*(?:[A-Za-z]+(?:['’.-][A-Za-z]+)*|[\d.,:/½¼¾%°-]+[A-Za-z]{0,6}|[A-Za-z]\d+|[-–—•|#*/&+=<>]+)[)"'\]”’.,;:!?%]*$""")


def page_problems(md):
    """Text checks on one converted page: empty / near-empty, garbled or mis-encoded."""
    letters = len(re.findall(r"[A-Za-z]", md))
    if letters < MIN_LETTERS:
        return [{"problem": "empty", "detail": f"{letters} letters"}]
    bad = len(BAD_CHAR.findall(md)) / max(1, len(md))
    toks = [t for t in re.sub(r"[|]", " ", md).split() if t not in "#-"]
    ok = sum(bool(TOKEN_OK.match(t)) for t in toks) / max(1, len(toks))
    if bad > MAX_BAD_CHARS:
        return [{"problem": "garbled", "detail": f"{bad:.1%} bad or mis-encoded characters"}]
    if ok < MIN_WORDLIKE:
        return [{"problem": "garbled", "detail": f"only {ok:.0%} of words look like text"}]
    return []


def gate(pages):
    """-> {"status": ok|flagged|failed, "pages": [usable page dicts], "problems": [{"page", "problem", "detail"}]}.
    Empty and garbled pages are left out; a PDF with fewer than MIN_USABLE of its pages usable fails (no pages)."""
    usable, problems = [], []
    for p in pages:
        probs = page_problems(p["md"])
        problems += [{"page": p["page"], **x} for x in p.get("problems", []) + probs]
        if not probs: usable.append(p)
    if not pages or len(usable) < MIN_USABLE * len(pages):
        return {"status": "failed", "pages": [], "problems": problems +
                [{"page": None, "problem": "too-few-usable-pages", "detail": f"{len(usable)} of {len(pages)} pages usable"}]}
    return {"status": "flagged" if problems else "ok", "pages": usable, "problems": problems}


# ---------------------------------------------------------------- cache
def convert_cached(path, cache_dir, run=subprocess.run, log=lambda *a: None):
    """-> (doc, hit). doc = {"converter", "pdf_sha256", "pages"}. Keyed by the PDF's content hash plus the
    converter key, so a renamed PDF is still a hit and a changed one (or a new converter) is converted again."""
    info, sha = converter_info(run), sha256_file(path)
    fn = os.path.join(cache_dir, f"{sha}-{converter_key(info)}.json") if cache_dir else None
    if fn and os.path.exists(fn):
        with open(fn, encoding="utf-8") as fh:
            return json.load(fh), True
    log(f"converting {os.path.basename(path)}")
    doc = {"converter": info, "pdf_sha256": sha, "pages": convert(path, run)}
    if fn:
        os.makedirs(cache_dir, exist_ok=True)
        with open(fn + ".part", "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False)
        os.replace(fn + ".part", fn)
    return doc, False


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser(description="Convert a PDF to clean Markdown pages and run the quality gate.")
    ap.add_argument("pdf")
    ap.add_argument("--cache")
    a = ap.parse_args(argv)
    doc, hit = convert_cached(a.pdf, a.cache)
    for p in doc["pages"]:
        print(f"<!-- page {p['page']} -->\n{p['md']}\n")
    g = gate(doc["pages"])
    print(json.dumps({"status": g["status"], "cached": hit, "problems": g["problems"]}, indent=1), file=sys.stderr)
    return 1 if g["status"] == "failed" else 0


if __name__ == "__main__":
    sys.exit(main())
