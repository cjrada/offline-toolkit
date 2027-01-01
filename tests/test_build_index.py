#!/usr/bin/env python3
"""tools/build_index.py and the kit notes, offline (no pdftotext, no PDFs). Usage: python3 tests/test_build_index.py
* tools/superseded-passages.json: well formed; every entry names a kit PDF and a kit note that replaces it
* superseded passages are dropped from the index at build time (only from the named PDF; phrases match across
  line breaks and case); kit notes that mention the same words are never dropped; drop counts are reported
* kit notes: one passage per "## " section, never split (so Ask the Manuals shows a note in full), ranked with a
  boost, tagged review=True while their header says needs-review; every kit note is dated, cites its sources and
  is marked for review"""
import json, os, re, sys, tempfile, unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))
import build_index  # noqa: E402

NOTES = os.path.join(ROOT, "www", "docs", "notes")
FM = "US-Army-FM-4-25-11-First-Aid.pdf"
PAGES = {
    FM: ["Snakebite. Keep the casualty calm. Apply a constricting band 2 to 4 inches above the bite, between the bite and "
         "the heart. " + "Filler words about first aid and casualties. " * 30,
         "Burns. Remove the casualty from the source of the burn. Cool the burn. " * 12,
         "Clean the\n   BITE area with soap and water and cover it. " + "More filler about snakes and bites. " * 25],
    "Other-Manual.pdf": ["A constricting band is mentioned here in another manual that no rule names. " * 6],
}


def converted(pages):
    """Pages of plain text as tools/convert_pdf.py would return them (one paragraph per page)."""
    return {"converter": {"name": "test", "version": "0", "poppler": "-"}, "pdf_sha256": "0" * 64,
            "pages": [{"page": n, "md": t, "problems": []} for n, t in enumerate(pages, 1)]}


class Superseded(unittest.TestCase):
    def setUp(self):
        self.rules = build_index.load_superseded()
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        for fn in PAGES: open(os.path.join(self.tmp.name, fn), "wb").close()   # only the names are read; pages come from PAGES
        self.index, self.dropped, _ = build_index.build(notes_dir=NOTES, pdf_dir=self.tmp.name, rules=self.rules, titles={},
                                                        read_pdf=lambda p: (converted(PAGES[os.path.basename(p)]), False))

    def test_data_file(self):
        titles = json.load(open(os.path.join(ROOT, "tools", "pdf-titles.json"), encoding="utf-8"))
        self.assertTrue(self.rules)
        for r in self.rules:
            self.assertIn(r["file"], titles, "a PDF the kit ships")
            self.assertTrue(r["contains"] and all(isinstance(p, str) and p.strip() for p in r["contains"]))
            self.assertTrue(r["why"].strip())
            self.assertTrue(os.path.exists(os.path.join(NOTES, r["instead"])), r["instead"])
            self.assertRegex(r["added"], r"^\d{4}-\d{2}-\d{2}$")
        fm = [r for r in self.rules if r["file"] == FM][0]
        self.assertIn("constricting band", fm["contains"]); self.assertIn("clean the bite", fm["contains"])

    def test_dropped_at_build_time(self):
        texts = [c["t"] for c in self.index["chunks"] if c["f"] == FM]
        self.assertTrue(texts, "the rest of the manual stays")
        self.assertFalse(any("constricting band" in t.lower() for t in texts))
        self.assertFalse(any(re.search(r"clean the\s+bite", t, re.I) for t in texts), "across a line break, any case")
        self.assertTrue(any(t.startswith("Burns.") for t in texts))
        other = [c["t"] for c in self.index["chunks"] if c["f"] == "Other-Manual.pdf"]
        self.assertTrue(any("constricting band" in t for t in other), "only the PDF a rule names")
        notes = [c for c in self.index["chunks"] if c.get("u", "").startswith("notes/") and "constricting band" in c["t"]]
        self.assertTrue(notes, "kit notes that warn against a constricting band are never dropped")
        i = next(k for k, r in enumerate(self.rules) if r["file"] == FM)
        self.assertGreaterEqual(self.dropped[i], 2)

    def test_superseded_by(self):
        r = [{"file": "a.pdf", "contains": ["Clean the bite"]}]
        self.assertIs(build_index.superseded_by("a.pdf", "then CLEAN   the\nbite well", r), r[0])
        self.assertIsNone(build_index.superseded_by("b.pdf", "clean the bite", r))
        self.assertIsNone(build_index.superseded_by("a.pdf", "clean the wound", r))


class KitNotes(unittest.TestCase):
    def test_whole_sections_boost_and_review_flag(self):
        index, _, _ = build_index.build(notes_dir=NOTES, pdf_dir="/nonexistent", rules=[])
        for fn in sorted(os.listdir(NOTES)):
            body = open(os.path.join(NOTES, fn), encoding="utf-8").read()
            secs = re.split(r"\n(?=## )", body)[1:]
            chunks = [c for c in index["chunks"] if c["f"] == fn]
            self.assertEqual(len(chunks), len(secs), fn + ": one passage per section, never split")
            for c, sec in zip(chunks, secs):
                self.assertEqual(c["boost"], build_index.NOTE_BOOST); self.assertEqual(c["u"], "notes/" + fn)
                self.assertEqual(re.sub(r"\s+", " ", c["t"]), re.sub(r"\s+", " ", sec).strip(), "whole section")
                self.assertEqual(c.get("review", False), fn.startswith("kit-note-"), fn)

    def test_kit_notes_are_dated_sourced_and_marked_for_review(self):
        kit = sorted(f for f in os.listdir(NOTES) if f.startswith("kit-note-"))
        self.assertGreaterEqual(len(kit), 12)
        topics = " ".join(kit)
        for t in ["bleach", "boiling", "snake-bite", "burns", "hypothermia", "fractures", "cpr", "navigation"]:
            self.assertIn(t, topics)
        for fn in kit:
            body = open(os.path.join(NOTES, fn), encoding="utf-8").read()
            head, *secs = re.split(r"\n(?=## )", body)
            self.assertTrue(head.startswith("# Kit note: "), fn)
            self.assertRegex(head, r"Written: \d{1,2} [A-Z][a-z]+ \d{4}", fn)
            self.assertIn("Status: needs-review", head, fn)
            self.assertRegex(head, r"\nSources: \S", fn)
            self.assertIn("only when the first aid guidance it cites changes", head.replace("\n", " "), fn)
            self.assertIn("call 000", head, fn)
            self.assertTrue(secs, fn)
            for sec in secs:
                self.assertRegex(sec.strip().splitlines()[-1], r"^Source: .+ Kit note, \d{1,2} [A-Z][a-z]{2} \d{4}, awaiting review\.$", fn)
                self.assertLess(len(sec), 1800, fn + ": short enough to show in full")


if __name__ == "__main__":
    unittest.main(verbosity=1)
