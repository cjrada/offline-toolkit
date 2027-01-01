// Ask the Manuals retrieval: BM25 keyword search over the pre-chunked passages (index.js) plus PDFs added
// in this browser. No dependencies; tests/test_kit_js.mjs runs it under node.
//
// Passages are ~900 characters with a 150-character overlap, so a table or list is often split across two
// chunks of the same page ("(b) Chlorine bleach. The strength of the solution, number of" | the drops table).
// So each hit is sent with the NEXT chunk of its page (and the previous one when the match sits at the very
// start of the hit), merged without the overlap; consecutive hits on one page become one source.
// The query is stemmed (purify / purified / purifying / purification -> "purif") and lightly expanded:
// a "make water safe / drinkable / clean" question also looks for the disinfection words (bleach, boil,
// chlorine, iodine...) at half weight, so the passages with real quantities are found.
//
// Meaning search: when the kit's index has vectors (the fixed embedding model, embed.js) and the question has been
// embedded (opts.qvec), the keyword ranking and the nearest passages by cosine similarity are fused by reciprocal
// rank (RRF_K), so a passage that says it in other words is found too. Without vectors, keyword search alone.

const STOP = new Set(("a an and are as at be but by can do does for from how i if in into is it its me my of on or our " +
  "so than that the their then there these this to was we what when where which who why will with you your should " +
  "would could about").split(" "));

export function stem(w){
  if (w.length <= 4) return w;
  w = w.replace(/ication(s)?$/, "")              // purification -> purif
       .replace(/(ifying|ified|ifies|ify)$/, "if")  // purify / purified / purifying -> purif
       .replace(/ect(ions?|ants?)$/, "ect");        // disinfection / disinfectant -> disinfect
  const m = w.match(/(ings?|edly|ed|ies|es)$/);
  if (m && w.length - m[0].length >= 4) return w.slice(0, -m[0].length);
  return /[^s]s$/.test(w) && w.length > 4 ? w.slice(0, -1) : w;
}
export const tok = s => (s.toLowerCase().match(/[a-z0-9]+/g) || []).filter(w => w.length > 1 && !STOP.has(w)).map(stem);

// Query expansion (stemmed terms, added at EXPAND_WEIGHT). Kept small and specific on purpose.
export const EXPAND_WEIGHT = 0.5;
const WATER_SAFETY = ["purif", "disinfect", "bleach", "chlorine", "iodine", "boil", "treat", "tablet"].map(stem);
const EXPAND = {
  purif: ["disinfect", "treat", "bleach", "boil"], disinfect: ["purif", "bleach", "chlorine"],
  potable: ["drink", "purif"], drinkable: ["drink", "purif"], sterilise: ["purif", "boil"], sterilize: ["purif", "boil"],
};
export function queryTerms(q){
  const base = [...new Set(tok(q))], w = new Map(base.map(t => [t, 1]));
  const add = t => { t = stem(t); if (!w.has(t)) w.set(t, EXPAND_WEIGHT); };
  for (const t of base) for (const x of EXPAND[t] || []) add(x);
  if (safeWaterTerms(base)) WATER_SAFETY.forEach(add);
  return w;
}
const safeWaterTerms = base => base.includes("water") && base.some(t => ["safe", "drink", "clean", "purif", "treat", "disinfect", "potable", "contamin", "steril"].some(p => t.startsWith(p)));
// "Make water safe / drinkable / clean" and the like: a question whose answer is a dose (the quote boxes show it word for word).
export const wantsSafeWater = q => safeWaterTerms([...new Set(tok(q))]);

// ---- figures: a number with a unit. Used only to rank passages for amount questions (a dosing table above the
// prose around it). The model's Manuals answer never shows a figure: quote.js strips every one and the reader
// sees amounts only in the source passages, word for word.
const NUMW = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|ninety|hundred|half|quarter";
const N1 = `(?:\\d+\\s+\\d+\\s*\\/\\s*\\d+|\\d+\\s*[½¼¾⅓⅔⅛]|\\d+(?:[.,]\\d+)?(?:\\s*\\/\\s*\\d+)?|[½¼¾⅓⅔⅛]|\\b(?:${NUMW})\\b)`;
const NUM = `(?<![\\w.])(?<!\\d\\s?\\/\\s?)${N1}(?:\\s*(?:-|–|to)\\s*${N1})?`;
const TIME_UNIT = "minutes?|mins?|hours?|hrs?|seconds?|secs?|°\\s*[cf]|degrees(?:\\s+(?:celsius|fahrenheit|c|f))?";
const UNIT = "(?:drops?|gtts?|gts|tsp|teaspoon(?:ful)?s?|tbsp|tablespoon(?:ful)?s?|ml|mls|millilit(?:re|er)s?|mg|milligrams?|" +
  "lit(?:re|er)s?|l|quarts?|qts?|gallons?|gal|pints?|cups?|fl\\.?\\s*oz|ounces?|oz|tablets?|tabs?|ppm|per\\s?cent|percent|%|" + TIME_UNIT + ")(?![a-z])";
export const FIGURE_SRC = `(?<n>${NUM})\\s*(?:-\\s*)?(?:(?:full|whole|level|heaped|heaping)\\s+)?(?:a\\s+)?(?<u>${UNIT})`;
export const figures = s => [...String(s).matchAll(new RegExp(FIGURE_SRC, "gi"))].map(m => m[0]);
// How many dose figures (not times or temperatures) a passage holds, for ranking amount questions.
const TIME_RE = new RegExp(`^(?:${TIME_UNIT})$`, "i");
export const doseFigures = t => [...String(t).matchAll(new RegExp(FIGURE_SRC, "gi"))].filter(m => !TIME_RE.test(m.groups.u.trim())).length;

const AMOUNT_Q = new RegExp("\\bhow\\s+(?:much|many|long|often|strong)\\b|\\b(?:dose|doses|dosage|dosing|amounts?|quantit(?:y|ies)|ratio|proportions?|" +
  "dilut\\w*|strength|concentration|drops?|teaspoons?|tablespoons?|tsp|tbsp|ml|millilit\\w*|litres?|liters?|quarts?|gallons?|tablets?|" +
  "ppm|percent|per\\s?cent|minutes?|hours?|temperature|degrees)\\b|%|°", "i");
// A question about amounts: an amount word, or "make water safe to drink" (whose answer is a dose).
export const quantityQuestion = q => AMOUNT_Q.test(q) || wantsSafeWater(q);

export function createIndex(chunks, {vectors = null, dim = 0} = {}){
  const df = new Map(); let total = 0;
  // A section's heading (a note's page name, a PDF chunk's section) counts twice: "Snake bite ..." beats a short
  // section that mentions snake bite.
  chunks.forEach((c, i) => { c.i = i; c.tf = new Map(); const ts = tok([typeof c.p === "string" ? c.p : "", c.s || "", c.t].join("\n")); c.len = ts.length; total += ts.length;
    for (const t of ts) c.tf.set(t, (c.tf.get(t) || 0) + 1);
    for (const t of c.tf.keys()) df.set(t, (df.get(t) || 0) + 1); });
  return {chunks, df, avgdl: total / Math.max(1, chunks.length), vectors, dim};
}

// The passages nearest to the question vector: [[cosine, chunk]], best first (vectors are normalized, so a dot product).
export const DENSE_K = 50, RRF_K = 60;
export function denseRank(ix, qvec, k = DENSE_K){
  if (!ix.vectors || !qvec) return [];
  const n = Math.min(ix.chunks.length, ix.vectors.length / ix.dim), out = [];
  for (let i = 0; i < n; i++){ let s = 0; const o = i * ix.dim; for (let j = 0; j < ix.dim; j++) s += ix.vectors[o + j] * qvec[j];
    out.push([s, ix.chunks[i]]); }
  return out.sort((a, b) => b[0] - a[0]).slice(0, k);
}

// For a question about amounts, a passage scores up to DOSE_BOOST_MAX x more for the dose figures it holds
// (DOSE_BOOST each, at most DOSE_BOOST_CAP of them): the table with the drops ranks above the prose around it.
export const DOSE_BOOST = 0.15, DOSE_BOOST_CAP = 8;
export function scoreAll(ix, q, {figures: useFigures = true, qvec = null} = {}){
  const kw = keywordScores(ix, q, useFigures), dense = denseRank(ix, qvec);
  if (!dense.length) return kw;
  const fused = new Map(), add = (list) => list.forEach(([, c], r) => fused.set(c, (fused.get(c) || 0) + 1 / (RRF_K + r + 1)));
  add(kw); add(dense);
  return [...fused].map(([c, s]) => [s, c]).sort((a, b) => b[0] - a[0]);
}
function keywordScores(ix, q, useFigures){
  const qt = queryTerms(q), N = ix.chunks.length, k1 = 1.4, b = 0.75, scored = [], dose = useFigures && quantityQuestion(q);
  for (const c of ix.chunks){ let s = 0;
    for (const [t, wt] of qt){ const f = c.tf.get(t); if (!f) continue;
      const n = ix.df.get(t); const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      s += wt * idf * f * (k1 + 1) / (f + k1 * (1 - b + b * c.len / ix.avgdl)); }
    if (s > 0 && dose){ if (c.ndose === undefined) c.ndose = doseFigures(c.t); s *= 1 + DOSE_BOOST * Math.min(c.ndose, DOSE_BOOST_CAP); }
    if (s > 0) scored.push([s * (c.boost || 1), c]); }
  return scored.sort((a, b) => b[0] - a[0]);
}

const samePage = (a, b) => a && b && a.f === b.f && a.p === b.p && a.blob === b.blob;
// Join two consecutive chunks of one page, dropping the overlap (the start of b repeats the end of a).
export function joinText(a, b){
  for (let n = Math.min(a.length, b.length, 400); n >= 20; n--) if (a.endsWith(b.slice(0, n))) return a + b.slice(n);
  const k = a.indexOf(b.slice(0, 40));
  return k >= 0 && k > a.length - 400 ? a.slice(0, k) + b : a + " " + b;
}
function startsWithMatch(c, qt){ // a query word in the first 150 characters: the answer may begin on the chunk before
  const head = new Set(tok(c.t.slice(0, 150)));
  return [...qt.keys()].some(t => qt.get(t) === 1 && head.has(t));
}

// How many characters of sources fit the model's context (tokens). The prompt must leave room for the answer
// (max_tokens 700), the system prompt, the six source headers and the closing line (~1,100 tokens at this
// rate) and the question itself. Manual text with tables and numbers tokenizes worse than prose, so this
// counts 2 characters per token (English prose is ~4): 4096 -> ~4,550 characters for a short question,
// 8192 and up -> 9,000 (six sources with their neighbour chunks).
export const ANSWER_TOKENS = 700, OVERHEAD_TOKENS = 1100, CHARS_PER_TOKEN = 2;
export const sourceBudget = (ctx, question = "") => Math.max(2000, Math.min(9000,
  Math.floor(((ctx || 4096) - ANSWER_TOKENS - OVERHEAD_TOKENS) * CHARS_PER_TOKEN) - question.length));

// The top k sources for q: [{f, p, u, blob, t, first, last}], each one or more consecutive chunks of one page,
// at most maxPerPage sources per page and about maxChars of text in all.
export function search(ix, q, {k = 6, maxPerPage = 2, maxChars = 9000, qvec = null} = {}){
  const scored = scoreAll(ix, q, {qvec}), qt = queryTerms(q), picked = [], used = new Set(), perPage = {};
  let chars = 0;
  for (const [, c] of scored){
    if (picked.length >= k) break;
    if (used.has(c.i)) continue;
    const key = c.f + "\u0000" + c.p;
    // A hit next to a source already picked extends that source instead of taking a new slot.
    const nb = picked.find(s => samePage(s, c) && (s.first === c.i + 1 || s.last === c.i - 1));
    if (nb){ if (chars + c.t.length > maxChars) continue;
      if (nb.last === c.i - 1){ nb.t = joinText(nb.t, c.t); nb.last = c.i; } else { nb.t = joinText(c.t, nb.t); nb.first = c.i; }
      used.add(c.i); chars += c.t.length; continue; }
    if (picked.length && chars + c.t.length > maxChars) continue;   // the budget (always at least one source)
    if ((perPage[key] = (perPage[key] || 0) + 1) > maxPerPage) continue;
    const s = {f: c.f, p: c.p, s: c.s, u: c.u, blob: c.blob, review: c.review, t: c.t, first: c.i, last: c.i};
    used.add(c.i); chars += c.t.length; picked.push(s);
  }
  // Context: the next chunk of the page for every source, then the previous one where the match is at the start.
  for (const s of picked){
    const next = ix.chunks[s.last + 1];
    if (samePage(next, s) && !used.has(next.i) && chars + next.t.length <= maxChars){
      s.t = joinText(s.t, next.t); s.last = next.i; used.add(next.i); chars += next.t.length; }
  }
  for (const s of picked){
    const first = ix.chunks[s.first], prev = ix.chunks[s.first - 1];
    if (samePage(prev, s) && !used.has(prev.i) && startsWithMatch(first, qt) && chars + prev.t.length <= maxChars){
      s.t = joinText(prev.t, s.t); s.first = prev.i; used.add(prev.i); chars += prev.t.length; }
  }
  // Kit notes (reviewed, Australian) come first, so a retrieved note is source [1] and is read first.
  return picked.sort((a, b) => isNote(b) - isNote(a));
}
export const isNote = c => typeof c.u === "string" && c.u.startsWith("notes/");

// The Manuals prompt. The page shows the source passages word for word first and the model's answer under them,
// labelled as an AI summary (quote.js). The model never writes amounts here: quote.js strips every figure from its
// answer (as "[see source]"), so the model frames the answer and points to the sources instead.
// A citation is asked for each fact taken from a source, not for every answer: a model told that every answer
// must carry a citation writes "[None]" after "the sources do not cover this". A not-covered answer says so,
// with no citation, and says who can help.
const RULES = {
  role: "You are an offline survival and emergency reference assistant.",
  only: "Answer ONLY the question asked, using ONLY the numbered sources provided. Do not add facts, tips, warnings or topics that the question did not ask about, even if a source mentions them.",
  cite: "Cite each fact from a source with its number in square brackets, like [1] or [2][3].",
  notCovered: "If the sources do not answer the question, say so plainly, with no citation, instead of answering from memory, and say who can help: " +
    "000 in an emergency, otherwise a qualified professional.",
  noFigures: "Never write a number or amount yourself: no doses, amounts, ratios, percentages, temperatures, times, counts or phone numbers other than 000, in digits or in words. " +
    "The source passages are shown to the reader word for word above your answer. Where an amount matters, say which source [n] gives it and, in words, what it depends on (product strength, amount of water, clear, cloudy or cold water, waiting time, age), and tell the reader to use the exact wording shown.",
  med: "For medicines, never give a dose: say which source [n] has dosing information, if any, and always to follow the packet or label, a pharmacist, Healthdirect or a doctor.",
  style: "Be practical and concise: short steps in plain words, in full sentences even for an amount. Put citations inside sentences, never on their own.",
  au: "The user is in Australia. Kit notes are listed first; if a kit note and an older US manual disagree on the question asked, follow the kit note and mention the difference. The Australian emergency number is 000.",
  food: "Never state that a wild plant or mushroom is safe to eat.",
};
export const SYSTEM_PROMPT = Object.values(RULES).join(" ");

// A final line made only of citations ("[2]", "[1][2]") adds nothing: drop it. An answer that is nothing but
// citations is therefore empty, and the page says so (quote.js EMPTY) instead of showing "[1][4]".
export const tidyAnswer = txt => txt.replace(/(?:^|\s*\n)[ \t]*(\[\d{1,3}\][ \t,]*)+\s*$/, "\n");

export function buildMessages(q, hits, title, where){
  const ctx = hits.map((c, i) => `[${i + 1}] ${title(c)}, ${where(c)}:\n${c.t}`).join("\n\n");
  return [{role: "system", content: SYSTEM_PROMPT},
          {role: "user", content: `Sources:\n${ctx}\n\nQuestion: ${q}\n\nAnswer only this question, from these sources. ` +
            "Do not write any numbers or amounts: the sources are shown to the reader word for word."}];
}
