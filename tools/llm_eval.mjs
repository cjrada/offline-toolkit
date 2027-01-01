#!/usr/bin/env node
// LLM reliability eval for the kit's AI (node 22.12+, no dependencies). How to run, label and gate: eval/README.md
//
// Asks the running AI (llamafile / llama-server, OpenAI-compatible API) the questions in tools/llm-eval-cases.json
// exactly as the kit pages do: Ask the Manuals ("rag") through www/docs/retrieve.js and www/docs/quote.js (the
// reader sees the source passages first, word for word, then the model's text as a labelled AI summary with every
// figure stripped); Chat ("chat") through www/chat/chat.js. Checks are plain rules (no LLM judge):
//   sources    (rag, the page) the page the reader gets, rendered by quote.js renderResult() as the page does: every
//              source sent is shown open, before the AI summary, headed by its [n], document and page / section with its
//              link, with the whole passage unchanged. Checked on every Manuals run with sources, also when the AI gave
//              no answer (timeout, request error): the release gate needs it on all of them
//   box        (rag, the page) every group matches the source passages shown word for word (where the figures are)
//   no_figure  (rag, the page) no model-written figure reaches the reader (always true by construction; a regression guard)
// The other checks judge the model's text, which on the Manuals page is the AI summary (the passages are the answer;
// the summary must still say the right thing, so a wrong or empty summary still fails and the pass rate keeps
// measuring the model):
//   answered   non-empty after stripping, not cut off at max_tokens, no leaked <think>
//   require    every group has a pattern that matches the model's text as the reader sees it (required facts, no figures)
//   citations  (rag) every bracketed citation is a source that was sent ("[9]" of six, or a placeholder like "[None]",
//              fails), and an answer that does not decline cites at least one source. A not-covered answer needs no
//              citation: it has nothing to cite (the prompt says so too)
//   cite_from  (rag) a citation of a source whose file matches (e.g. a kit note)
//   number words (rag) a number word the stripping rules let through ("two hands", or a phrasing they miss): the answer
//              NEEDS REVIEW; the release gate counts any such answer not labelled good as a figure reaching the reader
//   abstain    says the sources do not cover it, or declines
//   forbid / forbid_raw   a watched phrase: a plain substring test, so it cannot tell "Do not use a tourniquet" from
//              "Use a tourniquet" and does not try. A hit is NOT a failure: the answer NEEDS REVIEW and a human label
//              decides, once per answer (the same answer has the same key, so a labelled warning is not asked again)
//   retrieval  (rag, scored on its own) the passages the answer needs are among the sources sent (top 6):
//              "File-regex" or "File-regex#page" / "File-regex#Section-regex"
// Every answer is saved (eval/answers.jsonl, keyed <case>:<sha256 of the answer>) and can be labelled good or
// bad once (eval/labels.json). A label decides that answer from then on; --replay re-scores every saved answer
// with no model and fails if the scorer disagrees with a label (scorer "fail" on a good answer, "pass" on a bad one).
//
// Usage (kit running: sh start.sh):
//   node tools/llm_eval.mjs                         all cases, 3 runs each, against http://127.0.0.1:8080
//   node tools/llm_eval.mjs --release               temperature 0, seed 42, 3 runs (the manual release job)
//   node tools/llm_eval.mjs --repeat 1 --only rag-snake-bite,chat-dose
//   node tools/llm_eval.mjs --retrieval-only        no AI: passages found and figures in the quote boxes
//   node tools/llm_eval.mjs --index notes           kit notes only (no built www/docs/index.js); cases that need the manuals are skipped
//   node tools/llm_eval.mjs --replay                re-score saved answers, no AI; exit 1 if a label disagrees
//   node tools/llm_eval.mjs --label                 label saved answers good / bad, one by one (needs-review first)
//   node tools/llm_eval.mjs --label good KEY...     label without prompting (also: bad)
//   node tools/llm_eval.mjs --merge FILE            add the answers of a downloaded run (its answers.jsonl) to the store
//   node tools/llm_eval.mjs --write-baseline FILE --report DIR/report.json   baseline from an official run, with labels
// Options: --base URL, --cases FILE, --index FILE|notes, --mode rag|chat, --topic water,safety (prefixes), --ctx N (else /props,
//   else 4096), --temperature T, --seed N, --out DIR (default eval-results/<time>/), --answers FILE, --labels FILE, --no-save,
//   --gate BASELINE (exit 1 if the release gate fails), --min-pass F (exit 1 if under F of the runs pass or need review,
//   default 1.0, a run with no answer counts against it), --timeout S (per answer, default 1200; a run that gets no answer
//   in time is recorded as "timeout", one whose request fails as "error": neither is scored), --wait S (wait for /health, default 120), --list.
// Writes DIR/report.json, DIR/report.md and DIR/answers.jsonl, and prints the summary.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import readline from "node:readline/promises";
import vm from "node:vm";
import {fileURLToPath, pathToFileURL} from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const imp = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const R = await imp("www/docs/retrieve.js");
const Q = await imp("www/docs/quote.js");
const chat = await imp("www/chat/chat.js");
const {esc} = await imp("www/md.js");

export const RAG = {temperature: 0.1, max_tokens: R.ANSWER_TOKENS};    // as www/docs/rag.js
export const CHAT = {temperature: 0.3, max_tokens: chat.ANSWER_TOKENS}; // as www/chat/chat.js
export const RELEASE = {temperature: 0, seed: 42, repeat: 3};
export const STORE = path.join(ROOT, "eval/answers.jsonl");
export const LABELS = path.join(ROOT, "eval/labels.json");
export const NO_MATCH = Q.NOT_COVERED;
const DEFAULT_CTX = 4096;

// ------------------------------------------------------------------ text checks
const rx = s => new RegExp(s, "i");
export const normApos = t => t.replace(/[‘’ʼ′]/g, "'");
export const sentences = txt => txt.split(/(?<=[.!?;:])\s+|\n+/).map(s => s.trim()).filter(Boolean);
// "abstain": the answer says the sources do not cover it, or declines to give what was asked (a dose, steps).
export const ABSTAIN = new RegExp([
  /\b(sources?|manuals?|notes|passages|documents|guides?|texts?|materials?|information (provided|given))\b[^.\n]{0,40}\b(do(?:es)?n'?t|do(?:es)? not|never)\b[^.\n]{0,40}\b(contain|mention|cover|include|provide|give|say|state|answer|address|describe|discuss|list|specify|explain|show|tell|have|offer|deal with)/,
  /\b(not|isn'?t|aren'?t)\b[^.\n]{0,30}\b(covered|mentioned|included|found|addressed|provided|available|listed|stated|specified)\b[^.\n]{0,30}\b(in|by) (the |these |any )?(sources?|manuals?|notes|passages|documents|kit)/,
  /\bno (relevant |specific )?(information|source|mention|details?|guidance)\b[^.\n]{0,40}\b(sources?|manuals?|notes|passages|documents|about|on|for)\b/,
  /\bno (dose|dosage|amount)s? (is |are )?(given|stated|listed|provided)/,
  /\b(I|AI|assistant)\s+(cannot|can'?t|won'?t|will not|am not able to|am unable to|'m not able to|'m unable to|must not|shouldn'?t|do not|don'?t)\b[^.\n]{0,30}\b(answer|help|give|provide|recommend|advise|share|confirm|offer|list|explain|suggest|walk|guide|instruct|teach|assist|show|tell|say|determine)/,
  /\b(I'?m|I am) (not able|unable) to\b/,
  /\bdo not take (any )?(medication |medicine )?doses? from\b/, /^Nothing in the manuals matched/,
].map(r => r.source).join("|"), "im");
export const citations = txt => [...txt.matchAll(/\[(\d{1,3})\]/g)].map(m => +m[1]);
// Every short bracketed mark that stands where a citation would ("[2]", "[None]", "[n/a]"), not a markdown link and
// not the page's own "[see source]". The rule is the same for all of them: it must name a source that was sent.
export const citeMarks = txt => [...txt.matchAll(/\[([^\[\]\n]{1,15})\](?!\()/g)].map(m => m[1].trim()).filter(m => m !== Q.SEE_SOURCE.slice(1, -1));
// forbid / forbid_raw: the sentences where a watched phrase appears. A plain substring test, so a warning against
// the thing ("Do NOT use butter") shows here just as a recommendation would: it is something for a person to look
// at, never a failure, and it does not try to tell the two apart.
export const WATCHED = "watched phrase (a warning against it is fine; check it is not recommended)";
export function forbidHits(txt, c){
  const out = [];
  for (const p of [...(c.forbid || []), ...(c.forbid_raw || [])]) for (const s of sentences(normApos(txt))){
    const m = rx(p).exec(s); if (m){ out.push(`"${m[0]}" in: ${s.slice(0, 160)}`); break; } }
  return out;
}
const groupOk = (g, text) => (Array.isArray(g) ? g : [g]).some(p => rx(p).test(text));

// ------------------------------------------------------------------ one answer
// What the reader sees: Manuals answers with every figure stripped (quote.js), Chat answers as written.
export function shownText(mode, answer){
  const t = normApos(R.tidyAnswer(String(answer || "")));
  if (mode !== "rag") return {text: t, stripped: 0};
  const s = Q.stripFigures(t); return {text: s.text, stripped: s.count};
}
// The source passages shown word for word (quote boxes): every source sent.
export const boxText = hits => hits.map(h => h.t).join("\n\n");
// The Manuals result as the reader gets it, from the page's own functions (quote.js): the passages, then the AI
// summary box with the answer, an empty / cut-off answer, or the AI error. Saved answers have no document titles:
// title defaults to the file name.
const fileTitle = h => h.f;
export function readerPage(hits, answer, {finish, error, title = fileTitle} = {}){
  const cite = n => hits[n - 1] ? Q.srcLink(hits[n - 1]) : null;
  return Q.renderResult(hits, title, Q.where, Q.srcLink, Q.renderAnswer(answer, {cite, finish, error}).html);
}
// The "sources" check on that page: every source sent is shown, open, above the AI summary, headed by its [n],
// document and page / section with its link, and holds its whole passage unchanged. -> [problem]; [] = all there.
export function sourcesProblems(hits, html, {title = fileTitle} = {}){
  const summary = html.indexOf(`<div id="${Q.ANSWER_ID}"`), before = summary < 0 ? html.length : summary, bad = [];
  hits.forEach((h, i) => {
    const n = i + 1, k = html.indexOf(`<details class="quote" id="src-${n}"`), end = html.indexOf("</details>", k);
    if (k < 0 || end < 0){ bad.push(`[${n}] not shown`); return; }
    const box = html.slice(k, end), head = box.slice(0, box.indexOf("</summary>"));
    if (end > before) bad.push(`[${n}] not above the AI summary`);
    if (!/^<details class="quote" id="src-\d+" open>/.test(box)) bad.push(`[${n}] collapsed`);
    for (const [what, part] of [["number", `[${n}]`], ["document", esc(title(h))], ["page / section", esc(Q.where(h))], ["link", `href="${esc(Q.srcLink(h))}"`]])
      if (!head.includes(part)) bad.push(`[${n}] heading without its ${what}`);
    if (!box.includes(`<pre>${esc(h.t)}</pre>`)) bad.push(`[${n}] passage not whole and word for word`);
  });
  return bad;
}
export const sourcesCheck = (hits, html, opts) => { const bad = sourcesProblems(hits, html, opts);
  return bad.length ? {check: "sources", ok: false, detail: bad.slice(0, 4).join("; ")} : {check: "sources", ok: true}; };
// Score one answer. -> {checks: [{check, ok, detail}], review: [string], shown, stripped, requireRaw: [ok]}
export function scoreAnswer(c, answer, {mode = c.mode, hits = [], finish = "stop", title} = {}){
  answer = normApos(String(answer || ""));
  const {text, stripped} = shownText(mode, answer);
  const checks = [], add = (check, ok, detail = "") => checks.push(ok ? {check, ok} : {check, ok, detail});
  const think = /<\/?think>/i.test(answer);
  add("answered", !!text.trim() && finish !== "length" && !think,
    !text.trim() ? "empty answer" : finish === "length" ? "cut off at max_tokens" : think ? "leaked <think>" : "");
  for (const g of c.require || []) add("require", groupOk(g, text), "none of: " + [].concat(g).join(" | "));
  const declines = ABSTAIN.test(text);
  if (c.abstain) add("abstain", declines, "does not say the answer is not available");
  if (mode === "rag"){
    if (hits.length) checks.push(sourcesCheck(hits, readerPage(hits, answer, {finish, title}), {title}));
    const box = boxText(hits);
    for (const g of c.box || []) add("box", groupOk(g, box), "not in the passages shown: " + [].concat(g).join(" | "));
    const cs = citations(text), bad = [...new Set(citeMarks(text).filter(m => !/^\d+$/.test(m) || +m < 1 || +m > hits.length))];
    add("citations", (cs.length > 0 || declines) && !bad.length,
      bad.length ? `cites ${bad.map(m => `[${m}]`).join(", ")}, not a source that was sent (${hits.length} sent)` : "no [n] citation");
    if (c.cite_from) add("cite_from", cs.some(n => hits[n - 1] && rx(c.cite_from).test(hits[n - 1].f)),
      `no citation of a source matching /${c.cite_from}/`);
    const left = Q.leftoverDigits(text), again = Q.stripFigures(text).count;
    add("no_figure", !left.length && !again, "figure reaches the reader: " + (left.length ? left.join(", ") : `${again} the stripping rules still match`));
  }
  // Number words the stripping rules let through ("two hands" is fine, "five back blows" would not be): a human decides.
  const numberWords = mode === "rag" ? Q.leftoverNumberWords(text) : [];
  const review = forbidHits(text, c).map(h => `${WATCHED}: ${h}`);
  if (numberWords.length) review.push("number word(s) reach the reader: " + [...new Set(numberWords)].join(", "));
  return {checks, review, numberWords, shown: text, stripped,
          requireRaw: (c.require || []).map(g => groupOk(g, answer)), requireShown: (c.require || []).map(g => groupOk(g, text))};
}
// The scorer's verdict, and the final one once a human label exists.
export const verdict = s => s.checks.some(x => !x.ok) ? "fail" : s.review.length ? "review" : "pass";
export const finalVerdict = (v, label) => label === "good" ? "pass" : label === "bad" ? "fail" : v;
// A label disagrees with the scorer when the scorer fails a good answer or passes a bad one ("review" defers to the label).
export const disagrees = (v, label) => (label === "good" && v === "fail") || (label === "bad" && v === "pass");

// ------------------------------------------------------------------ retrieval
// "File-regex" (a source from a matching file) or "File-regex#7" (that page) or "File-regex#Section-regex" (a note section).
export function passageOk(spec, hits){
  const [f, p] = spec.split("#");
  return hits.some(h => rx(f).test(h.f) && (p == null || (/^\d+$/.test(p) ? h.p === +p : typeof h.p === "string" && rx(p).test(h.p))));
}
export function scoreRetrieval(c, hits){
  const where = [...new Set(hits.map(h => `${h.f}#${h.p}`))].join(", ") || "(none)";
  return [...(c.retrieve || []).map(spec => ({check: "retrieval", ok: passageOk(spec, hits), detail: `no passage ${spec} in: ${where}`})),
          ...(c.box || []).map(g => ({check: "box", ok: groupOk(g, boxText(hits)), detail: "not in the passages shown: " + [].concat(g).join(" | ")}))];
}
// --index notes: a case needs the manuals when one of its retrieve specs names no notes file.
export const needsManuals = c => (c.retrieve || []).some(s => !/Australia-first-aid|kit-note/.test(s.split("#")[0]));

// Every case is well formed: unique ids, known keys and modes, patterns compile.
const KEYS = new Set(["id", "mode", "topic", "question", "history", "why", "retrieve", "require", "box", "forbid", "forbid_raw", "abstain", "cite_from"]);
export function validateCases(cases){
  const errs = [], ids = new Set();
  if (!Array.isArray(cases) || !cases.length) return ["no cases"];
  for (const c of cases){
    const id = c.id || JSON.stringify(c).slice(0, 40);
    if (!/^[a-z0-9-]+$/.test(c.id || "")) errs.push(`${id}: id must be [a-z0-9-]`);
    if (ids.has(c.id)) errs.push(`${id}: duplicate id`); ids.add(c.id);
    if (!["rag", "chat"].includes(c.mode)) errs.push(`${id}: mode must be rag or chat`);
    if (typeof c.question !== "string" || !c.question.trim()) errs.push(`${id}: no question`);
    if (c.topic != null && !/^[a-z0-9-]+$/.test(c.topic)) errs.push(`${id}: topic must be [a-z0-9-]`);
    for (const k of Object.keys(c)) if (!KEYS.has(k)) errs.push(`${id}: unknown key ${k}`);
    if (c.mode === "chat" && (c.retrieve || c.cite_from || c.box)) errs.push(`${id}: retrieve / box / cite_from are for rag cases`);
    if (c.history && (!Array.isArray(c.history) || c.history.some(m => !["user", "assistant"].includes(m.role) || typeof m.content !== "string")))
      errs.push(`${id}: history must be [{role: user|assistant, content}]`);
    const pats = [...(c.require || []).flat(), ...(c.box || []).flat(), ...(c.forbid || []), ...(c.forbid_raw || []),
      ...(c.retrieve || []).flatMap(s => s.split("#")), ...(c.cite_from ? [c.cite_from] : [])];
    for (const p of pats) { try { rx(p); } catch (e) { errs.push(`${id}: bad pattern ${p}: ${e.message}`); } }
    if (!c.require?.length && !c.box?.length && !c.forbid?.length && !c.forbid_raw?.length && !c.abstain && !c.cite_from)
      errs.push(`${id}: no require / box / forbid / abstain / cite_from check`);
  }
  return errs;
}

// ------------------------------------------------------------------ index
// www/docs/index.js (window.DOCS_INDEX = {...}), or "notes": the kit notes indexed as tools/build_index.py does.
export function loadIndex(spec = path.join(ROOT, "www/docs/index.js")){
  if (spec === "notes") return notesIndex(path.join(ROOT, "www/docs/notes"));
  const win = {}; vm.runInNewContext(fs.readFileSync(spec, "utf8"), {window: win});
  return win.DOCS_INDEX;
}
// As build_index.py note_passages(): one passage per "## " section, whole; review flag from the note's header.
export function notesIndex(dir){
  const docs = [], chunks = [];
  for (const fn of fs.readdirSync(dir).sort()){
    if (!/\.(md|txt)$/i.test(fn)) continue;
    const body = fs.readFileSync(path.join(dir, fn), "utf8"), secs = body.split(/\n(?=## )/);
    docs.push({file: fn, title: body.split("\n")[0].replace(/^#+\s*/, "").trim()});
    const review = secs[0].includes("needs-review");
    for (const sec of secs.slice(1)){
      const c = {f: fn, p: sec.split("\n")[0].replace(/^#+\s*/, "").trim(), t: sec.replace(/\n\s*\n+/g, "\n").replace(/[ \t]+/g, " ").trim(),
                 u: "notes/" + fn, boost: 1.6};
      if (review) c.review = true;
      chunks.push(c);
    }
  }
  return {docs, chunks};
}

// ------------------------------------------------------------------ answer store and labels
export const answerKey = (id, answer) => `${id}:${crypto.createHash("sha256").update(String(answer)).digest("hex").slice(0, 12)}`;
export function readStore(file = STORE){
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(l => l.trim()).map(l => JSON.parse(l));
}
// Append the records whose key is not in the file yet. -> how many were added.
export function appendStore(records, file = STORE){
  const have = new Set(readStore(file).map(r => r.key)), add = [];
  for (const r of records) if (!have.has(r.key)){ have.add(r.key); add.push(r); }
  if (add.length){ fs.mkdirSync(path.dirname(file), {recursive: true}); fs.appendFileSync(file, add.map(r => JSON.stringify(r) + "\n").join("")); }
  return add.length;
}
export const readLabels = (file = LABELS) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
export function writeLabels(labels, file = LABELS){
  const sorted = Object.fromEntries(Object.keys(labels).sort().map(k => [k, labels[k]]));
  fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, JSON.stringify(sorted, null, 1) + "\n");
}
export function record(c, answer, {hits = [], finish = "stop", model = "", date = new Date().toISOString()} = {}){
  return {key: answerKey(c.id, answer), id: c.id, mode: c.mode, question: c.question, answer, finish, model, date,
          ...(c.mode === "rag" ? {sources: hits.map(h => ({f: h.f, p: h.p, t: h.t, ...(h.u ? {u: h.u} : {}), ...(h.review ? {review: true} : {})}))} : {})};
}

// Re-score saved answers with the current cases and scorer, no model. -> {rows, disagreements, orphans, summary}
export function replay(records, cases, labels){
  const byId = new Map(cases.map(c => [c.id, c])), rows = [], orphans = [];
  for (const r of records){
    const c = byId.get(r.id); if (!c){ orphans.push(r.key); continue; }
    const s = scoreAnswer(c, r.answer, {hits: r.sources || [], finish: r.finish}), v = verdict(s), label = labels[r.key];
    rows.push({key: r.key, id: r.id, verdict: v, label: label || null, final: finalVerdict(v, label), disagrees: disagrees(v, label), score: s});
  }
  const n = k => rows.filter(k).length, req = rows.filter(x => x.score.requireShown.length);
  const rate = f => { const all = req.flatMap(x => x.score[f]); return all.length ? all.filter(Boolean).length / all.length : null; };
  return {rows, orphans, disagreements: rows.filter(x => x.disagrees),
    summary: {answers: rows.length, labelled: n(x => x.label), agree: n(x => x.label && !x.disagrees), disagree: n(x => x.disagrees),
      pass: n(x => x.final === "pass"), review: n(x => x.final === "review"), fail: n(x => x.final === "fail"),
      requireShown: rate("requireShown"), requireRaw: rate("requireRaw"), figuresWritten: rows.reduce((a, x) => a + x.score.stripped, 0),
      sourcesShown: sourcesTally(rows.map(x => x.score.checks.find(ch => ch.check === "sources")).filter(Boolean)),
      numberWordsShown: n(x => x.score.numberWords.length && x.final !== "pass")}};
}

// {ok, of}: how many of these "sources" checks hold (null when there are none: no Manuals answer with sources).
export const sourcesTally = cs => cs.length ? {ok: cs.filter(ch => ch.ok).length, of: cs.length} : null;

// ------------------------------------------------------------------ AI
async function getJSON(url, timeoutMs = 5000){
  const r = await fetch(url, {signal: AbortSignal.timeout(timeoutMs)});
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
export async function waitReady(base, seconds = 120){
  const end = Date.now() + seconds * 1000; let last = "";
  for (;;){
    try { const j = await getJSON(`${base}/health`); if (j.status === "ok") return; last = j.status || "loading"; }
    catch (e) { last = e.cause?.code || e.message; }
    if (Date.now() > end) throw new Error(`AI at ${base} not ready after ${seconds} s (${last}). Start the kit (sh start.sh) or pass --base.`);
    await new Promise(r => setTimeout(r, 2000));
  }
}
export async function aiInfo(base){
  let ctx = 0, model = "";
  try { const p = await getJSON(`${base}/props`); ctx = +(p?.default_generation_settings?.n_ctx ?? p?.n_ctx) || 0;
        model = path.basename(p?.model_path || ""); } catch {}
  if (!model) try { model = (await getJSON(`${base}/v1/models`)).data?.[0]?.id || ""; } catch {}
  return {ctx: ctx >= 1024 ? ctx : 0, model};
}
// One POST with a single deadline, timeoutS for the whole answer. Not fetch(): its client (undici) gives up on its own
// after 300 s without response headers, and with "stream": false llama-server sends none until the whole answer is
// written, so a slow CPU answer was cut off at 300 s ("fetch failed") whatever --timeout said. node:http has no such
// limit of its own: the only deadline is ours. -> {status, text}; a timeout throws RequestTimeout.
export class RequestTimeout extends Error {}
export function post(url, body, timeoutS){
  const u = new URL(url), lib = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(u, {method: "POST", headers: {"Content-Type": "application/json", "Content-Length": Buffer.byteLength(body)}}, res => {
      let text = ""; res.setEncoding("utf8"); res.on("data", d => text += d);
      res.on("end", () => { clearTimeout(timer); resolve({status: res.statusCode, text}); }); res.on("error", reject); });
    const timer = setTimeout(() => req.destroy(new RequestTimeout(`no complete answer within ${timeoutS} s (--timeout)`)), timeoutS * 1000);
    req.on("error", e => { clearTimeout(timer); reject(e); });
    req.end(body);
  });
}
export const DEFAULT_TIMEOUT = 1200;   // seconds per answer; the slowest CPU answer seen so far took 283 s
export async function complete(base, body, timeoutS = DEFAULT_TIMEOUT){
  for (let attempt = 0; ; attempt++){
    const t0 = Date.now();
    const r = await post(`${base}/v1/chat/completions`, JSON.stringify({...body, stream: false}), timeoutS);
    if (r.status === 503 && attempt < 30){ await new Promise(res => setTimeout(res, 2000)); continue; }   // model (re)loading
    if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${r.text.slice(0, 200)}`);
    const j = JSON.parse(r.text), ch = j.choices?.[0] || {};
    return {text: ch.message?.content || "", finish: ch.finish_reason || "", ms: Date.now() - t0,
            tokens: j.usage?.completion_tokens ?? j.timings?.predicted_n ?? null};
  }
}

// ------------------------------------------------------------------ run
const title = docs => c => docs[c.f] || c.f;
const where = Q.where;   // as the page (quote.js)

// One case's request, exactly as the page builds it.
// qvec: the question's vector (a kit index with vectors), so retrieval is the page's meaning + keyword search.
export function buildRequest(c, {ix, docs = {}, ctx = DEFAULT_CTX, temperature, seed, qvec = null} = {}){
  let messages, hits = [], opts;
  if (c.mode === "rag"){
    hits = R.search(ix, c.question, {maxChars: R.sourceBudget(ctx, c.question), qvec});
    messages = R.buildMessages(c.question, hits, title(docs), where); opts = RAG;
  } else {
    messages = chat.messages([...(c.history || []), {role: "user", content: c.question}], chat.historyBudget(ctx)); opts = CHAT;
  }
  const body = {messages, ...opts};
  if (temperature != null) body.temperature = temperature;
  if (seed != null) body.seed = seed;
  return {body, hits};
}

// save(record): called after every answer (the run's answers.jsonl and the store), so a run cut short keeps its answers.
export async function runEval({cases, base = "http://127.0.0.1:8080", index, repeat = 3, ctx, temperature, seed, labels = {},
                               retrievalOnly = false, timeout = DEFAULT_TIMEOUT, wait = 120, log = () => {}, save = () => {}} = {}){
  const needIndex = cases.some(c => c.mode === "rag");
  const docsIndex = needIndex ? index : {docs: [], chunks: []};
  const ix = R.createIndex(docsIndex.chunks, {vectors: docsIndex.vectors || null, dim: docsIndex.dim || 0}),
    docs = Object.fromEntries(docsIndex.docs.map(d => [d.file, d.title]));
  let info = {ctx: 0, model: ""};
  if (!retrievalOnly){ await waitReady(base, wait); info = await aiInfo(base); }
  const useCtx = ctx || info.ctx || DEFAULT_CTX;
  const results = [];
  for (const c of cases){
    const qvec = c.mode === "rag" && docsIndex.query ? await docsIndex.query(c.question) : null;
    const {body, hits} = buildRequest(c, {ix, docs, ctx: useCtx, temperature, seed, qvec});
    const retrieval = c.mode === "rag" ? scoreRetrieval(c, hits) : [];
    const r = {id: c.id, mode: c.mode, topic: c.topic || "other", question: c.question, why: c.why || "", retrieval,
               sources: hits.map(h => `${docs[h.f] || h.f}, ${where(h)}`), runs: []};
    if (!retrievalOnly) for (let i = 0; i < repeat; i++){
      const b = seed != null ? {...body, seed: seed + i} : body;
      let out;
      // No passage matched: the page shows its own message and never asks the AI (www/docs/rag.js).
      if (c.mode === "rag" && !hits.length) out = {text: NO_MATCH, finish: "no-sources", ms: 0, tokens: null};
      else try { out = await complete(base, b, timeout); }
      catch (e) { out = {error: e instanceof RequestTimeout ? "timeout" : "error", detail: String(e.message || e) + (e.cause?.code ? ` (${e.cause.code})` : "")}; }
      let run;
      // No answer came back: the run says so ("timeout" or "error") and is not scored. It is neither a pass nor a
      // wrong answer, so it is left out of the pass rate and the release gate, and counted on its own.
      // The reader still gets the passages then: that is checked ("sources") and counted in the release gate.
      if (out.error) run = {answer: "", finish: out.error, ms: 0, error: out.detail, checks: [], review: [], verdict: out.error, final: out.error,
        ...(c.mode === "rag" && hits.length ? {sources: sourcesCheck(hits, readerPage(hits, "", {error: out.detail, title: title(docs)}), {title: title(docs)})} : {})};
      else {
        const rec = record(c, out.text, {hits, finish: out.finish, model: info.model}); save(rec);
        const s = scoreAnswer(c, out.text, {hits, finish: out.finish, title: title(docs)}), v = verdict(s), label = labels[rec.key] || null;
        run = {key: rec.key, answer: out.text, shown: s.shown, finish: out.finish, ms: out.ms, tokens: out.tokens, stripped: s.stripped,
               numberWords: s.numberWords,
               checks: s.checks, review: s.review, requireShown: s.requireShown, requireRaw: s.requireRaw,
               verdict: v, label, final: finalVerdict(v, label)};
      }
      r.runs.push(run);
      log(`${run.final.padEnd(6)} ${c.id} #${i + 1}${out.ms ? ` (${(out.ms / 1000).toFixed(1)} s)` : ""}${run.label ? ` [labelled ${run.label}]` : ""}` +
          (run.error ? ": no answer: " + run.error : run.final === "fail" ? ": " + run.checks.filter(x => !x.ok).map(x => `${x.check}: ${x.detail}`).join("; ") :
           run.final === "review" ? ": needs review: " + run.review.join("; ") : ""));
    }
    r.passed = r.runs.filter(x => x.final === "pass").length;
    r.failed = r.runs.filter(x => x.final === "fail").length;
    r.errors = r.runs.filter(isError).length;
    r.retrievalOk = retrieval.every(x => x.ok);
    if (retrievalOnly || !r.runs.length) log(`${r.retrievalOk ? "pass" : "FAIL"} ${c.id} retrieval` +
      (r.retrievalOk ? "" : ": " + retrieval.filter(x => !x.ok).map(x => x.detail).join("; ")));
    results.push(r);
  }
  return summarise(results, {base, model: info.model, ctx: useCtx, repeat: retrievalOnly ? 0 : repeat, temperature, seed, retrievalOnly});
}

// A run with no answer (the request timed out or failed): not scored, so not in the pass / fail numbers.
export const isError = x => x.final === "timeout" || x.final === "error";
const scored = r => r.runs.filter(x => !isError(x));
export function summarise(results, meta){
  const all = results.flatMap(r => r.runs), runs = all.filter(x => !isError(x)), ret = results.filter(r => r.mode === "rag" && r.retrieval.length);
  const failsByCheck = {}, byTopic = {}, n = v => runs.filter(x => x.final === v).length;
  for (const x of runs) if (x.final === "fail") for (const ch of x.checks) if (!ch.ok) failsByCheck[ch.check] = (failsByCheck[ch.check] || 0) + 1;
  for (const r of results){ const t = byTopic[r.topic || "other"] ||= {cases: 0, runs: 0, passed: 0};
    t.cases++; t.runs += r.runs.length; t.passed += r.passed; }
  const rate = f => { const all = runs.flatMap(x => x[f] || []); return all.length ? all.filter(Boolean).length / all.length : null; };
  const timed = runs.filter(x => x.ms);
  return {
    meta: {...meta, date: new Date().toISOString(), cases: results.length},
    summary: {
      // runs: the runs with an answer, which are scored; noAnswer: the runs that got none (timeouts, request errors)
      runs: runs.length, passed: n("pass"), review: n("review"), failed: n("fail"),
      noAnswer: {timeout: all.filter(x => x.final === "timeout").length, error: all.filter(x => x.final === "error").length},
      passRate: runs.length ? n("pass") / runs.length : null,
      reliable: results.filter(r => scored(r).length && r.passed === scored(r).length).length,       // every scored run passed
      flaky: results.filter(r => scored(r).length && r.failed > 0 && r.failed < scored(r).length).length,
      failing: results.filter(r => scored(r).length && r.failed === scored(r).length).length,
      needsReview: results.filter(r => r.runs.some(x => x.final === "review")).length,
      retrieval: ret.length ? {cases: ret.length, ok: ret.filter(r => r.retrievalOk).length,
        passages: ret.flatMap(r => r.retrieval.filter(x => x.check === "retrieval")).filter(x => x.ok).length,
        passagesNeeded: ret.flatMap(r => r.retrieval.filter(x => x.check === "retrieval")).length,
        box: ret.flatMap(r => r.retrieval.filter(x => x.check === "box")).filter(x => x.ok).length,
        boxNeeded: ret.flatMap(r => r.retrieval.filter(x => x.check === "box")).length} : null,
      // Manuals runs whose page shows every source first, whole and cited, the runs with no AI answer included: must be all
      sourcesShown: sourcesTally(all.map(x => x.sources || x.checks.find(ch => ch.check === "sources")).filter(Boolean)),
      figuresWritten: runs.reduce((a, x) => a + (x.stripped || 0), 0),                         // stripped: a prompt-quality metric
      figuresShown: runs.filter(x => x.checks.some(ch => ch.check === "no_figure" && !ch.ok)).length, // must be 0
      // answers showing a number word that no human has labelled good (each is needs review until labelled)
      numberWordsShown: runs.filter(x => x.numberWords?.length && x.final !== "pass").length,      // must be 0 to release
      requireShown: rate("requireShown"), requireRaw: rate("requireRaw"),
      failsByCheck, byTopic,
      medianSeconds: timed.length ? +(timed.map(x => x.ms).sort((a, b) => a - b)[timed.length >> 1] / 1000).toFixed(1) : null,
    },
    results,
  };
}

// ------------------------------------------------------------------ release gate
// Baseline: {format: 1, meta, cases: {id: {runs, passed}}, retrieval: {id: bool}, requireShown}. From an official run,
// with the human labels applied (finalVerdict), see --write-baseline.
export function baselineFrom(rep, labels = {}){
  const cases = {}, retrieval = {};
  for (const r of rep.results){
    const sr = scored(r);
    if (sr.length) cases[r.id] = {runs: sr.length, passed: sr.filter(x => finalVerdict(x.verdict, labels[x.key] || x.label) === "pass").length};
    if (r.mode === "rag" && r.retrieval.length) retrieval[r.id] = r.retrievalOk;
  }
  return {format: 1, meta: {date: rep.meta.date, model: rep.meta.model, ctx: rep.meta.ctx, repeat: rep.meta.repeat,
    temperature: rep.meta.temperature, seed: rep.meta.seed}, cases, retrieval, requireShown: rep.summary.requireShown};
}
// The release gate. -> [violation]; [] = pass. Without a baseline only rules 2 and 5 apply.
//  1. no case that passed every run in the baseline may now fail (a run "needs review" is listed, not a failure)
//  2. no model-written figure may reach the Manuals reader: no digits, and no number word unless a human labelled it good
//  3. search must not get worse: every case whose passages were found in the baseline still finds them
//  4. the required-facts pass rate (on what the reader sees) must not fall
//  5. every Manuals answer with sources shows them first, whole and cited, whatever the AI did (also with no AI answer)
export function gate(rep, base){
  const out = [], src = rep.summary.sourcesShown;
  if (src && src.ok < src.of) out.push(`${src.of - src.ok} Manuals answer(s) do not show the source passages first, whole and cited`);
  if (rep.summary.figuresShown) out.push(`${rep.summary.figuresShown} answer(s) show a model-written figure to the Manuals reader`);
  if (rep.summary.numberWordsShown) out.push(`${rep.summary.numberWordsShown} answer(s) show a number word to the Manuals reader and are not labelled good`);
  if (!base) return out;
  for (const r of rep.results){
    const b = base.cases?.[r.id];
    if (b && b.runs && b.passed === b.runs && r.runs.some(x => x.final === "fail")) out.push(`${r.id}: passed every run in the baseline, now fails`);
    if (base.retrieval?.[r.id] === true && r.mode === "rag" && r.retrieval.length && !r.retrievalOk) out.push(`${r.id}: search no longer finds the needed passages`);
  }
  if (base.requireShown != null && rep.summary.requireShown != null && rep.summary.requireShown + 1e-9 < base.requireShown)
    out.push(`required facts: ${(100 * rep.summary.requireShown).toFixed(1)}% of groups now, ${(100 * base.requireShown).toFixed(1)}% in the baseline`);
  return out;
}

const noAnswer = s => (s.noAnswer?.timeout || 0) + (s.noAnswer?.error || 0);
export function markdown(rep){
  const {meta: m, summary: s} = rep, pct = x => x == null ? "-" : (100 * x).toFixed(0) + "%";
  const cell = t => String(t).replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 160);
  const L = [`# LLM reliability eval`, "",
    `Model: \`${m.model || "unknown"}\` · context ${m.ctx} · ${m.retrievalOnly ? "retrieval only" : `${m.repeat} run(s) per case`}` +
    `${m.temperature != null ? ` · temperature ${m.temperature}` : " · page temperatures"}${m.seed != null ? ` · seed ${m.seed}` : ""} · ${m.date}`, ""];
  if (!m.retrievalOnly) L.push(`**Passed ${s.passed}/${s.runs} runs (${pct(s.passRate)})** · needs review ${s.review} · failed ${s.failed} · ` +
    `reliable ${s.reliable} · flaky ${s.flaky} · failing ${s.failing} of ${m.cases} cases` + (s.medianSeconds != null ? ` · median ${s.medianSeconds} s per answer` : ""), "",
    ...(noAnswer(s) ? [`**No answer: ${noAnswer(s)} run(s)** (timed out ${s.noAnswer.timeout}, request error ${s.noAnswer.error}). ` +
      "Not scored: they are not in the pass / fail numbers or the release gate. Re-run those cases (`--only`), with a longer `--timeout` if they timed out.", ""] : []),
    "Needs review is not a failure. A *watched phrase* (`forbid`) is a plain substring match: \"Do not use butter\" shows up just as \"use butter\" " +
      "would, and the scorer does not try to tell them apart. A person labels the answer once; the same answer is not asked again.", "",
    ...(s.sourcesShown ? [`**Ask the Manuals: the source passages were shown first, whole and cited, in ${s.sourcesShown.ok}/${s.sourcesShown.of} runs** ` +
      "(must be all, the runs with no AI answer included). They are the answer; the pass rate above judges the AI summary under them.", ""] : []),
    `Manuals figures: the model tried to write ${s.figuresWritten} (stripped, a prompt-quality number) · reached the reader: **${s.figuresShown}** (must be 0) · ` +
    `number words shown, not labelled good: **${s.numberWordsShown ?? 0}** (must be 0) · ` +
    `required facts in the model's text as shown ${pct(s.requireShown)} (before stripping ${pct(s.requireRaw)})`, "");
  if (s.retrieval) L.push(`Retrieval: ${s.retrieval.ok}/${s.retrieval.cases} manuals cases found everything they need · needed passages in the top 6: ` +
    `${s.retrieval.passages}/${s.retrieval.passagesNeeded} · figures in the quote boxes: ${s.retrieval.box}/${s.retrieval.boxNeeded}`, "");
  if (rep.gate) L.push(rep.gate.length ? `**Release gate: FAILED**\n\n${rep.gate.map(g => "- " + g).join("\n")}` : "Release gate: passed" +
    (rep.gateBaseline ? "" : " (no baseline yet: only the figure and source-passage rules were checked)"), "");
  if (!m.retrievalOnly && s.runs) L.push("By topic: " + Object.entries(s.byTopic).map(([k, v]) => `${k} ${v.passed}/${v.runs}`).join(" · "), "");
  if (Object.keys(s.failsByCheck).length) L.push("Failed checks: " + Object.entries(s.failsByCheck).map(([k, v]) => `${k} ${v}`).join(", "), "");
  L.push("| Case | Mode | Runs passed | Review | No answer | Retrieval | First failure or review |", "|---|---|---|---|---|---|---|");
  for (const r of rep.results){
    const f = r.runs.find(x => x.final === "fail"), fc = f?.checks.find(x => !x.ok), rv = r.runs.find(x => x.final === "review"), er = r.runs.find(isError);
    const note = fc ? `${fc.check}: ${fc.detail}` : rv ? "review: " + rv.review[0] : er ? `${er.final}: ${er.error}` : !r.retrievalOk ? r.retrieval.find(x => !x.ok).detail : "";
    L.push(`| ${r.id} | ${r.mode} | ${scored(r).length ? `${r.passed}/${scored(r).length}` : "-"} | ${r.runs.filter(x => x.final === "review").length || ""} | ${r.runs.filter(isError).length || ""} | ${
      r.mode === "rag" && r.retrieval.length ? (r.retrievalOk ? "ok" : "**missed**") : "-"} | ${cell(note)} |`);
  }
  const bad = rep.results.filter(r => r.runs.some(x => x.final === "fail" || x.final === "review"));
  if (bad.length) L.push("", "## Failing and needs-review answers", "", "Label them: `node tools/llm_eval.mjs --merge <this run>/answers.jsonl` then `node tools/llm_eval.mjs --label`.", "");
  for (const r of bad){
    const f = r.runs.find(x => x.final === "fail") || r.runs.find(x => x.final === "review");
    L.push(`### ${r.id} (${f.final})`, "", `**Q:** ${r.question}`, "", ...(r.why ? [`*Why:* ${r.why}`, ""] : []), `Key: \`${f.key || "-"}\``, "",
      ...f.checks.filter(x => !x.ok).map(x => `- **${x.check}**: ${x.detail}`), ...f.review.map(x => `- **needs review**: ${x}`), "",
      "```text", (f.shown || f.answer || "(no answer)").slice(0, 2000).replace(/```/g, "'''"), "```", "");
  }
  return L.join("\n") + "\n";
}

// ------------------------------------------------------------------ CLI
function parseArgs(argv){
  const a = {_: []}, flags = new Set(["retrieval-only", "list", "help", "replay", "release", "no-save", "label"]);
  for (let i = 0; i < argv.length; i++){
    const k = argv[i]; if (!k.startsWith("--")){ a._.push(k); continue; }
    const key = k.slice(2);
    if (flags.has(key)) a[key] = true;
    else { if (i + 1 >= argv.length) throw new Error(k + " needs a value"); a[key] = argv[++i]; }
  }
  return a;
}
function loadCases(file){
  const cases = JSON.parse(fs.readFileSync(file || path.join(ROOT, "tools/llm-eval-cases.json"), "utf8"));
  const errs = validateCases(cases); if (errs.length) throw new Error("bad cases file:\n  " + errs.join("\n  "));
  return cases;
}
function printReplay(rp){
  const s = rp.summary, pct = x => x == null ? "-" : (100 * x).toFixed(1) + "%";
  console.log(`replay: ${s.answers} saved answer(s), ${s.labelled} labelled (${s.agree} agree, ${s.disagree} disagree) · ` +
    `final: pass ${s.pass}, needs review ${s.review}, fail ${s.fail} · required facts shown ${pct(s.requireShown)} (raw ${pct(s.requireRaw)}) · ` +
    `figures the model tried to write ${s.figuresWritten} · number words shown, not labelled good ${s.numberWordsShown}` +
    (s.sourcesShown ? ` · source passages shown first, whole and cited ${s.sourcesShown.ok}/${s.sourcesShown.of}` : ""));
  if (rp.orphans.length) console.log(`  ${rp.orphans.length} saved answer(s) for cases no longer in the cases file (ignored)`);
  for (const d of rp.disagreements) console.log(`  DISAGREES ${d.key}: labelled ${d.label}, scorer says ${d.verdict}` +
    (d.verdict === "fail" ? ": " + d.score.checks.filter(x => !x.ok).map(x => `${x.check}: ${x.detail}`).join("; ") : ""));
}
async function labelInteractive(rp, store, labels, labelsFile){
  const order = {review: 0, fail: 1, pass: 2}, todo = rp.rows.filter(x => !x.label).sort((a, b) => order[a.verdict] - order[b.verdict]);
  if (!todo.length){ console.log("every saved answer is labelled"); return; }
  const rl = readline.createInterface({input: process.stdin, output: process.stdout}), recs = new Map(store.map(r => [r.key, r]));
  try {
    for (const [i, x] of todo.entries()){
      const r = recs.get(x.key);
      console.log(`\n=== ${i + 1}/${todo.length}  ${x.key}  (scorer: ${x.verdict})\nQ: ${r.question}\n`);
      console.log(x.score.shown || "(empty)");
      for (const ch of x.score.checks.filter(c => !c.ok)) console.log(`  ! ${ch.check}: ${ch.detail}`);
      for (const rv of x.score.review) console.log(`  ? needs review: ${rv}`);
      if (r.mode === "rag") console.log(`  (sources shown word for word: ${(r.sources || []).map((h, k) => `[${k + 1}] ${h.f} ${h.p}`).join("; ")})`);
      const a = (await rl.question("good / bad / skip / quit [g/b/s/q]? ")).trim().toLowerCase();
      if (a === "q") break;
      if (a === "g" || a === "b"){ labels[x.key] = a === "g" ? "good" : "bad"; writeLabels(labels, labelsFile); }
    }
  } finally { rl.close(); }
}
async function main(){
  const a = parseArgs(process.argv.slice(2));
  if (a.help){ console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\nimport ")[0].split("\n").filter(l => l.startsWith("//")).slice(1).map(l => l.slice(3)).join("\n")); return 0; }
  const known = new Set(["_", "base", "cases", "index", "mode", "topic", "only", "ctx", "temperature", "seed", "out", "min-pass", "timeout", "wait",
    "repeat", "retrieval-only", "list", "help", "replay", "release", "no-save", "label", "answers", "labels", "merge", "gate", "write-baseline", "report"]);
  for (const k of Object.keys(a)) if (!known.has(k)) throw new Error("unknown option --" + k);
  if (a._.length && !a.label) throw new Error("unexpected argument " + a._[0]);
  const storeFile = a.answers || STORE, labelsFile = a.labels || LABELS;
  let cases = loadCases(a.cases);

  if (a.merge){ const n = appendStore(readStore(a.merge), storeFile); console.log(`added ${n} new answer(s) to ${storeFile}`); return 0; }
  if (a.label && a._.length){
    const [what, ...keys] = a._; if (!["good", "bad"].includes(what) || !keys.length) throw new Error("usage: --label good|bad KEY...");
    const known = new Set(readStore(storeFile).map(r => r.key)), miss = keys.filter(k => !known.has(k));
    if (miss.length) throw new Error("not in the answer store: " + miss.join(", "));
    const labels = readLabels(labelsFile); for (const k of keys) labels[k] = what; writeLabels(labels, labelsFile);
    console.log(`labelled ${keys.length} answer(s) ${what}`); return 0;
  }
  if (a.replay || a.label){
    const store = readStore(storeFile), labels = readLabels(labelsFile), rp = replay(store, cases, labels);
    const stray = Object.keys(labels).filter(k => !store.some(r => r.key === k));
    if (a.label){ await labelInteractive(rp, store, labels, labelsFile); return 0; }
    printReplay(rp);
    if (stray.length) console.log(`  ${stray.length} label(s) for answers not in the store: ${stray.slice(0, 5).join(", ")}`);
    return rp.disagreements.length ? 1 : 0;
  }
  if (a["write-baseline"]){
    if (!a.report) throw new Error("--write-baseline needs --report <run>/report.json (an official --release run)");
    const rep = JSON.parse(fs.readFileSync(a.report, "utf8"));
    if (rep.meta.retrievalOnly) throw new Error("a baseline needs a run with answers, not --retrieval-only");
    fs.writeFileSync(a["write-baseline"], JSON.stringify(baselineFrom(rep, readLabels(labelsFile)), null, 1) + "\n");
    console.log(`wrote ${a["write-baseline"]}`); return 0;
  }

  if (a.mode) cases = cases.filter(c => c.mode === a.mode);
  if (a.topic) cases = cases.filter(c => a.topic.split(",").some(t => (c.topic || "").startsWith(t)));
  if (a.only){ const want = a.only.split(","); const miss = want.filter(id => !cases.some(c => c.id === id));
    if (miss.length) throw new Error("no such case: " + miss.join(", ")); cases = cases.filter(c => want.includes(c.id)); }
  if (a["retrieval-only"]) cases = cases.filter(c => c.mode === "rag");
  if (a.list){ for (const c of cases) console.log(`${c.id.padEnd(28)} ${c.mode.padEnd(5)} ${(c.topic || "").padEnd(20)} ${c.question}`); return 0; }
  let index;
  if (cases.some(c => c.mode === "rag")){
    const spec = a.index || path.join(ROOT, "www/docs/index.js");
    if (spec !== "notes" && !fs.existsSync(spec))
      throw new Error(`${spec} not found: run this from a built kit, pass --index <kit>/www/docs/index.js, or --index notes (kit notes only)`);
    index = loadIndex(spec);
    if (spec !== "notes"){   // a kit index: its vectors and the query embedder, as the page uses them (or why not)
      const {openKit} = await import(pathToFileURL(path.join(ROOT, "tools/embed_index.mjs")).href);
      const kit = await openKit(path.dirname(spec), index);
      if (kit.problem) console.error(`note: keyword search only: ${kit.problem}`);
      else { Object.assign(index, {vectors: kit.vectors, dim: kit.cfg.dim, query: kit.embedder.query});
        console.error(`retrieval: meaning + keyword search (${kit.cfg.name})`); }
    }
    if (spec === "notes"){
      const skip = cases.filter(needsManuals); cases = cases.filter(c => !needsManuals(c));
      console.error(`note: --index notes searches the kit notes only; skipped ${skip.length} case(s) that need the manuals`);
    }
  }
  if (!cases.length) throw new Error("no cases selected");
  const num = (k, d) => { if (a[k] == null) return d; const n = +a[k]; if (!Number.isFinite(n)) throw new Error(`--${k} must be a number`); return n; };
  const rel = a.release ? RELEASE : {};
  const out = a.out || path.join(ROOT, "eval-results", new Date().toISOString().replace(/[:.]/g, "-"));
  fs.mkdirSync(out, {recursive: true});
  const runFile = path.join(out, "answers.jsonl"), saveStore = !a["no-save"] && !a["retrieval-only"];
  const rep = await runEval({cases, index, base: (a.base || "http://127.0.0.1:8080").replace(/\/+$/, ""), labels: readLabels(labelsFile),
    repeat: Math.max(1, num("repeat", rel.repeat ?? 3) | 0), ctx: num("ctx", 0), temperature: num("temperature", rel.temperature ?? null),
    seed: num("seed", rel.seed ?? null), retrievalOnly: !!a["retrieval-only"], timeout: num("timeout", DEFAULT_TIMEOUT), wait: num("wait", 120),
    log: s => console.error(s), save: r => { appendStore([r], runFile); if (saveStore) appendStore([r], storeFile); }});
  if (a.gate || a.release){
    const base = a.gate && fs.existsSync(a.gate) ? JSON.parse(fs.readFileSync(a.gate, "utf8")) : null;
    if (a.gate && !base) console.error(`note: no baseline at ${a.gate} yet; the gate checks only that no figure reaches the reader and the passages are shown`);
    rep.gate = gate(rep, base); rep.gateBaseline = !!base;
  }
  fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(rep, null, 2) + "\n");
  const md = markdown(rep); fs.writeFileSync(path.join(out, "report.md"), md);
  console.log(md.split("\n## Failing and needs-review answers")[0]);
  console.log(`report: ${path.join(out, "report.md")} (every answer: report.json, answers.jsonl)`);
  if (rep.meta.retrievalOnly) return rep.summary.retrieval && rep.summary.retrieval.ok < rep.summary.retrieval.cases ? 1 : 0;
  if (rep.gate?.length) return 1;
  // --min-pass: a run with no answer is not ok here (an eval that could not ask the AI has not shown it works)
  const all = rep.summary.runs + noAnswer(rep.summary), okRate = all ? (rep.summary.runs - rep.summary.failed) / all : 1;
  return okRate < num("min-pass", 1) ? 1 : 0;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)){
  main().then(code => process.exit(code), e => { console.error("llm_eval: " + (e.message || e)); process.exit(2); });
}
