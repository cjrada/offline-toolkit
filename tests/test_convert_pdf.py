#!/usr/bin/env python3
"""The knowledge pipeline, offline: PDF conversion, the quality gate, chunk metadata, the index manifest and the
converted-text cache. Usage: python3 tests/test_convert_pdf.py
* conversion (tools/convert_pdf.py): page boundaries kept; headings by size (levels); two-column pages read column
  by column; tables rebuilt as Markdown with their header row; running headers, footers and page numbers dropped;
  hyphenated line breaks joined, ligatures and TOC leader dots cleaned. Synthetic `pdftotext -bbox-layout` pages,
  plus a real PDF through pdftotext when it is installed (CI installs poppler-utils)
* quality gate: empty / near-empty and garbled or mis-encoded pages left out and reported; a table that cannot be
  rebuilt (ragged rows, orphaned cells) dropped from its page and reported; a PDF with too few usable pages fails;
  clean text (every kit note) passes
* chunks (tools/build_index.py): every PDF chunk has file, page and section; a section carries over page breaks; a
  chunk never spans two sections or pages; a long table is split with its header row repeated; sizes in limits
* manifest: converter, chunking settings and (once embedded) the embedding model and vectors; the embedding model's
  identity in www/docs/embed/embedding.json matches its kit-manifest pins
* cache: keyed by PDF content hash + converter version; unchanged PDFs are not converted again (also when renamed);
  a changed PDF or converter converts again; new chunking settings re-chunk from the cached text"""
import json, os, shutil, subprocess, sys, tempfile, unittest, zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))
import build_index, convert_pdf  # noqa: E402

NOTES = os.path.join(ROOT, "www", "docs", "notes")


def read(*p):
    with open(os.path.join(*p), encoding="utf-8") as fh:
        return fh.read()


# ---------------------------------------------------------------- synthetic pdftotext -bbox-layout output
def line(x, y, text, size=10.0, cw=None):
    cw = cw or size * 0.5
    return {"x0": x, "y0": y, "x1": x + cw * len(text), "y1": y + size, "text": text, "n": len(text.split())}


def page(*blocks, w=595.0, h=842.0):
    return {"w": w, "h": h, "blocks": [list(b) for b in blocks]}


def xhtml(pages):
    esc = lambda s: s.replace("&", "&amp;").replace("<", "&lt;")
    out = ['<html xmlns="http://www.w3.org/1999/xhtml"><body><doc>']
    for p in pages:
        out.append(f'<page width="{p["w"]}" height="{p["h"]}"><flow>')
        for b in p["blocks"]:
            out.append("<block>")
            for ln in b:
                out.append(f'<line xMin="{ln["x0"]}" yMin="{ln["y0"]}" xMax="{ln["x1"]}" yMax="{ln["y1"]}">')
                x = ln["x0"]
                for wd in ln["text"].split():
                    out.append(f'<word xMin="{x}" yMin="{ln["y0"]}" xMax="{x + 5 * len(wd)}" yMax="{ln["y1"]}">{esc(wd)}</word>')
                out.append("</line>")
            out.append("</block>")
        out.append("</flow></page>")
    out.append("</doc></body></html>")
    return "".join(out)


PROSE = "Keep the casualty still and calm and call for help as soon as you can reach someone who can come"


def para(x, y, n, width=45, text=PROSE):
    words, lines, cur = (text + " ") * 3, [], ""
    for wd in words.split():
        if len(cur) + len(wd) + 1 > width:
            lines.append(cur); cur = ""
        cur = (cur + " " + wd).strip()
    return [line(x, y + 13 * i, t) for i, t in enumerate(lines[:n])]


class FakeRun:
    """Stands in for subprocess.run: `pdftotext -v` and `pdftotext -bbox-layout` from synthetic pages."""
    def __init__(self, pages_by_pdf, version="24.02.0"):
        self.pages, self.version, self.conversions = pages_by_pdf, version, []

    def __call__(self, cmd, **kw):
        if cmd[:2] == ["pdftotext", "-v"]:
            return subprocess.CompletedProcess(cmd, 0, "", f"pdftotext version {self.version}\n")
        self.conversions.append(os.path.basename(cmd[-2]))
        with open(cmd[-2], "rb") as fh:
            key = fh.read().decode()
        return subprocess.CompletedProcess(cmd, 0, xhtml(self.pages[key]).encode(), b"")


# ---------------------------------------------------------------- a real PDF, no dependencies
def make_pdf(path, pages):
    """pages: [[(x, y_from_top, size, text), ...]] -> a minimal PDF with Helvetica text."""
    objs = ["<< /Type /Catalog /Pages 2 0 R >>", None, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    kids = []
    for items in pages:
        stream = "".join(f"BT /F1 {s} Tf {x} {842 - y - s} Td ({t.replace('(', '[').replace(')', ']')}) Tj ET\n" for x, y, s, t in items)
        data = zlib.compress(stream.encode("latin-1"))
        objs.append(f"<< /Length {len(data)} /Filter /FlateDecode >>\nstream\n".encode() + data + b"\nendstream")
        objs.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents {len(objs)} 0 R >>")
        kids.append(len(objs))
    objs[1] = f"<< /Type /Pages /Kids [{' '.join(f'{k} 0 R' for k in kids)}] /Count {len(kids)} >>"
    out, offs = bytearray(b"%PDF-1.4\n"), []
    for i, o in enumerate(objs, 1):
        offs.append(len(out))
        out += f"{i} 0 obj\n".encode() + (o if isinstance(o, bytes) else o.encode()) + b"\nendobj\n"
    x = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode() + "".join(f"{o:010d} 00000 n \n" for o in offs).encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{x}\n%%EOF\n".encode()
    with open(path, "wb") as fh:
        fh.write(out)


def water_pdf(path):
    body = [(50, 110 + 13 * i, 10, t) for i, t in enumerate([
        "Boiling is the best way to kill germs in water. Bring the",
        "water to a rolling boil and keep it boiling. Let it cool",
        "before you drink it and store it in clean containers."])]
    table = [(x, 200 + 16 * r, 10, t) for r, row in enumerate([("Water", "Clear water", "Cloudy water"),
             ("1 litre", "2 drops", "4 drops"), ("10 litres", "20 drops", "40 drops")]) for x, t in zip((60, 220, 360), row)]
    make_pdf(path, [
        [(50, 50, 18, "Purifying Water"), (50, 85, 13, "Boiling")] + body + [(290, 810, 8, "1")],
        [(50, 50, 13, "Chlorine bleach"), (50, 80, 10, "Add the amount of bleach in the table to the water and mix well.")] + table
        + [(50, 270, 10, "If the water is still cloudy after treatment, filter it and treat it again before use.")] + [(290, 810, 8, "2")],
        [],
    ])


# ---------------------------------------------------------------- tests
class Conversion(unittest.TestCase):
    def test_headings_by_size_and_page_boundaries(self):
        pages = convert_pdf.to_pages([
            page([line(50, 50, "Water in an Emergency", 18)], [line(50, 90, "Boiling", 13)], para(50, 110, 4)),
            page(para(50, 60, 3), [line(50, 120, "Storing water", 13)], para(50, 140, 3)),
            page(),
        ])
        self.assertEqual([p["page"] for p in pages], [1, 2, 3], "one entry per PDF page, in order, empty pages kept")
        md1, md2 = pages[0]["md"], pages[1]["md"]
        self.assertTrue(md1.startswith("# Water in an Emergency\n\n## Boiling\n\nKeep the casualty"), md1)
        self.assertIn("\n\n## Storing water\n\n", md2)
        self.assertFalse(md2.startswith("#"), "page 2 starts with the section's text, not a heading")
        self.assertEqual(pages[2]["md"], "")

    def test_two_columns_read_column_by_column(self):
        left = [para(50, 100 + 80 * i, 5, text=f"Left paragraph {i} " + PROSE) for i in range(4)]
        right = [para(310, 140 + 80 * i, 5, text=f"Right paragraph {i} " + PROSE) for i in range(4)]
        blocks = [b for pair in zip(left, right) for b in pair]          # pdftotext's alternating order
        md = convert_pdf.to_pages([page([line(50, 50, "Snake bite", 16)], *blocks)])[0]["md"]
        order = [md.index(f"{s} paragraph {i}") for s in ("Left", "Right") for i in range(4)]
        self.assertEqual(order, sorted(order), "all of the left column, then all of the right:\n" + md)
        self.assertLess(md.index("# Snake bite"), order[0])

    def test_table_rebuilt_with_header_row(self):
        rows = [("Water", "Clear water", "Cloudy water"), ("1 litre", "2 drops", "4 drops"), ("10 litres", "20 drops", "40 drops")]
        cells = [[line(x, 200 + 16 * r, t)] for r, row in enumerate(rows) for x, t in zip((60, 220, 360), row)]
        md = convert_pdf.to_pages([page([line(50, 150, "Add the bleach shown in the table to the water and mix it well before use.")], *cells,
                                        [line(50, 270, "If the water is still cloudy, filter it and treat it again before you drink it.")])])[0]["md"]
        self.assertIn("| Water | Clear water | Cloudy water |\n| --- | --- | --- |\n| 1 litre | 2 drops | 4 drops |\n"
                      "| 10 litres | 20 drops | 40 drops |", md)
        self.assertLess(md.index("Add the bleach"), md.index("| Water"))
        self.assertLess(md.index("| 10 litres"), md.index("If the water"))

    def test_furniture_hyphens_ligatures_leaders(self):
        pages = [page([line(40, 20, "FM 21-76 Survival Manual", 8)],
                      [line(50, 100, "The water must be puri-"), line(50, 113, "fied before you drink it, the ﬁrst rule of survival.")],
                      [line(50, 140, "Water purification ........... 12 and other contents of this chapter.")],
                      [line(290, 800, str(n), 8)]) for n in range(1, 5)]
        for p in convert_pdf.to_pages(pages):
            md = p["md"]
            self.assertNotIn("Survival Manual", md, "running header on every page"); self.assertNotRegex(md, r"(?m)^\d+$", "page number")
            self.assertIn("The water must be purified before you drink it, the first rule of survival.", md)
            self.assertNotIn("....", md)

    @unittest.skipUnless(shutil.which("pdftotext"), "pdftotext (poppler-utils) not installed")
    def test_real_pdf_through_pdftotext(self):
        with tempfile.TemporaryDirectory() as t:
            f = os.path.join(t, "water.pdf"); water_pdf(f)
            pages = convert_pdf.convert(f)
        self.assertEqual(len(pages), 3)
        self.assertTrue(pages[0]["md"].startswith("# Purifying Water\n\n## Boiling\n\nBoiling is the best way"), pages[0]["md"])
        self.assertIn("| Water | Clear water | Cloudy water |\n| --- | --- | --- |\n| 1 litre | 2 drops | 4 drops |", pages[1]["md"])
        self.assertNotRegex(pages[0]["md"] + pages[1]["md"], r"(?m)^[12]$", "page numbers dropped")
        g = convert_pdf.gate(pages)
        self.assertEqual(g["status"], "flagged")
        self.assertEqual([(x["page"], x["problem"]) for x in g["problems"]], [(3, "empty")])
        self.assertEqual([p["page"] for p in g["pages"]], [1, 2])


class QualityGate(unittest.TestCase):
    def pages(self, *mds):
        return [{"page": n, "md": m, "problems": []} for n, m in enumerate(mds, 1)]

    def test_clean_text_passes(self):
        for fn in sorted(os.listdir(NOTES)):
            body = read(NOTES, fn)
            self.assertEqual(convert_pdf.page_problems(body), [], fn)
        g = convert_pdf.gate(self.pages("## Boiling\n\n" + PROSE + ". Use 5 drops per 1 L (clear water), 30 min; 1/2 tsp for 20 litres."))
        self.assertEqual((g["status"], g["problems"]), ("ok", []))

    def test_empty_and_garbled_pages_left_out(self):
        good = PROSE + ". " + PROSE
        bad = {"empty": "  3  ", "near-empty": "Figure 4-2", "replacement chars": good.replace("e", "\ufffd"),
               "cid glyphs": " ".join(["(cid:72)(cid:101)"] * 40), "mojibake": good.replace("'", "â€™").replace(" the ", " Ã© "),
               "wrong font map": " ".join(["Bq#jm$d!u{i", "x&@q%p^z", "K3j#@!l"] * 20)}
        for what, md in bad.items():
            g = convert_pdf.gate(self.pages(good, md, good))
            self.assertEqual([p["page"] for p in g["pages"]], [1, 3], what)
            self.assertEqual(g["status"], "flagged", what)
            self.assertEqual([x["page"] for x in g["problems"]], [2], what)
            self.assertIn(g["problems"][0]["problem"], ("empty", "garbled"), what)

    def test_pdf_with_too_few_usable_pages_fails(self):
        g = convert_pdf.gate(self.pages(PROSE * 2, "", "", "\ufffd" * 80))
        self.assertEqual(g["status"], "failed"); self.assertEqual(g["pages"], [])
        self.assertEqual(g["problems"][-1]["problem"], "too-few-usable-pages")
        self.assertEqual(convert_pdf.gate([])["status"], "failed")

    def test_broken_tables_dropped_and_reported(self):
        # Ragged: most rows miss a cell (the rebuilt grid is not a table).
        cells = [[line(60, 200, "Water")], [line(220, 200, "Clear")], [line(360, 200, "Cloudy")],
                 [line(60, 216, "1 litre")], [line(360, 216, "4 drops")],
                 [line(220, 232, "20 drops")], [line(360, 232, "40 drops")]]
        p = convert_pdf.to_pages([page(para(50, 100, 4), *cells)])[0]
        self.assertNotIn("drops", p["md"]); self.assertIn("Keep the casualty", p["md"])
        self.assertEqual([x["problem"] for x in p["problems"]], ["broken-table"])
        # Orphaned cells: a table pdftotext gave as loose fragments, one per block on its own line.
        frags = [[line(60, 300 + 30 * i, t)] for i, t in enumerate(["1 litre", "2 drops", "10 litres", "20 drops", "5 gal", "1 tsp", "Notes"])]
        p = convert_pdf.to_pages([page(para(50, 100, 4), *frags)])[0]
        self.assertNotIn("drops", p["md"]); self.assertEqual([x["problem"] for x in p["problems"]], ["broken-table"])
        g = convert_pdf.gate([p])
        self.assertEqual((g["status"], len(g["pages"]), g["problems"][0]["page"]), ("flagged", 1, 1))


class RealLayouts(unittest.TestCase):
    """Layouts behind the false "broken-table" flags of the first run on the real manuals (FM 4-25.11 p19-20,
    USMC p27/29/111, Ready.gov p13-15): their text must stay, as list items and prose, with no problem."""

    def convert(self, *blocks):
        p = convert_pdf.to_pages([page(*blocks)])[0]
        self.assertEqual(p["problems"], [], p["md"])
        self.assertEqual(convert_pdf.gate([p])["problems"], [])
        return p["md"]

    def test_hanging_bullets_and_labels_are_list_items(self):
        items = ["Check for open fractures by looking for bleeding or bone.", "Check for possible head injury and",
                 "Inspect mouth, tongue, and teeth.", "Check pelvis for stability and pain."]
        blocks = []
        for i, (mark, t) in enumerate(zip(["•", "(8)", "-", "c."], items)):
            blocks += [[line(70, 100 + 30 * i, mark)], [line(90, 100 + 30 * i, t), line(90, 113 + 30 * i, "then treat it as shown here.")]]
        md = self.convert([line(50, 60, "Check the casualty for the injuries listed below, in this order, every time.")], *blocks)
        self.assertIn("- Check for open fractures by looking for bleeding or bone. then treat it as shown here.", md)
        self.assertIn("(8) Check for possible head injury and then treat it as shown here.", md)
        self.assertIn("c. Check pelvis for stability and pain.", md)
        self.assertNotIn("|", md)

    def test_symbol_font_bullets_are_bullets_not_garbling(self):
        md = self.convert(*[[line(70, 100 + 15 * i, "\uf0b7"), line(90, 100 + 15 * i, f"Item {i} of the packing list for a flood kit")] for i in range(8)])
        self.assertEqual(md.count("- Item"), 8, md)

    def test_short_list_items_are_not_orphaned_cells(self):
        md = self.convert([line(50, 60, "Signs of infection at a wound include any of the following, watch for them:")],
                          *[[line(70, 90 + 15 * i, t)] for i, t in enumerate(["(2) Redness.", "(3) Swelling.", "(4) Nausea.", "(5) Headache.", "(6) Fever.", "(7) Vomiting."])])
        self.assertIn("(4) Nausea.", md)

    def test_two_prose_columns_with_short_lines_are_not_a_table(self):
        left = [line(50, 100, "Build on ground that is"), line(50, 113, "not subject to flooding."), line(50, 126, "Keep drains clear so water"), line(50, 139, "can flow away from the house")]
        right = [line(310, 100, "Learn the warning signs of a"), line(310, 113, "Recognize landslide warning signs,"), line(310, 126, "such as new cracks in plaster"), line(310, 139, "and tilting trees or poles")]
        md = self.convert(left + [line(50, 152, "and does not back up into the yard.")], right + [line(310, 152, "and leave at once if you see them.")])
        self.assertIn("Build on ground that is not subject to flooding. Keep drains clear", md)
        self.assertLess(md.index("not subject to flooding"), md.index("Recognize landslide"))

    def test_caption_between_two_tables_is_not_a_wrapped_cell(self):
        # USMC p152: "(d) Betadine solution." a blank line below a one-row table, then a table with other columns.
        row = lambda y, xs, ts: [[line(x, y, t)] for x, t in zip(xs, ts)]
        md = self.convert(*row(100, (80, 150, 250, 380), ("PERCENT", "CLEAR WATER", "CLOUDY WATER", "COLD WATER")),
                          *row(114, (100, 155, 260, 385), ("2%", "5GTTS/30 MIN", "10GTTS/30 MIN", "8GTTS/60 MIN")),
                          [line(150, 141, "(d) Betadine.")],
                          *row(169, (85, 195, 318), ("CLEAR WATER", "CLOUDY WATER", "COLD WATER")),
                          *row(183, (90, 200, 318), ("8GTTS/30 MIN", "16GTTS/30 MIN", "8GTTS/60 MIN")))
        self.assertIn("| 2% | 5GTTS/30 MIN | 10GTTS/30 MIN | 8GTTS/60 MIN |", md)
        self.assertIn("| 8GTTS/30 MIN | 16GTTS/30 MIN | 8GTTS/60 MIN |", md)
        self.assertIn("(d) Betadine.", md)
        self.assertFalse([ln for ln in md.splitlines() if "Betadine" in ln and ln.startswith("|")], md)

    def test_row_across_the_columns_ends_the_table_and_stays_prose(self):
        # USMC p96: label/text pairs whose text column moves left; no grid to rebuild, so the text stays as prose.
        md = self.convert([line(108, 100, "Heavy bleeding:")], [line(252, 100, "Usually treated by direct pressure, if a"), line(252, 111, "tourniquet is required, reassess it often.")],
                          [line(108, 140, "Contusion:")], [line(180, 140, "Apply ice for the first two days to limit swelling")])
        self.assertIn("Apply ice for the first two days", md)
        self.assertIn("Usually treated by direct pressure", md)

    def test_symbol_font_degree_sign_is_not_garbling(self):
        md = self.convert([line(50, 100 + 13 * i, f"({i}) 98\uf0b0-95\uf0b0 F: shivering, clumsy hands and slurred speech") for i in range(6)])
        self.assertIn("98°-95° F", md)


class Chunks(unittest.TestCase):
    def build(self, pages, cache=None, chunk=None):
        doc = {"converter": convert_pdf.converter_info(FakeRun({})), "pdf_sha256": "a" * 64,
               "pages": [{"page": n, "md": m, "problems": []} for n, m in enumerate(pages, 1)]}
        with tempfile.TemporaryDirectory() as t:
            open(os.path.join(t, "m.pdf"), "wb").close()
            index, _, report = build_index.build(notes_dir="/nonexistent", pdf_dir=t, rules=[], titles={"m.pdf": "Manual"},
                                                 read_pdf=lambda p: (doc, False))
        return index, report

    def test_every_chunk_has_document_page_and_section(self):
        long = "\n\n".join(f"Paragraph {i}. " + PROSE + "." for i in range(12))
        table = "| Volume | Clear | Cloudy |\n| --- | --- | --- |\n" + "\n".join(f"| {i} litres | {2 * i} drops | {4 * i} drops |" for i in range(1, 60))
        index, report = self.build(["# Water\n\n## Boiling\n\n" + long, "Still boiling. " + PROSE + ".\n\n## Bleach\n\n" + PROSE + ".\n\n" + table, "", PROSE])
        cs = index["chunks"]
        self.assertTrue(all(set(c) == {"f", "p", "s", "t"} and c["f"] == "m.pdf" for c in cs))
        self.assertEqual(index["docs"], [{"file": "m.pdf", "title": "Manual"}])
        self.assertTrue(all(len(c["t"]) <= build_index.CHUNK + 20 for c in cs), [len(c["t"]) for c in cs])
        p1 = [c for c in cs if c["p"] == 1]
        self.assertTrue(len(p1) >= 2 and all(c["s"] == "Boiling" for c in p1))
        self.assertTrue(p1[0]["t"].startswith("Boiling\nParagraph 0."), "a section's first chunk starts with its heading")
        p2 = [c for c in cs if c["p"] == 2]
        self.assertEqual(p2[0]["s"], "Boiling", "the section carries over the page break")
        self.assertTrue(p2[0]["t"].startswith("Still boiling.") and "Bleach" not in p2[0]["t"], "never two sections in a chunk")
        tables = [c for c in p2 if "| Volume" in c["t"]]
        self.assertGreaterEqual(len(tables), 2, "a long table is split")
        for c in tables:
            self.assertEqual(c["s"], "Bleach")
            self.assertIn("| Volume | Clear | Cloudy |\n| --- | --- | --- |\n|", c["t"], "each piece keeps the header row")
        rows = [r for c in tables for r in c["t"].splitlines() if "litres" in r]
        self.assertEqual(len(rows), 59, "every row once")
        self.assertEqual([c["p"] for c in cs if c["p"] == 4][:1], [4]); self.assertEqual(cs[-1]["s"], "Bleach")
        self.assertEqual(report[0]["chunks"], len(cs)); self.assertEqual(report[0]["pages"], 4)

    def test_failed_pdf_not_indexed_and_reported(self):
        index, report = self.build(["", "", PROSE])
        self.assertEqual(index["chunks"], []); self.assertEqual(index["docs"], [])
        self.assertEqual(report[0]["status"], "failed")


class Manifest(unittest.TestCase):
    def test_manifest_records_converter_and_chunking(self):
        index, _, _ = build_index.build(notes_dir=NOTES, pdf_dir="/nonexistent", rules=[])
        m = index["manifest"]
        self.assertEqual(m["converter"]["name"], convert_pdf.CONVERTER); self.assertEqual(m["converter"]["version"], convert_pdf.CONVERTER_VERSION)
        self.assertIn("poppler", m["converter"])
        self.assertEqual(m["chunking"], build_index.chunking_settings())
        self.assertEqual((m["chunking"]["chunk_chars"], m["chunking"]["overlap_chars"]), (build_index.CHUNK, build_index.OVERLAP))
        self.assertIsNone(m["embedding"]); self.assertIsNone(m["vectors"])

    def test_embed_fills_the_manifest_from_the_embedder(self):
        index, _, _ = build_index.build(notes_dir=NOTES, pdf_dir="/nonexistent", rules=[])
        res = {"embedding": {"name": "BAAI/bge-small-en-v1.5"}, "vectors": {"file": "vectors.bin", "count": len(index["chunks"]), "dim": 384}}
        seen = []

        def run(cmd, **kw):
            if cmd[1] == "-p": return subprocess.CompletedProcess(cmd, 0, "22.12.0\n", "")
            seen.append(cmd); chunks = json.loads(read(cmd[cmd.index("--chunks") + 1]))
            self.assertEqual(chunks, index["chunks"], "every chunk, in index order")
            return subprocess.CompletedProcess(cmd, 0, json.dumps(res), "")
        with tempfile.TemporaryDirectory() as t:
            self.assertFalse(build_index.embed(index, t, run=run), "no embedding.json: not embedded")
            os.makedirs(os.path.join(t, "embed")); open(os.path.join(t, "embed", "embedding.json"), "w").close()
            self.assertTrue(build_index.embed(index, t, run=run))
            self.assertEqual(os.listdir(t), ["embed"], "the chunk list is removed")
            self.assertFalse(build_index.embed(index, t, run=lambda c, **k: subprocess.CompletedProcess(c, 3, "22.12.0", "")), "model files missing")
            for old in ("18.19.0", "22.11.0"):
                with self.assertRaisesRegex(SystemExit, f"node {old} is too old to embed the index: node 22.12 or newer"):
                    build_index.embed(index, t, run=lambda c, v=old, **k: subprocess.CompletedProcess(c, 0, v + "\n", ""))
        self.assertEqual(seen[0][:2], ["node", os.path.join(build_index.ROOT, "tools", "embed_index.mjs")])
        self.assertEqual(index["manifest"]["embedding"], res["embedding"]); self.assertEqual(index["manifest"]["vectors"], res["vectors"])

    def test_embedding_identity_matches_the_kit_manifest_pins(self):
        cfg = json.loads(read(ROOT, "www", "docs", "embed", "embedding.json"))
        items = {i["id"]: i for i in json.loads(read(ROOT, "tools", "kit-manifest.json"))["items"]}
        self.assertEqual(items["embed-model"]["sha256"], cfg["model_sha256"])
        self.assertEqual(items["embed-tokenizer"]["sha256"], cfg["tokenizer_sha256"])
        for iid, f in (("embed-model", "model"), ("embed-tokenizer", "tokenizer"), ("embed-tokenizer-config", "tokenizer_config")):
            self.assertEqual(items[iid]["dest"], "www/docs/embed/" + cfg["files"][f])
            self.assertIn(cfg["revision"], items[iid]["url"], "the same model revision")
            self.assertEqual(items[iid]["tier"], "small", "in every kit")
        for iid in ("js-onnxruntime-web", "js-tokenizers"):
            self.assertEqual((items[iid]["tier"], items[iid]["dest"]), ("small", "www/docs/embed/" + cfg["files"]["wasm_dir"]))


class Cache(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory(); self.addCleanup(self.t.cleanup)
        self.pdfs, self.cache = os.path.join(self.t.name, "pdf"), os.path.join(self.t.name, "cache")
        os.makedirs(self.pdfs)
        self.run = FakeRun({"A": [page([line(50, 50, "Boiling", 14)], para(50, 80, 5))],
                            "B": [page([line(50, 50, "Bleach", 14)], para(50, 80, 5))],
                            "B2": [page([line(50, 50, "Bleach, revised", 14)], para(50, 80, 5))]})
        self.put("a.pdf", "A"); self.put("b.pdf", "B")

    def put(self, fn, content):
        with open(os.path.join(self.pdfs, fn), "w") as fh: fh.write(content)

    def build(self):
        read = lambda p: convert_pdf.convert_cached(p, self.cache, run=self.run)
        return build_index.build(notes_dir="/nonexistent", pdf_dir=self.pdfs, rules=[], titles={}, read_pdf=read)

    def test_only_new_or_changed_pdfs_are_converted(self):
        _, _, r1 = self.build()
        self.assertEqual(sorted(self.run.conversions), ["a.pdf", "b.pdf"]); self.assertEqual([d["cached"] for d in r1], [False, False])
        self.assertEqual(len(os.listdir(self.cache)), 2)
        self.run.conversions.clear()
        i2, _, r2 = self.build()
        self.assertEqual(self.run.conversions, [], "nothing changed: nothing converted")
        self.assertEqual([d["cached"] for d in r2], [True, True])
        os.rename(os.path.join(self.pdfs, "a.pdf"), os.path.join(self.pdfs, "a-renamed.pdf"))
        self.put("b.pdf", "B2"); self.put("c.pdf", "A")
        _, _, r3 = self.build()
        self.assertEqual(self.run.conversions, ["b.pdf"], "a renamed or copied PDF is the same content; only the changed one converts")
        self.assertEqual({d["file"]: d["cached"] for d in r3}, {"a-renamed.pdf": True, "b.pdf": False, "c.pdf": True})
        self.assertTrue(any("revised" in c["s"] for c in self.build()[0]["chunks"]))

    def test_converter_change_converts_everything_again(self):
        self.build(); self.run.conversions.clear()
        old = convert_pdf.CONVERTER_VERSION
        try:
            convert_pdf.CONVERTER_VERSION = old + "-next"
            self.build(); self.assertEqual(sorted(self.run.conversions), ["a.pdf", "b.pdf"], "converter version is in the key")
            self.run.conversions.clear(); self.run.version = "25.01.0"
            self.build(); self.assertEqual(sorted(self.run.conversions), ["a.pdf", "b.pdf"], "and so is poppler's version")
        finally:
            convert_pdf.CONVERTER_VERSION = old

    def test_chunking_change_rechunks_from_cached_text(self):
        i1, _, _ = self.build(); self.run.conversions.clear()
        old = build_index.CHUNK
        try:
            build_index.CHUNK = 120
            i2, _, r2 = self.build()
        finally:
            build_index.CHUNK = old
        self.assertEqual(self.run.conversions, [], "no PDF is converted again")
        self.assertTrue(all(d["cached"] for d in r2))
        self.assertGreater(len(i2["chunks"]), len(i1["chunks"]), "but everything is re-chunked")
        self.assertEqual(i2["manifest"]["chunking"]["chunk_chars"], 120, "and the manifest says so (so it is re-embedded too)")


if __name__ == "__main__":
    unittest.main(verbosity=1)
