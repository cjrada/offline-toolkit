// Ask the Manuals: amounts by construction. No dependencies besides md.js / retrieve.js; tests run it under node.
//
// A 4B model garbles numbers when it paraphrases a dosing table, and no checker of its free text stays simple
// (PR 15's figure matching and PR 17's age-band guard both became edge-case mazes). So on this page:
//   1. stripFigures(): every number in the model's answer, with its unit ("5 drops", "one full minute", "10%",
//      "1/2 gallon", "30:2", "112"), becomes [see source]. The only numbers kept are the fixed Australian
//      emergency numbers 000, 13 11 26 (Poisons) and 1800 022 222 (Healthdirect), the [n] citations and
//      list numbering. Nothing is compared with the sources: every figure goes.
//   2. renderSources(): every source sent to the model is shown as a quote box: the WHOLE passage, word for
//      word (table rows with their heading, notes and warnings), escaped, with a link to the source page.
//      No excerpt picking: a cut-down excerpt is how a "Not for children under 6" line gets lost.
//   3. Fixed wording only for the caveat and the "nothing matched" message.
// So every figure the reader sees on this page is the source's own, inside a quote box, and the count of
// figures the model tried to write is a prompt-quality number (the eval reports it), not a failure.
// Medicine doses take the same path: the passages, word for word, with the fixed caveat. Chat is not changed.
import {renderMarkdown, esc} from "../www/md.js";
// Baseline-eval copy of www/docs/quote.js from the accuracy redesign (dev): used ONLY by tools/llm_eval.mjs to score
// answers the way the new scorer does. The old app (www/) does not load it.
import {tidyAnswer} from "../www/docs/retrieve.js";
const isNote = c => typeof c.u === "string" && c.u.startsWith("notes/");

export const SEE_SOURCE = "[see source]";
export const NOT_COVERED = "Nothing in the manuals matched. Try other words, or search the Library (Kiwix).";
export const EMPTY = "The AI returned no answer. Try again, or tick \"search only\" and read the sources.";
export const CUT_OFF = "The answer was cut off. Read the source passages below.";
export const CAVEAT = "The AI does not write amounts on this page: where it left one out you see " + SEE_SOURCE + ". " +
  "Every amount is shown in the source passages below, word for word, with the conditions and warnings printed with it. " +
  "Check that it fits your situation (product strength, amount of water, the person's age and weight) and open the source to read it in full.";
export const POINTER = "For medicine doses, follow the instructions on the packet or label, or ask a pharmacist or Healthdirect " +
  "(1800 022 222). In an emergency, or if too much may have been taken, call 000 (Poisons Information Centre 13 11 26).";
export const REVIEW_TAG = "kit note, awaiting review";

// ---- 1. strip every figure
// Kept as they are: the emergency numbers, [n] citations, and "1." / "2)" list numbering at the start of a line.
const KEEP = /(?<![\d.,])000(?![.,]?\d)|\b13[ -]?11[ -]?26\b|\b1800[ -]?022[ -]?222\b|\[\d{1,3}\]|^[ \t]*\d{1,2}[.)](?=[ \t])/gm;
// Measures go with their number ("5 drops" -> [see source]); count words stay so the sentence still reads
// ("30 compressions" -> "[see source] compressions").
const UNITS = "drops?|gtts?|gts|teaspoon(?:ful)?s?|tsps?|tablespoon(?:ful)?s?|tbsps?|capfuls?|cup(?:ful)?s?|ml|mls|millilit(?:re|er)s?|" +
  "mg|milligrams?|mcg|micrograms?|grams?|g|kg|kilo(?:gram)?s?|lit(?:re|er)s?|l|quarts?|qts?|gallons?|gal|pints?|fl\\.?\\s*oz|ounces?|oz|" +
  "ppm|per\\s?cent|percent|%|minutes?|mins?|hours?|hrs?|h|seconds?|secs?|days?|weeks?|months?|years?|" +
  "metres?|meters?|m|km|kilomet(?:re|er)s?|cm|centimet(?:re|er)s?|mm|feet|foot|ft|inch(?:es)?|miles?|degrees?(?:\\s+(?:celsius|fahrenheit|c|f))?|°\\s*[cf]?|calories?|kcal";
const COUNT = "tablets?|tabs?|pills?|capsules?|doses?|puffs?|sachets?|parts?|times|breaths?|compressions?|blows?|thrusts?";
const ADJ = "(?:(?:full|whole|more|extra|additional|level|heaped|heaping|single)\\s+)?";
// digits: 5, 5.25, 1/4, 1 1/2, 1½, ½, 30:2, 1,000; a range ("5-10", "5 to 10", "5 or 10"); then its unit if any.
// Not part of a word or code ("4WD", "COVID-19", "H5N1", "3rd").
const D = "(?:\\d+(?:[.,:]\\d+)*(?:\\s*\\/\\s*\\d+)?(?:\\s+\\d+\\s*\\/\\s*\\d+)?[½¼¾⅓⅔⅛]?|[½¼¾⅓⅔⅛])";
const DIGITS = `(?<![A-Za-z][A-Za-z0-9]*-?)(?<![\\d.,])${D}(?:\\s*(?:-|–|to|or|and)\\s*${D})?` +
  `(?:\\s*(?:-\\s*)?${ADJ}(?:${UNITS})(?![A-Za-z]))?(?![A-Za-z0-9])`;
// words: "one minute", "two and a half hours", "ten per cent", "one or two drops", "one third", "half an hour", "a teaspoon".
const WN = "(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|" +
  "nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)";
const WSEQ = `${WN}(?:(?:[\\s-]+|\\s+and\\s+)${WN})*`;
const FRAC = "(?:half|halves|third|thirds|quarter|quarters)";
const UNITS_A = "(?:teaspoon(?:ful)?|tablespoon(?:ful)?|capful|cup(?:ful)?|drop|tablet|litre|liter|quart|gallon|pint|minute|hour)";
// Up to two descriptor words between a number word and its noun ("five back blows", "two rescue breaths", "ten clean
// drops"), never a word that starts a new clause or phrase. The one-letter units (g, l, m, h) need no descriptor.
const DESC = "(?:(?!(?:and|or|but|then|if|when|until|while|so|not|no|of|the|for|to|with|from|at|in|on|by|is|are|was|be)\\b)[a-z]+\\s+){0,2}";
const NUMW = `${WSEQ}(?:\\s+(?:or|to)\\s+${WSEQ})?`;
const WORDS = [
  `\\b${NUMW}(?:[\\s-]+and\\s+(?:a\\s+)?${FRAC})?[\\s-]+${ADJ}(?:${UNITS})(?![A-Za-z])`,
  `\\b${NUMW}(?:[\\s-]+and\\s+(?:a\\s+)?${FRAC})?[\\s-]+${DESC}(?!(?:g|l|m|h)\\b)(?:${UNITS})(?![A-Za-z])`,
  // a rate: "one hundred to one hundred and twenty per minute", "two a day", "five each hour"
  `\\b${NUMW}\\s+(?:per|a|an|each|every)\\s+(?:${UNITS})(?![A-Za-z])`,
  `\\b${NUMW}(?=[\\s-]+${DESC}(?:${COUNT})(?![A-Za-z]))`,
  `\\b(?:${WSEQ}|a|an)[\\s-]+${FRAC}\\b(?:\\s+(?:of\\s+)?(?:an?\\s+)?(?:${UNITS})(?![A-Za-z]))?`,
  `\\bhalf\\s+(?:a|an)\\s+(?:${UNITS})(?![A-Za-z])`,
  `\\b(?:a|an)\\s+${ADJ}${UNITS_A}s?\\b`,
].join("|");
const FIGURE = new RegExp(`${DIGITS}|${WORDS}`, "gim");
// "[see source] per [see source]", "[see source]/[see source]" -> one marker
const MARK = "\u0001", JOIN = new RegExp(`${MARK}(?:\\s*(?:\\/|-|–|per|to|or|in|of|for(?: each| every)?)?\\s*${MARK})+`, "g");

// -> {text, count}: the text with every figure replaced by mark, and how many figures the model wrote.
export function stripFigures(text, mark = SEE_SOURCE){
  const kept = []; let count = 0;   // kept numbers wait as one private-use character each (no digit in it)
  let t = String(text).replace(/[\u0001\uE000-\uF8FF]/g, "").replace(KEEP, m => String.fromCharCode(0xE000 + kept.push(m) - 1));
  t = t.replace(FIGURE, () => { count++; return MARK; }).replace(JOIN, MARK);
  t = t.replace(/[\uE000-\uF8FF]/g, ch => kept[ch.charCodeAt(0) - 0xE000]);
  return {text: t.replace(/\u0001/g, mark), count};
}
// Digits left in a stripped text that are not one of the kept numbers (the eval checks this is always none).
export const leftoverDigits = text => (String(text).replace(KEEP, "").match(/\d+/g) || []);
// Number words left in a stripped text, "one" aside ("no one", "one person"). A wider net than the stripping rules,
// so the eval can flag a phrasing they miss ("two people" is fine; a human label decides).
const NUMBER_WORD = new RegExp(`\\b(?!one\\b)${WN}\\b|\\b(?:twice|thrice|dozen)\\b`, "gi");
export const leftoverNumberWords = text => (String(text).match(NUMBER_WORD) || []).map(w => w.toLowerCase());

// ---- 2. the answer
const SEE_HTML = `<span class="see-source" title="The AI does not write amounts: read the source passage below">${esc(SEE_SOURCE)}</span>`;
// The model's answer as the reader sees it. cite(n) -> the source's link, or null for a source that was not sent.
// finish: the API's finish_reason ("length" = cut off at max_tokens). -> {html, stripped}
export function renderAnswer(text, {cite, finish} = {}){
  const t = tidyAnswer(String(text || "")).replace(/<think>[\s\S]*?(<\/think>|$)/g, "");
  if (!t.trim()) return {html: `<p>${esc(EMPTY)}</p>`, stripped: 0};
  const s = stripFigures(t, MARK);
  let html = renderMarkdown(s.text, cite).replace(/\u0001/g, SEE_HTML);
  if (finish === "length") html += `<p class="caution">${esc(CUT_OFF)}</p>`;
  return {html, stripped: s.count};
}

// ---- 3. the sources: whole passages, word for word
// hits: the sources sent to the model, in order ([n] = hits[n-1]); a passage with a figure, or a kit note, is open.
export function renderSources(hits, title, where, link){
  if (!hits.length) return "";
  return `<p class="small caveat">${esc(CAVEAT)} ${esc(POINTER)}</p>` + hits.map((c, i) => {
    const open = isNote(c) || /\d/.test(c.t) ? " open" : "";
    const tag = c.review ? ` <span class="tag">${esc(REVIEW_TAG)}</span>` : "";
    return `<details class="quote" id="src-${i + 1}"${open}><summary><a href="${esc(link(c))}" target="_blank" rel="noopener">[${i + 1}]</a> ` +
      `${esc(title(c))}, ${esc(where(c))}${tag}</summary><pre>${esc(c.t)}</pre></details>`;
  }).join("");
}
