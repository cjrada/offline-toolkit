// Ask the Manuals: the source passages first, the AI's answer only as a labelled summary under them.
// No dependencies besides md.js / retrieve.js; tests and the eval (tools/llm_eval.mjs) run it under node.
//
// Retrieval finds the right passages; a 4B model's wording of them is not reliable enough for first aid, gas leaks
// or doses (refusals without a referral, garbled output, loose paraphrase). So the page is built from the source out:
//   1. renderSources(): every source sent to the model, the WHOLE passage word for word (table rows with their
//      heading, notes and warnings), escaped, each headed with its citation number, document and page / section,
//      linked to the source, and all open. They come first, as soon as retrieval finishes, and they are the answer.
//      No excerpt picking: a cut-down excerpt is how a "Not for children under 6" line gets lost.
//   2. renderAnswer(): the model's text, under a fixed label saying it is an AI summary of the passages above and may
//      be wrong. stripFigures() turns every number it writes, with its unit ("5 drops", "one full minute", "10%",
//      "1/2 gallon", "30:2", "112"), into [see source]; kept are only 000, 13 11 26 (Poisons), 1800 022 222
//      (Healthdirect), the [n] citations and list numbering. An empty, cut-off or failed answer says so in that
//      same box: nothing the model does (or fails to do) touches the passages above it.
//   3. renderResult(): the page's whole result, passages then summary, so the page and the eval show the same thing.
//   4. The answer mode (www/settings.json, "answer_mode"): "source-first" (the default, above) or "ai-led", Chris's
//      opt-in for the layout before PR 23: the AI's answer box on top and the same passages, whole, open and cited,
//      under it. Only the order and the wording that says "above" / "below" change; the figure stripping, the
//      labels saying the AI can be wrong and the passages themselves are the same. A missing, unreadable or invalid
//      setting is "source-first". The eval and the release gate test the default.
// So every figure the reader sees on this page is the source's own, and the count of figures the model tried to
// write is a prompt-quality number (the eval reports it), not a failure. Chat is not changed.
import {renderMarkdown, esc} from "../md.js";
import {tidyAnswer} from "./retrieve.js";

export const SEE_SOURCE = "[see source]";
export const NOT_COVERED = "Nothing in the manuals matched. Try other words, or search the Library (Kiwix).";
export const SOURCES_HEADING = "From the manuals, word for word";
const CHECK = "Every amount here is the source's own, with the conditions and warnings printed with it. Check that it fits your " +
  "situation (product strength, amount of water, the person's age and weight) and open the source to read it in full.";
const NO_AMOUNTS = "The AI writes no amounts here: " + SEE_SOURCE + " marks where the passages give one.";
// The wording of each answer mode (see 4. above). "note" is the page's intro (www/docs/index.html holds the default's).
export const DEFAULT_MODE = "source-first";
export const TEXT = {
  "source-first": {
    note: "The answer comes from the kit notes and survival PDFs on this drive. The passages the search finds are shown first, word for word, " +
      "each with its document and page and a numbered link [1] that opens it. Under them the AI writes a short summary, labelled as an AI " +
      "summary: it can be wrong, so rely on the passages. The AI never writes amounts here: every amount is the source's own.",
    caveat: "These are the passages the search found, copied word for word, each with its document and page. Read them: " +
      "they are the answer, and the AI summary under them can be wrong. " + CHECK,
    label: "AI summary of the passages above. It can be wrong or leave things out: rely on the passages. " + NO_AMOUNTS,
    empty: "The AI returned no summary. The source passages above are the answer: read them.",
    cutOff: "The summary was cut off. Read the source passages above.",
    noAI: "Could not reach the local AI, so there is no summary (is it still starting?). The source passages above are the answer: read them.",
    seeTitle: "The AI does not write amounts: read the source passage above",
    thinking: "Thinking… the AI is writing a summary of the passages above (the first one on a slow laptop can take a minute)",
  },
  "ai-led": {
    note: "The answer comes from the kit notes and survival PDFs on this drive. The AI's answer is shown first, labelled as an AI answer: " +
      "it can be wrong, so check it against the passages under it. Those are the passages the search found, word for word, each with its " +
      "document and page and a numbered link [1] that opens it. The AI never writes amounts here: every amount is the source's own.",
    caveat: "These are the passages the search found, copied word for word, each with its document and page. Read them: " +
      "the AI answer above them can be wrong. " + CHECK,
    label: "AI answer from the passages below. It can be wrong or leave things out: check it against the passages. " + NO_AMOUNTS,
    empty: "The AI returned no answer. Read the source passages below.",
    cutOff: "The answer was cut off. Read the source passages below.",
    noAI: "Could not reach the local AI, so there is no answer (is it still starting?). Read the source passages below.",
    seeTitle: "The AI does not write amounts: read the source passage below",
    thinking: "Thinking… the AI is writing an answer from the passages below (the first one on a slow laptop can take a minute)",
  },
};
export const ANSWER_MODES = Object.keys(TEXT);
const wording = mode => TEXT[mode] || TEXT[DEFAULT_MODE];
export const {caveat: CAVEAT, label: SUMMARY_LABEL, empty: EMPTY, cutOff: CUT_OFF, noAI: NO_AI} = TEXT[DEFAULT_MODE];
// The answer mode from the parsed settings file: its "answer_mode" if that is one of ANSWER_MODES, else the default.
export const answerMode = settings => {
  const m = settings && typeof settings === "object" ? settings.answer_mode : undefined;
  return ANSWER_MODES.includes(m) ? m : DEFAULT_MODE;
};
// Read www/settings.json (relative to the Manuals page). Missing, unreadable or not JSON: the default.
export const SETTINGS_URL = "../settings.json";
export async function loadAnswerMode(fetchFn = fetch, url = SETTINGS_URL){
  try { const r = await fetchFn(url, {cache: "no-store"}); return r.ok ? answerMode(await r.json()) : DEFAULT_MODE; }
  catch { return DEFAULT_MODE; }
}
export const POINTER = "For medicine doses, follow the instructions on the packet or label, or ask a pharmacist or Healthdirect " +
  "(1800 022 222). In an emergency, or if too much may have been taken, call 000 (Poisons Information Centre 13 11 26).";
export const REVIEW_TAG = "kit note, awaiting review";
// Where a passage is in its source, and the link that opens it (a user-added PDF: its blob URL; a kit note: its file).
export const where = c => typeof c.p === "number" ? `page ${c.p}` : `section "${c.p}"`;
export const srcLink = c => c.blob ? `${c.blob}#page=${c.p}` : c.u ? c.u : `pdf/${encodeURIComponent(c.f)}#page=${c.p}`;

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

// ---- 2. the sources: whole passages, word for word, all open, first on the page (in "ai-led" mode, under the answer)
// hits: the sources sent to the model, in order ([n] = hits[n-1]).
export function renderSources(hits, title, where, link, mode = DEFAULT_MODE){
  if (!hits.length) return "";
  return `<h3>${esc(SOURCES_HEADING)}</h3><p class="small caveat">${esc(wording(mode).caveat)} ${esc(POINTER)}</p>` + hits.map((c, i) => {
    const tag = c.review ? ` <span class="tag">${esc(REVIEW_TAG)}</span>` : "";
    return `<details class="quote" id="src-${i + 1}" open><summary><a href="${esc(link(c))}" target="_blank" rel="noopener">` +
      `[${i + 1}] ${esc(title(c))}, ${esc(where(c))}</a>${tag}</summary><pre>${esc(c.t)}</pre></details>`;
  }).join("");
}

// ---- 3. the AI summary, labelled, under the passages (in "ai-led" mode, the labelled AI answer above them)
// The model's text as the reader sees it. cite(n) -> the source's link, or null for a source that was not sent.
// finish: the API's finish_reason ("length" = cut off at max_tokens). error: the request failed. -> {html, stripped}
export function renderAnswer(text, {cite, finish, error, mode = DEFAULT_MODE} = {}){
  const T = wording(mode), label = `<p class="ai-label">${esc(T.label)}</p>`;
  if (error) return {html: label + `<p class="caution">${esc(T.noAI)} (${esc(error)})</p>`, stripped: 0};
  const t = tidyAnswer(String(text || "")).replace(/<think>[\s\S]*?(<\/think>|$)/g, "");
  if (!t.trim()) return {html: label + `<p class="caution">${esc(T.empty)}</p>`, stripped: 0};
  const s = stripFigures(t, MARK), see = `<span class="see-source" title="${esc(T.seeTitle)}">${esc(SEE_SOURCE)}</span>`;
  let html = label + renderMarkdown(s.text, cite).replace(/\u0001/g, see);
  if (finish === "length") html += `<p class="caution">${esc(T.cutOff)}</p>`;
  return {html, stripped: s.count};
}

// ---- 4. the result: the passages first, then the summary box (empty until the AI answers; it stays empty in
// "search only" mode). "ai-led" mode: the same two parts, the answer box first. Nothing matched: the fixed message,
// and the AI is not asked.
export const ANSWER_ID = "answer";
export function renderResult(hits, title, where, link, answerHtml = "", mode = DEFAULT_MODE){
  if (!hits.length) return `<p>${esc(NOT_COVERED)}</p>`;
  const sources = renderSources(hits, title, where, link, mode);
  const box = `<div id="${ANSWER_ID}" class="answer md" aria-live="polite">${answerHtml}</div>`;
  return mode === "ai-led" ? box + sources : sources + box;
}
