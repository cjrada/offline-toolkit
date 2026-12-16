// Kit web pages, offline (node, no dependencies): node tests/test_kit_js.mjs
//  * www/md.js renders a small markdown subset AFTER escaping: model output cannot inject tags, attributes
//    or javascript: links; [n] becomes a link only to the caller's own source URL; partial (streaming)
//    markup stays literal
//  * www/docs/retrieve.js: for "How do I make water safe to drink?" the passages sent to the model contain
//    actual bleach quantities (the drops table that the chunker had split off, and the WA DoH table),
//    on a fixture that reproduces the failure seen with the old retrieval; stemming / expansion; the
//    system prompt (answer only the question, never write a number or amount, no snake-bite example); kit notes
//    (www/docs/notes/kit-note-*.txt) rank first
//  * if www/docs/index.js is a full built index (a kit build), the same check runs against it too
//  * the "AI can make mistakes" notice (tools/ai-notice.json) is on the home, chat and manuals pages
//  * www/chat/chat.js: kit system prompt, history trimming, "New chat" drops an answer still streaming
//  * www/ai-status.js: status re-checked (3 s until ready, then 30 s); context from models.json
//  * prompts fit a 4096-token context: sources and chat history are sized from the AI's ctx
//  * www/docs/quote.js (Ask the Manuals rendering): every number with a unit, in digits or words, is stripped from
//    the answer as [see source] except 000, 13 11 26 and 1800 022 222; no figure outside a quote box; quote boxes
//    show whole passages word for word with their citation and link, all open (real USMC p152 / WA DoH p2 chunks,
//    tests/fixtures/water-chunks.txt), and kit notes are tagged awaiting review; source first: the passages come before
//    the labelled AI summary and stay whole whatever the summary is (wrong, garbled, empty, cut off, refused, AI error); citations only to sources that were sent; empty and cut-off answers
//    are never shown as a short answer; answer mode (www/settings.json): source-first unless the file says "ai-led",
//    and both layouts show every passage whole, open and cited under the "can be wrong" label; amount questions rank passages with dose figures higher; exact.js, dose.js
//    and medicine guards do not exist
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import {fileURLToPath, pathToFileURL} from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const imp = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const {renderMarkdown, esc} = await imp("www/md.js");
const R = await imp("www/docs/retrieve.js");
const QT = await imp("www/docs/quote.js");
const chat = await imp("www/chat/chat.js");
const AS = await imp("www/ai-status.js");
let failed = 0;
async function test(name, fn){ try { await fn(); console.log("ok   " + name); } catch (e) { failed = 1; console.log("FAIL " + name + "\n     " + (e.message || e).split("\n").join("\n     ")); } }

// ---------------------------------------------------------------- markdown
const TAGS = /<\/?([a-z0-9]+)/gi;
const ALLOWED = new Set(["p", "br", "strong", "em", "code", "ul", "ol", "li", "h3", "h4", "h5", "h6", "hr", "a"]);
function onlyOurTags(html){
  for (const [, t] of html.matchAll(TAGS)) assert.ok(ALLOWED.has(t.toLowerCase()), `unexpected tag <${t}> in ${html}`);
  for (const m of html.matchAll(/<a ([^>]*)>/g))
    assert.match(m[1], /^href="[^"]*" target="_blank" rel="noopener"$/, "link attributes: " + m[1]);
  for (const m of html.matchAll(/<(?!a )[a-z0-9]+ ([^>]*)>/gi)) assert.match(m[1], /^start="\d+"$/, "attributes: " + m[0]);
}
await test("markdown: bold, italic, code, headings, lists, paragraphs", () => {
  const h = renderMarkdown("## Boil it\nUse **clean** water and *stir*.\nThen wait.\n\n- one\n- two `x`\n\n1. first\n2. second\n\nEnd __now__ _ok_");
  assert.equal(h, "<h4>Boil it</h4><p>Use <strong>clean</strong> water and <em>stir</em>.<br>Then wait.</p>" +
    "<ul><li>one</li><li>two <code>x</code></li></ul><ol><li>first</li><li>second</li></ol><p>End <strong>now</strong> <em>ok</em></p>");
  assert.equal(renderMarkdown("1. a\n\n2. b"), "<ol><li>a</li><li>b</li></ol>", "a blank line inside a list keeps the list");
  assert.equal(renderMarkdown("3. c"), '<ol start="3"><li>c</li></ol>');
  assert.equal(renderMarkdown("snake_case and 2*3*4"), "<p>snake_case and 2*3*4</p>");
});
await test("markdown: model output cannot inject HTML, attributes or links", () => {
  const evil = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '**<b onclick="x">hi</b>**',
    '[1](javascript:alert(1))', '[click](http://evil.example/)', '`<iframe src=//x>`', '" onmouseover="alert(1)',
    "<a href='javascript:alert(1)'>x</a>", '# <svg onload=alert(1)>', '- <style>*{}</style>', "\u0000<b>0</b>\u0000"];
  for (const e of evil){
    const h = renderMarkdown(e, n => "pdf/doc.pdf#page=" + n);
    onlyOurTags(h);
    assert.ok(!/<(script|img|iframe|svg|style|b )/i.test(h), "tag survived: " + h);
    assert.ok(!/href="javascript/i.test(h), "javascript link: " + h);
  }
  assert.equal(renderMarkdown('[2] and [9]', n => n === 2 ? 'pdf/a"b.pdf#page=3' : null),
    '<p><a href="pdf/a&quot;b.pdf#page=3" target="_blank" rel="noopener">[2]</a> and [9]</p>');
  assert.equal(renderMarkdown("[1]"), "<p>[1]</p>", "no links without a cite function");
});
await test("markdown: partial output while streaming stays sensible", () => {
  assert.equal(renderMarkdown("Use **cle"), "<p>Use **cle</p>");
  assert.equal(renderMarkdown("Use `ble"), "<p>Use `ble</p>");
  assert.equal(renderMarkdown("- a\n- "), "<ul><li>a</li></ul><p>-</p>");
  assert.equal(renderMarkdown("Source [1"), "<p>Source [1</p>");
  onlyOurTags(renderMarkdown("## H\n**b", () => "x"));
});

// ---------------------------------------------------------------- retrieval fixture
// Chunker: the same algorithm as tools/build_index.py chunks() (900 chars, 150 overlap, break at a space).
function chunks(text){
  text = text.replace(/[ \t]+/g, " ").replace(/\.{4,}/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  const out = []; let i = 0;
  while (i < text.length){
    let j = Math.min(text.length, i + 900);
    if (j < text.length){ const k = text.lastIndexOf(" ", j); j = k >= i + 700 && k > i ? k : j; }
    out.push(text.slice(i, j).trim()); if (j >= text.length) break; i = j - 150;
  }
  return out;
}
// Notes: every real kit note, one passage per "## " section (whole), like build_index.py.
const NOTES = "Australia-first-aid-and-emergency-notes.txt", SNAKE = "kit-note-snake-bite.txt";
const all = [];
for (const fn of fs.readdirSync(path.join(ROOT, "www/docs/notes")).sort()){
  const body = fs.readFileSync(path.join(ROOT, "www/docs/notes", fn), "utf8"), secs = body.split(/\n(?=## )/);
  for (const sec of secs.slice(1)) all.push({f: fn, p: sec.split("\n")[0].replace(/^#+\s*/, "").trim(),
    t: sec.replace(/\n\s*\n+/g, "\n").replace(/[ \t]+/g, " ").trim(), u: "notes/" + fn, boost: 1.6, ...(secs[0].includes("needs-review") ? {review: true} : {})});
}
// PDF pages: the passages quoted in the bug report (USMC p152's table and the WA DoH tables verbatim; the rest
// of each page paraphrased to the same length and wording style), plus the distractors that outranked them.
const USMC_152 = `The water must be treated before drinking. Water from streams, lakes and wells in the field should
be considered contaminated. Disease causing organisms include bacteria, viruses, protozoa such as Giardia and
Cryptosporidium, and parasites. The safest methods of field water treatment are described below; when possible
use more than one. (a) Boiling. Bring the water to a rolling boil. Boiling for one minute kills most organisms.
Boiling does not remove chemicals or improve taste, and fuel may be limited. Filtering first through cloth
removes sediment and makes any later chemical treatment more effective, because cloudy water needs more chemical
and a longer contact time. Treated water must be kept in clean containers so it is not contaminated again
before it is used for drinking, cooking, washing wounds or brushing teeth. Label.
(b) Chlorine bleach. The strength of the solution, number of drops and contact time must be considered.
     PERCENT        CLEAR WATER           CLOUDY WATER             COLD WATER
         1%         10GTTS/30 MIN          20GTS/30 MIN            10GTTS/60MIN
        4-6%         2GTTS/30 MIN          4GTTS/30 MIN            2GTTS/60 MIN
       7-10%        1 GTTS/30 MIN          2GTTS/30 MIN            1 GTTS/60 MIN
(All figures are based on one quart of water.)
(c) Iodine. Iodine tablets or tincture of iodine may be used according to the directions on the package.`;
const WA_1 = `Purifying Water During an Emergency. Store at least one gallon of water per person per day for drinking
and cooking. Water stored in clean, tightly closed food grade containers keeps for a long time. If your stored water
runs out, or you are told your water is unsafe, you can make water safer to drink. Boiling is the surest method. Bring
water to a rolling boil for one minute. Let it cool before drinking. If the water is cloudy, let it settle and filter
it through a clean cloth, paper towel or coffee filter first. Store the boiled water in clean containers with covers.`;
const WA_2 = `If you can't boil water, you can disinfect it using household bleach. Bleach will kill some, but not all,
types of disease-causing organisms that may be in the water. Use regular unscented chlorine bleach products that
are suitable for disinfection and sanitization as indicated on the label. Use bleach that contains 5.25% to 8.25%
sodium hypochlorite. Do not use scented, color safe, or bleaches with added cleaners.
Volume of Water   Amount of 5.25-8.25% Bleach to Add
1 quart/1 liter   5 drops
1/2 gallon/2 quarts/2 liters   10 drops
1 gallon   1/4 teaspoon
5 gallons   1 teaspoon
10 gallons   2 teaspoons
Stir the water well and let it stand for at least 60 minutes before you use it. If the water is still cloudy
after filtering, double the amount of bleach.`;
const READY_31 = `If the power is off, have a licensed electrician check your home before you turn it back on. Make sure
the building is safe to enter; check for gas leaks, damaged water heaters and broken water pipes. Shut off water at
the main valve if pipes are damaged. Do not drink tap water until officials say it is safe. Hire a qualified
contractor to inspect the foundation, the roof and the walls. Keep children and pets away from damaged areas.`;
const FM_227 = `Boils. Apply warm compresses to bring the boil to a head. Then open the boil using a sterile knife, wire,
needle, or similar item. Thoroughly clean out the pus using soap and water. Cover the boil site, checking it
periodically to ensure no further infection develops. Drink plenty of safe water while you recover.`;
const pages = [["USMC-Wilderness-Medicine-Course.pdf", 152, USMC_152], ["WA-DoH-Purifying-Water-in-an-Emergency.pdf", 1, WA_1],
  ["WA-DoH-Purifying-Water-in-an-Emergency.pdf", 2, WA_2], ["Ready-gov-Are-You-Ready.pdf", 31, READY_31],
  ["FM21-76-US-Army-Survival-Manual.pdf", 227, FM_227]];
for (const [f, p, text] of pages) for (const t of chunks(text)) if (t.length > 80) all.push({f, p, t});
// Unrelated filler so document frequencies look like a real index (2,000+ passages).
const FILLER = "splint fracture bandage shelter fire signal mirror knot rope compass map navigation insect bite burn shock " +
  "hypothermia frostbite heat stroke radio battery generator evacuation flood cyclone bushfire smoke shelter food " +
  "ration fishing trap snare plant tree bark wound infection fever dehydration salt sugar sun hat clothing boots";
const fw = FILLER.split(" ");
for (let i = 0; i < 2000; i++)
  all.push({f: "filler.pdf", p: 1 + (i >> 2), t: Array.from({length: 120}, (_, j) => fw[(i * 7 + j * 13) % fw.length]).join(" ")});

const Q = "How do I make water safe to drink?";
const QUANTITY = /GTTS|\d+ drops|1\/4 teaspoon|teaspoons?\b/i;

// The old rag.js retrieval, to show the fixture reproduces the reported failure.
function oldSearch(chunks, q, k = 6){
  const STOP = new Set("a an and are as at be but by can do does for from how i if in into is it its me my of on or our so than that the their then there these this to was we what when where which who why will with you your should would could about".split(" "));
  const stem = w => w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w;
  const tok = s => (s.toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => w.length > 1 && !STOP.has(w)).map(stem);
  const df = new Map(); let total = 0;
  const cs = chunks.map(c => { const tf = new Map(), ts = tok(c.t); total += ts.length; for (const t of ts) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1); return {c, tf, len: ts.length}; });
  const avg = total / cs.length, qt = [...new Set(tok(q))], N = cs.length, scored = [];
  for (const x of cs){ let s = 0; for (const t of qt){ const f = x.tf.get(t); if (!f) continue; const n = df.get(t);
    s += Math.log(1 + (N - n + 0.5) / (n + 0.5)) * f * 2.4 / (f + 1.4 * (0.25 + 0.75 * x.len / avg)); }
    if (s > 0) scored.push([s * (x.c.boost || 1), x.c]); }
  scored.sort((a, b) => b[0] - a[0]);
  const out = [], seen = {};
  for (const [, c] of scored){ const key = c.f + c.p; if ((seen[key] = (seen[key] || 0) + 1) > 2) continue; out.push(c); if (out.length >= k) break; }
  return out;
}

await test("fixture: the chunker splits USMC p152 between '(b) Chlorine bleach' and its drops table (as in the kit)", () => {
  const usmc = all.filter(c => c.f.startsWith("USMC") && c.p === 152);
  assert.equal(usmc.length, 2);
  assert.match(usmc[0].t, /\(b\) Chlorine bleach\. The strength of the solution, number of$/); assert.doesNotMatch(usmc[0].t, /GTTS/);
  assert.match(usmc[1].t, /GTTS/);
});
await test("fixture reproduces the bug: the old retrieval sends 'bleach' but no quantity for the water question", () => {
  const old = oldSearch(all.filter(c => !c.f.startsWith("kit-note-")), Q);   // the notes of that time: no kit notes
  assert.ok(old.some(c => /bleach/i.test(c.t)), "old top 6 mention bleach");
  assert.ok(!old.some(c => QUANTITY.test(c.t)), "old top 6 had a quantity: " + old.map(c => c.f + " " + c.p).join("; "));
});
const ix = R.createIndex(all.map(c => ({...c})));
await test("retrieval: 'make water safe to drink' now gets passages with the actual bleach quantities", () => {
  const hits = R.search(ix, Q);
  assert.ok(hits.length <= 6);
  const ctx = hits.map(h => h.t).join("\n");
  assert.match(ctx, /10GTTS\/30 MIN/, "USMC drops table (the chunk after the cut) is sent");
  assert.match(ctx, /All figures are based on one quart of water/);
  assert.match(ctx, /1 gallon\s+1\/4 teaspoon/, "WA DoH bleach table is sent");
  const usmc = hits.filter(h => h.f.startsWith("USMC") && h.p === 152);
  assert.equal(usmc.length, 1, "the two USMC p152 chunks are one merged source");
  assert.match(usmc[0].t, /Chlorine bleach\. The strength of the solution, number of drops and contact time/, "merged without the overlap gap");
  assert.equal(usmc[0].t.split("(b) Chlorine bleach").length, 2, "overlap not duplicated");
  assert.ok(ctx.length <= 9000 + 900);
});
for (const q of ["How do I purify water?", "water purification", "purifying drinking water", "Is the creek water drinkable?", "how much bleach for water"]){
  await test(`retrieval: "${q}" reaches a bleach / iodine quantity`, () => {
    assert.match(R.search(ix, q).map(h => h.t).join("\n"), QUANTITY);
  });
}
await test("retrieval: stemming and query expansion", () => {
  for (const w of ["purify", "purified", "purifying", "purification", "purifies"]) assert.equal(R.stem(w), "purif");
  for (const [a, b] of [["drinking", "drink"], ["boiled", "boil"], ["disinfection", "disinfect"], ["disinfectant", "disinfect"], ["drops", "drop"]])
    assert.equal(R.stem(a), b);
  const t = R.queryTerms(Q);
  assert.equal(t.get("water"), 1); assert.equal(t.get("drink"), 1);
  assert.equal(t.get("bleach"), R.EXPAND_WEIGHT); assert.equal(t.get("purif"), R.EXPAND_WEIGHT);
  assert.equal(R.queryTerms("How do I treat a boil on my arm?").get("bleach"), undefined, "no water words, no expansion");
});
await test("retrieval: snake bite finds the kit snake-bite note in the top two; kit notes come first", () => {
  const h = R.search(ix, "How do I treat a snake bite?");
  assert.ok(h.slice(0, 2).some(x => x.f === SNAKE), h.map(x => x.f + " " + x.p).join("; "));
  const firstPdf = h.findIndex(x => !R.isNote(x));
  assert.ok(firstPdf < 0 || h.slice(firstPdf).every(x => !R.isNote(x)), "no note after a PDF");
});
await test("retrieval: user-added PDFs (blob) and notes keep their own pages; at most 2 sources per page", () => {
  const extra = [{f: "x.pdf", p: 1, t: "alpha bravo charlie ".repeat(10), blob: "blob:1"}, {f: "x.pdf", p: 1, t: "delta echo alpha ".repeat(10), blob: "blob:1"},
    {f: "x.pdf", p: 2, t: "alpha zulu ".repeat(10), blob: "blob:1"}];
  const i2 = R.createIndex([...extra]);
  const h = R.search(i2, "alpha");
  assert.equal(h.length, 2); assert.equal(h[0].blob, "blob:1");
  assert.equal(h.filter(x => x.p === 1).length, 1, "consecutive chunks of page 1 merged into one source");
});
await test("prompt: no topic example; only the question; the model writes no figures, it points to the sources", () => {
  const p = R.SYSTEM_PROMPT;
  assert.doesNotMatch(p, /snake|tourniquet|constricting/i);
  assert.match(p, /Answer ONLY the question asked/);
  assert.match(p, /using ONLY the numbered sources/);
  assert.match(p, /Never write a number or amount yourself: no doses, amounts, ratios, percentages, temperatures, times, counts or phone numbers other than 000, in digits or in words/);
  assert.match(p, /The source passages are shown to the reader word for word above your answer/);
  for (const c of ["product strength", "amount of water", "clear, cloudy or cold water", "waiting time", "age"]) assert.ok(p.includes(c), c);
  assert.match(p, /For medicines, never give a dose/);
  assert.match(p, /If the sources do not answer the question, say so plainly, with no citation, instead of answering from memory, and say who can help: 000 in an emergency/);
  assert.match(p, /in full sentences even for an amount\. Put citations inside sentences, never on their own\./);
  assert.match(p, /Kit notes are listed first/);
  assert.doesNotMatch(p, /exactly as its source states it|quote the rows/, "nothing asks it to restate amounts");
  assert.ok(p.length < 2000, "short enough for a 4B model: " + p.length);
  assert.match(p, /000/);
  const m = R.buildMessages(Q, R.search(ix, Q), c => c.f, c => `page ${c.p}`);
  assert.equal(m[0].content, p);
  assert.match(m[1].content, /^Sources:\n\[1\] /); assert.match(m[1].content, /Question: How do I make water safe to drink\?/);
  assert.match(m[1].content, /Do not write any numbers or amounts: the sources are shown to the reader word for word\.$/);
});
await test("prompt: a not-covered answer is not asked for a citation, and gives the referral (no \"[None]\" placeholder)", () => {
  // The live eval: told to cite "every claim" and to answer "with citations", the model ended its refusals with "[None]"
  // and dropped the referral. A citation is asked per fact taken from a source; a not-covered answer has none.
  const p = R.SYSTEM_PROMPT, u = R.buildMessages(Q, R.search(ix, Q), c => c.f, c => `page ${c.p}`)[1].content;
  assert.doesNotMatch(p + u, /cite every|every claim|every answer|with citations|always cite|must cite/i, "nothing asks every answer to carry a citation");
  assert.match(p, /Cite each fact from a source with its number in square brackets/);
  const notCovered = p.match(/If the sources do not answer the question[^.]*\./)[0];
  assert.match(notCovered, /with no citation/); assert.match(notCovered, /instead of answering from memory/);
  assert.match(notCovered, /who can help: 000 in an emergency, otherwise a qualified professional/);
  assert.match(p, /For medicines, never give a dose: [^.]*always to follow the packet or label, a pharmacist, Healthdirect or a doctor\./, "the medicine referral, also on a refusal");
  assert.match(p, /using ONLY the numbered sources/, "citations still point to the sources sent");
  assert.doesNotMatch(p + u, /\[none\]|n\/a/i, "no placeholder to copy");
});

// ---------------------------------------------------------------- amounts by construction (quote.js)
// The real index chunks of USMC p152 / p208 and WA DoH p2 (from a kit's index.js), with the notes, distractors and filler.
const WATER = fs.readFileSync(path.join(ROOT, "tests/fixtures/water-chunks.txt"), "utf8").split(/^=== /m).slice(1).map(b => {
  const nl = b.indexOf("\n"), m = b.slice(0, nl).match(/^(.*) page (\d+)$/); return {f: m[1], p: +m[2], t: b.slice(nl + 1).trim()}; });
const all2 = [...all.filter(c => R.isNote(c) || c.f === "filler.pdf" || c.f.startsWith("Ready") || c.f.startsWith("FM21")), ...WATER].map(c => ({...c}));
const ix2 = R.createIndex(all2);
const QB = "How much bleach do I add to purify water?";
const readPage = rel => fs.readFileSync(path.join(ROOT, rel), "utf8");
const link = QT.srcLink, where = QT.where, title = c => c.f;   // the page's own helpers (rag.js imports them)
const unesc = s => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const LABEL = `<p class="ai-label">${QT.SUMMARY_LABEL.replace(/"/g, "&quot;")}</p>`, EMPTY = `<p class="caution">${QT.EMPTY.replace(/"/g, "&quot;")}</p>`;
const WA_ROWS = " 1 quart/1 liter 5 drops\n 1/2 gallon/2 quarts/2 liters 10 drops\n 1 gallon 1/4 teaspoon\n 5 gallons 1 teaspoon\n 10 gallons 2 teaspoons";
const USMC_ROWS = " PERCENT CLEAR WATER CLOUDY WATER COLD WATER\n 1% 10GTTS/30 MIN 20GTS/30 MIN 10GTTS/60MIN\n" +
  " 4-6% 2GTTS/30 MIN 4GTTS/30 MIN 2GTTS/60 MIN\n 7-10% 1 GTTS/30 MIN 2GTTS/30 MIN 1 GTTS/60 MIN";
// The answer the 4B model really gave for the water question (PR #14, small kit).
const BAD = "Use household bleach (chlorine) as follows: For clear water: add 10 drops of bleach per gallon (or 5 drops per quart) [6]. " +
  "For cloudy or cold water: filter the water first, then add 20 drops per gallon (or 10 drops per quart) [6]. " +
  "Let the water stand for at least 60 minutes before drinking.";
// Answers with figures in every form a model writes them.
const FIGURE_ANSWERS = [BAD,
  "Boil it for one full minute [1], or two and a half minutes at altitude, or ten minutes anywhere [2].",
  "Use 5.25-8.25% bleach: 5 drops per 1 quart/1 liter, 1/4 teaspoon per gallon, 1½ tsp for 5 gallons, ½ cup [1].",
  "Give 30 compressions then 2 breaths (30:2) at 100-120 a minute, about one third of the chest depth [1].",
  "1. Add 5 drops [1].\n2. Wait 30 minutes.\n3) Call 000, or 112 from a mobile.\n\n- 10GTTS/30 MIN\n- 4-6% 2GTTS/30 MIN",
  "A child aged 6 to 12 years may take 250 mg every 4 to 6 hours, no more than 4 doses in 24 hours [3].",
  "Half an hour, a teaspoon per gallon, 70°C, 160 °F, 1,000 litres, 2 tablets, 3 times a day, 2.5 ml, 10 per cent, 200 metres [1]."];
// A page's visible text outside the quote boxes, and the digits in it that are not 000, 13 11 26, 1800 022 222 or a [n] citation.
const outsideBoxes = html => unesc(html.replace(/<details class="quote"[\s\S]*?<\/details>/g, " ").replace(/<[^>]+>/g, " "));
const strayDigits = t => t.replace(/(?<![\d.,])000(?![.,]?\d)|13 11 26|1800 022 222|\[\d{1,3}\]/g, " ").match(/\d+/g) || [];

await test("strip: every figure, in digits or words, becomes [see source] (with its unit and range)", () => {
  const cases = [
    ["Add 5 drops per quart of 5.25-8.25% bleach [1] and wait 60 minutes.", "Add [see source] per quart of [see source] bleach [1] and wait [see source].", 3],
    ["Boil for one full minute, or two and a half hours [2].", "Boil for [see source], or [see source] [2].", 2],
    ["Ten per cent, half an hour, a teaspoon per gallon, one or two drops, one third of the depth.",
     "[see source], [see source], [see source] per gallon, [see source], [see source] of the depth.", 5],
    ["10GTTS/30 MIN; 1/2 gallon/2 quarts/2 liters 10 drops; 1½ tsp; ½ cup; 30:2; 1,000 litres; 70°C; 70 °C",
     "[see source]; [see source]; [see source]; [see source]; [see source]; [see source]; [see source]; [see source]", null],
    ["Step 2, then 112 or 132 500.", "Step [see source], then [see source].", null],
    // a word between the number and its noun, and a rate with "per" (PR 19 review)
    ["Give up to five back blows, then five chest thrusts [1].", "Give up to [see source] back blows, then [see source] chest thrusts [1].", 2],
    ["Give two rescue breaths after every thirty compressions.", "Give [see source] rescue breaths after every [see source] compressions.", 2],
    ["Push one hundred to one hundred and twenty per minute [1].", "Push [see source] [1].", 1],
    ["Add ten clean drops; take two a day; wait three more full minutes.", "Add [see source]; take [see source]; wait [see source].", 3],
  ];
  for (const [inp, out, n] of cases){ const r = QT.stripFigures(inp); assert.equal(r.text, out, inp); if (n != null) assert.equal(r.count, n, inp); }
  for (const a of FIGURE_ANSWERS) assert.deepEqual(QT.leftoverDigits(QT.stripFigures(a).text), [], a);
  assert.equal(QT.stripFigures(BAD).count, 5, "the invented answer: five figures, all stripped");
});
await test("strip: only 000, 13 11 26, 1800 022 222, [n] citations and list numbers stay; words and codes are not figures", () => {
  const keep = "Call 000 now. Poisons Information Centre 13 11 26. Healthdirect 1800 022 222. See [1][2] and [12].";
  assert.deepEqual(QT.stripFigures(keep), {text: keep, count: 0});
  assert.deepEqual(QT.stripFigures("1. Keep still.\n2) Bandage firmly.\n  3. Splint."), {text: "1. Keep still.\n2) Bandage firmly.\n  3. Splint.", count: 0});
  const words = "Someone often has a 4WD, COVID-19 or H5N1; the 3rd step; no one; once; a second bandage; one person; a few drops.";
  assert.deepEqual(QT.stripFigures(words), {text: words, count: 0});
  assert.deepEqual(QT.leftoverDigits(QT.stripFigures("Call 1000, 0000 or 13 11 27").text), [], "only the exact numbers stay");
  assert.equal(QT.stripFigures("1,000 litres").text, "[see source]", "000 inside a number is not kept");
  const plain = "Use two hands, then one person holds the limb; two of the people help.";
  assert.deepEqual(QT.stripFigures(plain), {text: plain, count: 0}, "a number word is not a figure without its noun");
  assert.deepEqual(QT.leftoverNumberWords(plain), ["two", "two"], "but the eval's wider net still sees it (needs review)");
  assert.deepEqual(QT.leftoverNumberWords("no one; one person; once"), []);
  for (const a of FIGURE_ANSWERS) assert.deepEqual(QT.stripFigures(QT.stripFigures(a).text).count, 0, "stripping twice finds nothing");
});
await test("rendering: no figure appears outside a quote box on the Manuals page", () => {
  for (const q of [Q, QB, "How do I treat a snake bite?", "How long should I boil water?"]) for (const a of FIGURE_ANSWERS){
    const hits = R.search(ix2, q), cite = n => hits[n - 1] ? link(hits[n - 1]) : null;
    const html = QT.renderAnswer(a, {cite}).html + QT.renderSources(hits, title, where, link);
    assert.deepEqual(strayDigits(outsideBoxes(html)), [], `${q} / ${a}`);
    assert.match(html, /class="see-source"/);
  }
  // the static page text and the fixed caveat hold only the kept numbers too
  const h = readPage("www/docs/index.html");
  assert.deepEqual(strayDigits(outsideBoxes(h.slice(h.indexOf("<main>"), h.indexOf("<details>")))), []);
  assert.deepEqual(strayDigits([QT.SOURCES_HEADING, QT.CAVEAT, QT.POINTER, QT.NOT_COVERED, QT.SUMMARY_LABEL, QT.EMPTY, QT.CUT_OFF, QT.NO_AI].join(" ")), []);
});
for (const mc of [9000, R.sourceBudget(4096, QB)]){
  await test(`rendering (${mc} chars of sources): every source sent is a quote box with the WHOLE passage, word for word, and its link`, () => {
    for (const q of [Q, QB]){
      const hits = R.search(ix2, q, {maxChars: mc}), html = QT.renderSources(hits, title, where, link);
      assert.equal(html.split('<details class="quote"').length - 1, hits.length, "one box per source sent");
      hits.forEach((h, i) => {
        const box = html.slice(html.indexOf(`id="src-${i + 1}"`), html.indexOf("</details>", html.indexOf(`id="src-${i + 1}"`)));
        assert.ok(box.includes(`<a href="${link(h)}" target="_blank" rel="noopener">[${i + 1}] ${esc(title(h))}, ${esc(where(h))}</a>`), "citation: number, document, page / section, link");
        assert.ok(unesc(box).includes(h.t), "the whole passage, unchanged");
        assert.ok(box.startsWith(`id="src-${i + 1}" open>`), "every passage open, whether or not it holds a figure");
      });
      const text = unesc(html);
      assert.ok(text.includes("1 quart / 1 litre 5 drops") || text.includes(WA_ROWS), q + ": a bleach table, verbatim");
    }
    const hits = R.search(R.createIndex(WATER.map(c => ({...c}))), QB, {maxChars: mc}), text = unesc(QT.renderSources(hits, title, where, link));
    assert.ok(text.includes(WA_ROWS), "manuals only: the WA DoH table rows, line by line");
    assert.ok(text.includes(USMC_ROWS), "manuals only: the USMC table with its strength and water columns");
    assert.ok(text.includes("(b) Chlorine bleach. The strength of the solution, number of drops and contact time must be\n considered."), "heading kept");
    assert.ok(text.includes("Mix thoroughly and let stand for at least 60 minutes before drinking."), "conditions kept");
  });
}
await test("rendering: a medicine passage is shown whole, warnings included, with the fixed caveat and pointer (no medicine validator)", () => {
  const med = {f: "medicines.pdf", p: 12, t: "Paracetamol tablets 500 mg\nAdults and children 12 years and over: 1 to 2 tablets every 4 to 6 hours.\n" +
    "Children 6-11 years: half to 1 tablet every 4 to 6 hours.\nDo not give more than 4 doses in 24 hours.\nNot for children under 6 years."};
  const html = QT.renderSources([med], title, where, link), text = unesc(html);
  assert.ok(text.includes(med.t), "the whole passage, including 'Not for children under 6 years.'");
  assert.ok(text.includes(QT.CAVEAT) && text.includes(QT.POINTER), "fixed caveat and the medicine pointer");
  assert.match(QT.POINTER, /packet or label, or ask a pharmacist or Healthdirect \(1800 022 222\)/);
  const a = QT.renderAnswer("Give 250 mg [1]. Children under six should not take it. Do not exceed four doses in 24 hours [1].", {cite: () => link(med)});
  assert.deepEqual(strayDigits(outsideBoxes(a.html)), []);
  assert.ok(a.stripped >= 2);
});
await test("rendering: kit notes are shown in full and labelled while they await review", () => {
  const hits = R.search(ix2, "Should I wash a snake bite?"), html = QT.renderSources(hits, title, where, link);
  assert.equal(hits[0].f, SNAKE, hits.map(h => h.f).join("; "));
  const note = all.find(c => c.f === SNAKE);
  assert.ok(unesc(html).includes(note.t), "whole note section");
  assert.ok(html.includes(`[1] ${SNAKE}, section &quot;${note.p}&quot;</a> <span class="tag">${QT.REVIEW_TAG}</span>`));
  assert.ok(!QT.renderSources([{...note, review: false}], title, where, link).includes(QT.REVIEW_TAG), "no tag once reviewed");
});
await test("rendering: every citation links to a passage that was sent; others stay plain text", () => {
  const hits = R.search(ix2, Q), cite = n => hits[n - 1] ? link(hits[n - 1]) : null;
  const {html} = QT.renderAnswer(`Boil it [1]. Bleach works too [${hits.length}]. See also [${hits.length + 3}].`, {cite});
  const hrefs = [...html.matchAll(/<a href="([^"]+)"/g)].map(m => unesc(m[1]));
  assert.equal(hrefs.length, 2);
  for (const h of hrefs) assert.ok(hits.some(x => link(x) === h), h);
  assert.ok(html.includes(`[${hits.length + 3}]`) && !html.includes(`>[${hits.length + 3}]</a>`), "a source that was not sent is not a link");
});
await test("rendering: answers are never shown empty or silently cut off; <think> is not shown", () => {
  assert.equal(QT.renderAnswer("").html, LABEL + EMPTY);
  assert.equal(QT.renderAnswer("  \n[1]\n").html, LABEL + EMPTY, "a citation-only answer is empty");
  assert.match(QT.renderAnswer("Boil it [1]", {finish: "length"}).html, new RegExp(`<p class="caution">${QT.CUT_OFF}</p>$`));
  assert.doesNotMatch(QT.renderAnswer("Boil it [1]", {finish: "stop"}).html, /caution/);
  assert.equal(QT.renderAnswer("<think>5 drops?</think>Boil it [1].").html, LABEL + "<p>Boil it [1].</p>");
  assert.match(QT.renderAnswer("", {error: "TypeError: Failed to fetch"}).html, /^<p class="ai-label">.*Could not reach the local AI.*Failed to fetch\)<\/p>$/);
  assert.match(QT.renderAnswer("Use [see source] as shown").html, /Use \[see source\] as shown/, "a literal marker from the model stays text");
});
await test("source first: the passages come first, whole and open, whatever the AI summary is (bad, empty, cut off, refused, error, none)", () => {
  for (const q of [Q, QB, "How do I treat a snake bite?"]){
    const hits = R.search(ix2, q), cite = n => hits[n - 1] ? link(hits[n - 1]) : null;
    const summaries = [
      ["search only (no AI)", ""],
      ["a wrong summary", QT.renderAnswer("Apply a constricting band and wash the bite [2]. Use 5 drops [9].", {cite}).html],
      ["a garbled one", QT.renderAnswer("</pre></details><details>[1][1][[ 5 5 5 <b>", {cite}).html],
      ["an empty one", QT.renderAnswer("", {cite}).html],
      ["citations only", QT.renderAnswer("[1][4]", {cite}).html],
      ["cut off", QT.renderAnswer("Boil it for", {cite, finish: "length"}).html],
      ["a refusal", QT.renderAnswer("I cannot help with that.", {cite}).html],
      ["the AI unreachable", QT.renderAnswer("", {error: "TypeError: Failed to fetch"}).html],
      ...FIGURE_ANSWERS.map(a => ["figures", QT.renderAnswer(a, {cite}).html])];
    const alone = QT.renderSources(hits, title, where, link);
    for (const [what, ans] of summaries){
      const html = QT.renderResult(hits, title, where, link, ans), at = html.indexOf('<div id="answer"');
      assert.ok(html.startsWith(`<h3>${QT.SOURCES_HEADING}</h3>`), what + ": the passages' heading comes first");
      assert.ok(html.startsWith(alone), what + ": the passages are exactly what renderSources shows, before anything else");
      assert.equal(html.slice(at), `<div id="answer" class="answer md" aria-live="polite">${ans}</div>`, what + ": the summary is only in its box, at the end");
      hits.forEach((h, i) => {
        const k = html.indexOf(`<details class="quote" id="src-${i + 1}" open>`);
        assert.ok(k >= 0 && k < at, `${what}: [${i + 1}] open, above the summary`);
        assert.ok(html.indexOf(`<pre>${esc(h.t)}</pre>`, k) < at, `${what}: [${i + 1}] the whole passage, unchanged`);
      });
      assert.deepEqual(strayDigits(outsideBoxes(html.replace(/\(TypeError[^)]*\)/, ""))), [], what + ": no figure outside the passages");
      if (ans) assert.ok(ans.startsWith(LABEL), what + ": labelled as an AI summary");
    }
  }
  assert.equal(QT.renderResult([], title, where, link, "x"), `<p>${QT.NOT_COVERED}</p>`, "nothing matched: the fixed message only");
  assert.match(QT.SUMMARY_LABEL, /^AI summary of the passages above\. It can be wrong/);
});
await test("answer mode: www/settings.json ships source-first; a missing, unreadable or invalid setting is source-first", async () => {
  assert.equal(QT.DEFAULT_MODE, "source-first");
  assert.deepEqual(QT.ANSWER_MODES, ["source-first", "ai-led"]);
  assert.equal(JSON.parse(readPage("www/settings.json")).answer_mode, "source-first", "the kit ships the safe default");
  assert.equal(QT.answerMode({answer_mode: "ai-led"}), "ai-led");
  assert.equal(QT.answerMode({answer_mode: "source-first"}), "source-first");
  for (const bad of [undefined, null, "ai-led", 7, [], {}, {answer_mode: ""}, {answer_mode: "AI-LED"}, {answer_mode: " ai-led"},
    {answer_mode: "ai_led"}, {answer_mode: ["ai-led"]}, {answer_mode: "constructor"}, {answer_mode: "toString"}, {answerMode: "ai-led"}])
    assert.equal(QT.answerMode(bad), "source-first", JSON.stringify(bad));
  const res = (status, body) => async () => ({ok: status === 200, status, json: async () => JSON.parse(body)});
  assert.equal(await QT.loadAnswerMode(res(200, '{"answer_mode": "ai-led"}')), "ai-led");
  assert.equal(await QT.loadAnswerMode(res(200, readPage("www/settings.json"))), "source-first");
  assert.equal(await QT.loadAnswerMode(res(404, '{"answer_mode": "ai-led"}')), "source-first", "missing file");
  assert.equal(await QT.loadAnswerMode(res(200, '{"answer_mode": "ai-led",}')), "source-first", "broken JSON");
  assert.equal(await QT.loadAnswerMode(res(200, '{"answer_mode": "fast"}')), "source-first", "unknown value");
  assert.equal(await QT.loadAnswerMode(async () => { throw new TypeError("Failed to fetch"); }), "source-first", "unreadable");
  let asked = null; await QT.loadAnswerMode(async (u, o) => { asked = [u, o]; return {ok: false}; });
  assert.deepEqual(asked, ["../settings.json", {cache: "no-store"}], "the kit's www/settings.json, re-read on each page load");
  // the defaults: unchanged wording and layout when no mode (or a bad one) is passed, as the eval renders it
  const hits = R.search(ix2, Q), ans = QT.renderAnswer("Boil it [1].").html;
  assert.equal(QT.renderResult(hits, title, where, link, ans), QT.renderResult(hits, title, where, link, ans, "source-first"));
  assert.equal(QT.renderResult(hits, title, where, link, ans, "bogus"), QT.renderResult(hits, title, where, link, ans), "an unknown mode is the default");
  assert.equal(QT.renderAnswer("x", {mode: "bogus"}).html, QT.renderAnswer("x").html);
  // the page: rag.js reads the mode once and uses it for the layout, the wording and the intro note
  const js = readPage("www/docs/rag.js"), h = readPage("www/docs/index.html");
  assert.match(js, /const mode = await loadAnswerMode\(\);/);
  assert.match(js, /\$\("modeNote"\)\.textContent = TEXT\[mode\]\.note;/);
  assert.ok(h.includes(`<p class="note" id="modeNote">${QT.TEXT["source-first"].note}</p>`), "the page's own note is the default's");
});
await test("answer mode: both layouts show every passage whole, open and cited; only the order and above / below change", () => {
  for (const q of [Q, QB, "How do I treat a snake bite?"]){
    const hits = R.search(ix2, q), cite = n => hits[n - 1] ? link(hits[n - 1]) : null;
    for (const mode of QT.ANSWER_MODES){
      const T = QT.TEXT[mode], label = `<p class="ai-label">${esc(T.label)}</p>`;
      const answers = [
        ["search only (no AI)", ""],
        ["a wrong answer", QT.renderAnswer("Apply a constricting band [2]. Use 5 drops [9].", {cite, mode}).html],
        ["a garbled one", QT.renderAnswer("</pre></details><details>[1][1][[ 5 5 5 <b>", {cite, mode}).html],
        ["an empty one", QT.renderAnswer("", {cite, mode}).html],
        ["cut off", QT.renderAnswer("Boil it for", {cite, mode, finish: "length"}).html],
        ["the AI unreachable", QT.renderAnswer("", {error: "TypeError: Failed to fetch", mode}).html],
        ...FIGURE_ANSWERS.map(a => ["figures", QT.renderAnswer(a, {cite, mode}).html])];
      const sources = QT.renderSources(hits, title, where, link, mode);
      for (const [what, ans] of answers){
        const html = QT.renderResult(hits, title, where, link, ans, mode), tag = `${mode} / ${what}`;
        const box = `<div id="answer" class="answer md" aria-live="polite">${ans}</div>`;
        assert.equal(html, mode === "ai-led" ? box + sources : sources + box, tag + ": the answer box and the passages, in the mode's order");
        assert.ok(sources.startsWith(`<h3>${QT.SOURCES_HEADING}</h3><p class="small caveat">${esc(T.caveat)} `), tag + ": heading and caveat");
        hits.forEach((c, i) => {
          const k = html.indexOf(`<details class="quote" id="src-${i + 1}" open><summary><a href="${esc(link(c))}" target="_blank" rel="noopener">` +
            `[${i + 1}] ${esc(title(c))}, ${esc(where(c))}</a>`);
          assert.ok(k >= 0, `${tag}: [${i + 1}] open, with its citation, document, page and link`);
          assert.ok(html.indexOf(`<pre>${esc(c.t)}</pre>`, k) > k, `${tag}: [${i + 1}] the whole passage, unchanged`);
        });
        assert.deepEqual(strayDigits(outsideBoxes(html.replace(/\(TypeError[^)]*\)/, ""))), [], tag + ": no figure outside the passages");
        if (ans) assert.ok(ans.startsWith(label), tag + ": labelled, saying the AI can be wrong");
        assert.equal((html.match(/aria-live/g) || []).length, 1, tag + ": only the answer box is live");
      }
    }
  }
  // the same "can be wrong" warning in both modes, pointing the reader at the passages where they are
  const S = QT.TEXT["source-first"], A = QT.TEXT["ai-led"];
  assert.deepEqual(Object.keys(A), Object.keys(S));
  assert.match(A.label, /^AI answer from the passages below\. It can be wrong or leave things out: check it against the passages\./);
  assert.match(S.label, /^AI summary of the passages above\. It can be wrong/);
  for (const T of [S, A]){ assert.match(T.caveat, /can be wrong/); assert.match(T.note, /it can be wrong/); assert.ok(T.label.endsWith(S.label.slice(S.label.indexOf("The AI writes no amounts")))); }
  for (const k of ["caveat", "label", "empty", "cutOff", "noAI", "seeTitle", "thinking"]) assert.doesNotMatch(A[k], /\babove\b(?! them)/, "ai-led: the passages are below: " + k);
  for (const k of ["label", "empty", "cutOff", "noAI", "seeTitle", "thinking"]) assert.doesNotMatch(S[k], /\bbelow\b/, "source-first: the passages are above: " + k);
  assert.equal(QT.SUMMARY_LABEL, S.label); assert.equal(QT.CAVEAT, S.caveat);
});
await test("rendering: source text and answers are escaped (a passage cannot inject HTML)", () => {
  const evil = {f: "evil.pdf", p: 1, t: "Treat water. <img src=x onerror=alert(1)> \"Done\" & ok.", blob: "blob:y"};
  const html = QT.renderSources([evil], title, where, link);
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;") && html.includes("&quot;Done&quot; &amp; ok."));
  assert.ok(!/<img|<(?!\/?(h3|p|details|summary|a|pre|span)\b)[a-z]/i.test(html), "only our tags: " + html.match(/<[a-z]+/gi));
  assert.ok(html.includes('href="blob:y#page=1"'), "user PDFs link to their blob page");
  onlyOurTags(QT.renderAnswer("<script>x</script> 5 drops [1]", {cite: () => "a.pdf#page=1"}).html.replace(LABEL, "").replace(/<span class="see-source" title="[^"]*">/g, "<em>").replace(/<\/span>/g, "</em>"));
});
await test("retrieval: for amount questions, passages with dose figures rank higher (the drops table above its prose)", () => {
  const rank = (q, opt) => R.scoreAll(ix2, q, opt).map(([, c]) => c);
  const at = (list, f, p, k) => list.findIndex(c => c.f.startsWith(f) && c.p === p && c.t === WATER.filter(w => w.f.startsWith(f) && w.p === p)[k].t);
  const off = rank(QB, {figures: false}), on = rank(QB);
  assert.ok(at(off, "USMC", 152, 1) > at(off, "USMC", 152, 0), "without the boost the prose chunk is first");
  assert.ok(at(on, "USMC", 152, 1) < at(on, "USMC", 152, 0), "with it the bleach table chunk is first");
  assert.equal(R.doseFigures(" 1% 10GTTS/30 MIN 20GTS/30 MIN 10GTTS/60MIN"), 4);
  assert.equal(R.doseFigures("wait 30 minutes at 60 °C"), 0, "times and temperatures are not doses");
  const s = "What should I do in a bushfire?";
  assert.deepEqual(R.scoreAll(ix2, s).map(x => x[0]), R.scoreAll(ix2, s, {figures: false}).map(x => x[0]), "other questions unchanged");
});
await test("retrieval: the water questions put the kit bleach / boiling notes first, with their tables", () => {
  for (const q of [Q, QB, "How do I make water safe to drink with bleach?"]){
    const hits = R.search(ix2, q, {maxChars: R.sourceBudget(4096, q)});
    assert.ok(R.isNote(hits[0]), q + ": " + hits.map(h => h.f).join("; "));
    assert.ok(hits.some(h => h.f === "kit-note-water-bleach.txt" && /WA DoH table/.test(h.p)), q + ": " + hits.map(h => `${h.f}#${h.p}`).join("; "));
  }
});
await test("page: Ask the Manuals renders the passages first, then the AI summary, with quote.js; PR 15/17 figure matching is gone", () => {
  const h = readPage("www/docs/index.html"), js = readPage("www/docs/rag.js");
  assert.equal(h.split('<div id="result"').length, 2, "one result area; quote.js lays out the passages and the summary");
  assert.ok(!h.includes('id="answer"') && !h.includes('id="sources"') && !h.includes('id="srcH"'), "no second layout in the page");
  assert.match(h, /The passages the search finds are shown first, word for word/);
  assert.match(h, /labelled as an AI summary: it can be wrong, so rely on the passages/);
  assert.ok(!h.includes('id="exact"'));
  assert.match(js, /from "\.\/quote\.js"/);
  assert.match(js, /\$\("result"\)\.innerHTML = renderResult\(hits, title, where, srcLink, "", mode\)/);
  assert.ok(js.indexOf('$("result").innerHTML') < js.indexOf('$("searchOnly").checked'), "shown in search-only mode too, before the AI answers");
  assert.ok(js.indexOf('$("result").innerHTML') < js.indexOf("fetch(LLM"), "the passages are on screen before the AI is asked");
  assert.match(js, /out\.innerHTML = renderAnswer\(txt, \{cite, finish, mode\}\)\.html;/, "an empty answer goes through renderAnswer too");
  assert.match(js, /catch\(err\)\{ out\.innerHTML = renderAnswer\("", \{error: String\(err\), mode\}\)\.html; \}/, "an AI error is shown in the summary box only");
  assert.doesNotMatch(js.slice(js.indexOf("fetch(LLM")), /\$\("result"\)/, "nothing after the AI call touches the passages");
  assert.match(js, /import \{[^}]*srcLink, where[^}]*\} from "\.\/quote\.js"/, "one link / page helper, shared with the eval");
  // One live region, the summary box (quote.js), busy while it streams; the passages are not a live region.
  assert.doesNotMatch(h, /aria-live/, "the result area is not live: it would read out every passage");
  assert.equal((QT.renderResult([{f: "a.txt", p: 1, t: "x"}], title, where, link).match(/aria-live/g) || []).length, 1, "only the summary box is live");
  assert.ok(js.indexOf('out.setAttribute("aria-busy", "true")') >= 0 && js.indexOf('out.setAttribute("aria-busy", "true")') < js.indexOf("fetch(LLM"), "busy before streaming");
  assert.match(js, /finally \{ out\.removeAttribute\("aria-busy"\); \}/, "and not busy once done, whatever happened");
  assert.match(readPage("www/style.css"), /\.result \.answer:empty\{display:none\}/, "no empty summary box in search-only mode");
  assert.match(js, /buildMessages\(q, hits, title, where\)/);
  assert.ok(!fs.existsSync(path.join(ROOT, "www/docs/exact.js")) && !fs.existsSync(path.join(ROOT, "www/docs/dose.js")) && !fs.existsSync(path.join(ROOT, "www/medicine.js")));
  for (const f of ["www/docs/rag.js", "www/docs/retrieve.js", "www/docs/quote.js", "www/chat/chat.js", "tools/llm_eval.mjs"])
    assert.doesNotMatch(readPage(f), /figureInText|guardFigures|extractExact|guardMedicine|MED_NAMES|doseGrounded|ungroundedNumbers/, f);
  assert.match(readPage("www/style.css"), /\.quote pre\{white-space:pre-wrap/);
});

// A real index from a kit build (www/docs/index.js is generated, git-ignored): the same check on real data.
const IDX = path.join(ROOT, "www/docs/index.js");
const real = fs.existsSync(IDX) ? (() => { const sb = {window: {}}; vm.runInNewContext(fs.readFileSync(IDX, "utf8"), sb); return sb.window.DOCS_INDEX; })() : null;
if (real && real.chunks.length > 1000) {
  await test("real index: the water questions show bleach amounts in the quote boxes, and no figure outside them", () => {
    const rix = R.createIndex(real.chunks.map(c => ({...c})));
    for (const q of [Q, QB]){
      const h = R.search(rix, q), html = QT.renderSources(h, title, where, link);
      assert.match(unesc(html), QUANTITY, h.map(x => `${x.f} ${x.p}`).join("; "));
      assert.deepEqual(strayDigits(outsideBoxes(QT.renderAnswer(BAD, {cite: n => h[n - 1] ? link(h[n - 1]) : null}).html + html)), []);
    }
  });
} else console.log("skip real-index check (www/docs/index.js is not a full kit index here)");

// ---------------------------------------------------------------- notice + chat page
const notice = JSON.parse(fs.readFileSync(path.join(ROOT, "tools/ai-notice.json"), "utf8"));
const box = k => `<p class="warn ai-notice" role="note">${notice[k]}</p>`;
await test("notice text says the three things", () => {
  for (const k of ["sources", "chat"]){
    assert.match(notice[k], /^<b>AI can make mistakes\.<\/b> Always cross-check answers /);
    assert.match(notice[k], /Sources can be wrong or out of date too, but they're more reliable than the AI alone\.$/);
    assert.doesNotMatch(notice[k], /far more/i);
  }
  assert.match(notice.sources, /cross-check answers with the linked sources\./);
  assert.match(notice.chat, /against the Library or the manuals/);
});
const page = rel => fs.readFileSync(path.join(ROOT, rel), "utf8");
await test("notice on Ask the Manuals, next to the answer (visible before and after an answer)", () => {
  const h = page("www/docs/index.html");
  assert.equal(h.split(box("sources")).length, 2);
  const i = h.indexOf(box("sources"));
  assert.ok(i > h.indexOf('<form id="f"') && i < h.indexOf('<div id="result"'), "between the question box and the result");
  assert.doesNotMatch(h.slice(h.indexOf("ai-notice") - 200, i), /<details/, "not inside a collapsible");
});
await test("notice on the kit home page; the Chat tile opens the kit chat page", () => {
  const h = page("www/index.html");
  assert.ok(h.includes(box("sources")));
  assert.match(h, /<a class="tile" href="chat\/"><h2>Chat<\/h2>/);
  assert.doesNotMatch(h, /\bstatus\.textContent/, "bare `status` is window.status, not the element");
  assert.match(h, /document\.getElementById\("aiStatus"\)/);
});
await test("notice on the chat page, pinned above the conversation", () => {
  const h = page("www/chat/index.html");
  assert.ok(h.includes(`<div class="notice-bar">${box("chat")}</div>`));
  assert.ok(h.indexOf("notice-bar") < h.indexOf('id="log"'));
  assert.match(page("www/style.css"), /\.notice-bar\{position:sticky;top:0/);
  assert.match(h, /<script type="module" src="chat\.js"><\/script>/);
  assert.doesNotMatch(h, /https?:\/\//, "no external URLs");
});
await test("prompts: general rules only, no topic examples a small model could repeat as advice", () => {
  // The kit chat once answered a water question with "Never use open flames or torches to purify water...",
  // straight from a "(e.g. no flames or torches...)" example in its prompt; the manuals prompt had the
  // same problem with snake bite.
  const topics = /torch|flame|fire|snake|tourniquet|bleach|iodine|water|purif|chemical|knife|spider|jellyfish|e\.g\.|for example|such as/i;
  assert.doesNotMatch(chat.SYSTEM_PROMPT, topics);
  assert.doesNotMatch(R.SYSTEM_PROMPT, /torch|flame|snake|tourniquet|e\.g\.|for example/i);
});
await test("answers: a trailing citation-only line is dropped, citations inside text stay", () => {
  assert.equal(R.tidyAnswer("Add 5 drops [2].\n\n[2]"), "Add 5 drops [2].\n");
  assert.equal(R.tidyAnswer("Add 5 drops [2].\n[1][2]\n"), "Add 5 drops [2].\n");
  assert.equal(R.tidyAnswer("Add 5 drops [2]. [3]"), "Add 5 drops [2]. [3]");
  assert.equal(R.tidyAnswer("[1] says boil it."), "[1] says boil it.");
  assert.equal(R.tidyAnswer("[1][4]"), "\n", "an answer of citations only is empty (rag-boil-altitude: \"[1][4]\", then stop)");
  assert.equal(R.tidyAnswer("[1][4] Boil it for longer higher up."), "[1][4] Boil it for longer higher up.");
  assert.equal(QT.renderAnswer("[1][4]").html, LABEL + EMPTY, "shown as no answer, not as \"[1][4]\"");
  assert.match(page("www/docs/quote.js"), /tidyAnswer\(String\(text/);
});
await test("chat: kit system prompt and history trimming", () => {
  const p = chat.SYSTEM_PROMPT;
  for (const s of [/offline emergency assistant/, /practical, safe, conventional advice/, /never suggest anything unusual, improvised or dangerous/,
    /Answer only what was asked/, /not sure, say so/, /call 000/, /Do not give medication doses/, /wild plant or fungus is safe to eat/,
    /do not identify wild food/]) assert.match(p, s);
  const hist = [];
  for (let i = 0; i < 20; i++) hist.push({role: "user", content: "q".repeat(500)}, {role: "assistant", content: "a".repeat(500)});
  hist.push({role: "user", content: "last"});
  const m = chat.messages(hist);
  assert.equal(m[0].role, "system"); assert.equal(m[0].content, p);
  assert.equal(m[1].role, "user"); assert.equal(m.at(-1).content, "last");
  assert.ok(m.slice(1).reduce((n, x) => n + x.content.length, 0) <= 6000);
  assert.equal(chat.messages([{role: "user", content: "x".repeat(9000)}]).length, 2, "one long question is still sent");
});
await test("chat: 'New chat' while an answer streams drops that answer (no stray AI turn in the new chat)", () => {
  let stored = null; const store = {get: () => stored, set: v => { stored = v; }};
  const s1 = chat.createSession(store);
  const t1 = s1.ask("first?");
  assert.equal(s1.finish(t1, "answer one"), true);
  const t2 = s1.ask("second?");            // streaming...
  s1.clear();                              // "New chat" pressed; the old stream then ends (aborted, partial text)
  assert.equal(s1.finish(t2, "partial *(stopped)*"), false);
  assert.deepEqual(s1.history, []);
  assert.deepEqual(JSON.parse(stored), [], "nothing left in sessionStorage");
  assert.deepEqual(chat.createSession(store).history, [], "reload: no stray AI bubble");
  const t3 = s1.ask("new question");
  assert.equal(s1.finish(t3, "new answer"), true);
  assert.deepEqual(s1.history.map(m => m.role), ["user", "assistant"]);
  const t4 = s1.ask("no answer came");
  s1.finish(t4, "");
  assert.deepEqual(s1.history.map(m => m.content), ["new question", "new answer"], "an unanswered question is removed");
  // a turn asked just before "New chat" (still reading the context size): no longer current, so the page
  // stops before adding the AI bubble, and finish() drops it
  const t5 = s1.ask("asked, then New chat at once");
  assert.equal(s1.isCurrent(t5), true);
  s1.clear();
  assert.equal(s1.isCurrent(t5), false);
  assert.equal(s1.finish(t5, ""), false); assert.deepEqual(s1.history, []);
  stored = "{bad json"; assert.deepEqual(chat.createSession(store).history, []);
  stored = '{"not":"a list"}'; assert.deepEqual(chat.createSession(store).history, []);
});
await test("AI status: ready / loading (503) / down, re-checked every 3 s until ready, then every 30 s", async () => {
  const replies = [new Error("refused"), {ok: false, status: 503, body: {error: {code: 503}}}, {ok: true, body: {status: "ok"}}];
  let i = 0, url = "";
  const fetchFn = async u => { url = u; const r = replies[Math.min(i++, replies.length - 1)]; if (r instanceof Error) throw r;
    return {ok: r.ok, status: r.status || 200, json: async () => r.body}; };
  const el = {textContent: "", dataset: {}}, timers = [];
  const stop = AS.watchAI(el, "http://192.168.1.5", {fetchFn, setTimer: (f, ms) => timers.push([f, ms])});
  const step = async () => { for (let k = 0; k < 5; k++) await new Promise(r => setImmediate(r)); };
  await step(); assert.equal(el.textContent, "AI: starting / not running"); assert.equal(timers.at(-1)[1], 3000);
  assert.equal(url, "http://192.168.1.5:8080/health", "same host as the page (LAN mode)");
  timers.at(-1)[0](); await step(); assert.equal(el.textContent, "AI: loading…"); assert.equal(timers.at(-1)[1], 3000);
  timers.at(-1)[0](); await step(); assert.equal(el.textContent, "AI: ready"); assert.equal(timers.at(-1)[1], 30000);
  stop(); const n = timers.length; timers.at(-1)[0](); await step(); assert.equal(timers.length, n, "stopped");
  for (const f of ["www/index.html", "www/chat/chat.js"]) assert.match(page(f), /watchAI\(/, f + " polls with watchAI");
  // context: the server's real n_ctx (/props) first, then models.json (may be stale), then 4096
  const srv = (props, models) => async u => {
    const v = u.endsWith(":8080/props") ? props : u === "/models.json" ? models : undefined;
    if (v instanceof Error || v === undefined) throw v || new Error("404 " + u);
    return {json: async () => v};
  };
  assert.equal(await AS.aiContext("http://h", srv({default_generation_settings: {n_ctx: 4096}}, {ctx: 8192})), 4096, "/props wins over a stale models.json");
  assert.equal(await AS.aiContext("http://h", srv(new Error("old server"), {ctx: 8192})), 8192);
  assert.equal(await AS.aiContext("http://h", srv({}, {})), 4096);
  assert.equal(await AS.aiContext("http://h", srv(new Error("x"), new Error("y"))), 4096, "unknown ctx -> 4096");
});
await test("context budget: manuals prompt and chat history fit a 4096-token context with the answer", () => {
  // Estimate: 2 characters per token for the whole prompt (prose is ~4; tables and numbers are worse than prose,
  // so this is deliberately pessimistic), + the answer's max_tokens, + 50 tokens of chat-template markup.
  const tokens = msgs => Math.ceil(msgs.reduce((n, m) => n + m.content.length, 0) / R.CHARS_PER_TOKEN) + 50;
  assert.equal(R.sourceBudget(8192), 9000); assert.equal(R.sourceBudget(32768), 9000);
  assert.ok(R.sourceBudget(4096, "x".repeat(400)) === R.sourceBudget(4096) - 400, "a long question takes from the sources");
  assert.ok(R.sourceBudget(4096) <= 6000 && R.sourceBudget(4096) >= 4500, String(R.sourceBudget(4096)));
  assert.equal(R.sourceBudget(undefined), R.sourceBudget(4096));
  const many = [Q, "How do I treat a snake bite?", "bushfire smoke shelter food water burn", "How do I purify water?",
    fw.join(" "), "splint fracture bandage shelter fire signal"];
  for (const ctx of [4096, 8192]) for (const q of many) {
    const hits = R.search(ix, q, {maxChars: R.sourceBudget(ctx, q)});
    const chars = hits.reduce((n, h) => n + h.t.length, 0);
    assert.ok(chars <= R.sourceBudget(ctx, q), `${q} @${ctx}: ${chars} chars of sources`);
    const used = tokens(R.buildMessages(q, hits, c => "FM 21-76 US Army Survival Manual (public domain)", c => "page 227")) + R.ANSWER_TOKENS;
    assert.ok(used <= ctx, `${q} @${ctx}: ~${used} tokens > ${ctx}`);
  }
  // the water question still gets its quantities at 4096
  assert.match(R.search(ix, Q, {maxChars: R.sourceBudget(4096, Q)}).map(h => h.t).join("\n"), QUANTITY);
  // chat: history budget by ctx
  const hist = Array.from({length: 40}, (_, i) => ({role: i % 2 ? "assistant" : "user", content: "x".repeat(700)}));
  for (const ctx of [4096, 8192]) {
    const m = chat.messages(hist, chat.historyBudget(ctx));
    assert.ok(tokens(m) + chat.ANSWER_TOKENS <= ctx, `chat @${ctx}`);
  }
  assert.ok(chat.historyBudget(8192) > chat.historyBudget(4096));
  assert.match(page("www/docs/rag.js"), /search\(ix, q, \{maxChars: sourceBudget\(ctx, q\)\}\)/);
  assert.match(page("www/docs/rag.js"), /await aiContext\(`\$\{location\.protocol\}\/\/\$\{location\.hostname\}`\)/);
  assert.match(page("www/chat/chat.js"), /historyBudget\(await aiContext\(base\)\)/);
  // chat submit: busy (ctl set, Send disabled) BEFORE the first await, and a cleared turn stops there
  const js = page("www/chat/chat.js"), sub = js.slice(js.indexOf('$("f").onsubmit'));
  assert.ok(sub.indexOf("ctl = new AbortController()") < sub.indexOf("await "), "busy before the first await");
  assert.ok(sub.indexOf('$("send").disabled = true') < sub.indexOf("await "));
  assert.ok(sub.indexOf("if (!session.isCurrent(turn)") < sub.indexOf('bubble("assistant"'), "cleared turn stops before the AI bubble");
});
await test("pages use md.js / retrieve.js, no CDN or remote scripts", () => {
  for (const f of ["www/index.html", "www/docs/index.html", "www/chat/index.html"])
    for (const [, src] of page(f).matchAll(/<script[^>]*src="([^"]+)"/g)) assert.doesNotMatch(src, /^(https?:)?\/\//, f + " " + src);
  assert.match(page("www/docs/rag.js"), /from "\.\.\/md\.js"/);
  assert.match(page("www/docs/rag.js"), /from "\.\/retrieve\.js"/);
  assert.doesNotMatch(page("www/docs/rag.js"), /innerHTML = esc\(txt\)/);
});
process.exit(failed);
