// Meaning search, offline (node, no dependencies): node tests/test_embed.mjs
//  * manifest check (www/docs/embed.js vectorProblem): vectors are used only when the index manifest names exactly the
//    shipped embedding model (name, revision, file hashes, pooling, prefix...) and the vector count / size fit; the
//    page checks before it reads vectors.bin, and falls back to keyword search with the reason shown
//  * hybrid ranking (www/docs/retrieve.js): keyword and nearest-vector rankings fused by reciprocal rank; a passage
//    that matches by meaning only is found; without a question vector the ranking is exactly the keyword one
//  * tools/embed_index.mjs: exit 3 when the model files are not there, refuses a model file that does not match
//    embedding.json, and openKit (the eval) refuses vectors the page would refuse
//  * with the real model files present (a built kit, or EMBED_DOCS=<kit>/www/docs): embeddings are normalized, of the
//    configured size, deterministic, and rank a paraphrased passage first
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath, pathToFileURL} from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const imp = rel => import(pathToFileURL(path.join(ROOT, rel)).href);
const E = await imp("www/docs/embed.js"), R = await imp("www/docs/retrieve.js"), K = await imp("tools/embed_index.mjs");
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "www/docs/embed/embedding.json"), "utf8"));
let failed = 0;
async function test(name, fn){ try { await fn(); console.log("ok   " + name); } catch (e) { failed = 1; console.log("FAIL " + name + "\n     " + (e.stack || e).split("\n").join("\n     ")); } }

const manifest = (over = {}, n = 3) => ({embedding: {...E.identity(CFG), onnx: CFG.onnx, runtime: CFG.runtime, ...over},
  vectors: {file: "vectors.bin", count: n, dim: CFG.dim, dtype: "float32"}});

await test("manifest check: the shipped model's vectors are used", () => {
  assert.equal(E.vectorProblem(manifest(), CFG, 3), null);
  assert.equal(E.vectorProblem(manifest(), CFG, 3, 3 * CFG.dim * 4), null);
  assert.equal(E.vectorProblem(manifest({runtime: "another runtime"}), CFG, 3), null, "the runtime is recorded, not part of the identity");
  for (const k of E.IDENTITY) assert.ok(k in CFG, "embedding.json has " + k);
});
await test("manifest check: vectors of any other model, or of the wrong size, are refused", () => {
  const cases = {
    "another model": [manifest({name: "sentence-transformers/all-MiniLM-L6-v2"}), /embedded with sentence-transformers\/all-MiniLM-L6-v2.*not the kit's BAAI\/bge-small-en-v1.5.*name/],
    "another revision": [manifest({revision: "0".repeat(40)}), /revision differ/],
    "another model file": [manifest({model_sha256: "f".repeat(64)}), /model_sha256 differ/],
    "another tokenizer": [manifest({tokenizer_sha256: "f".repeat(64)}), /tokenizer_sha256 differ/],
    "another pooling": [manifest({pooling: "mean"}), /pooling differ/],
    "another query prefix": [manifest({query_prefix: ""}), /query_prefix differ/],
    "another size": [manifest({dim: 768}), /dim differ/],
  };
  for (const [what, [m, re]] of Object.entries(cases)) assert.match(String(E.vectorProblem(m, CFG, 3)), re, what);
  assert.match(E.vectorProblem({manifest: 1}, CFG, 3), /no vectors/);
  assert.match(E.vectorProblem(undefined, CFG, 3), /no vectors/, "an old index without a manifest");
  assert.match(E.vectorProblem({embedding: null, vectors: null}, CFG, 3), /no vectors/);
  assert.match(E.vectorProblem(manifest(), null, 3), /no embedding model/);
  assert.match(E.vectorProblem(manifest(), CFG, 4), /3 vectors of 384, for 4 passages/, "index and vectors out of step");
  assert.match(E.vectorProblem(manifest(), CFG, 3, 100), /vectors.bin is 100 bytes/);
});
await test("the page checks the manifest before reading vectors.bin and says when it searches by keyword only", () => {
  const js = fs.readFileSync(path.join(ROOT, "www/docs/rag.js"), "utf8");
  const check = js.indexOf("vectorProblem(index.manifest, cfg, n)"), read = js.indexOf("fetch(index.manifest.vectors.file)");
  assert.ok(check > 0 && read > check, "checked first");
  assert.match(js, /vectorProblem\(index\.manifest, cfg, n, buf\.byteLength\)/, "and the size once read");
  assert.match(js, /"keyword search only: " \+ why/);
  assert.equal((js.match(/await loadVectors\(\)/g) || []).length, 1, "the vectors and model load once, at page load");
  const add = js.slice(js.indexOf('$("add").onchange'), js.indexOf("// ---- ask"));
  assert.ok(add.includes("await load();") && !add.includes("loadVectors"), "adding a PDF re-indexes without reloading the model");
  assert.match(js, /search\(ix, q, \{maxChars: sourceBudget\(ctx, q\), qvec: await questionVector\(q\)\}\)/);
});

// ---------------------------------------------------------------- hybrid ranking
const unit = v => { const n = Math.hypot(...v); return v.map(x => x / n); };
const CH = [
  {f: "a.pdf", p: 1, s: "Boiling", t: "Boil drinking water for one minute to make it safe."},
  {f: "a.pdf", p: 2, s: "Storage", t: "Store water in clean containers with tight lids."},
  {f: "b.pdf", p: 7, s: "Disinfection", t: "Add unscented household chlorine to the container and wait thirty minutes."},
];
const VEC = Float32Array.from([unit([1, 0.2, 0]), unit([0, 1, 0]), unit([0.9, 0, 0.5])].flat());
await test("hybrid: a passage found by meaning only is fused into the results", async () => {
  const ix = R.createIndex(CH.map(c => ({...c})), {vectors: VEC, dim: 3}), q = "boiling instructions";
  const kw = R.search(R.createIndex(CH.map(c => ({...c}))), q).map(h => h.f + h.p);
  assert.ok(!kw.includes("b.pdf7"), "keyword search alone misses the chlorine passage: " + kw);
  const qv = Float32Array.from(unit([1, 0, 0.3]));
  assert.deepEqual(R.denseRank(ix, qv).map(([, c]) => c.f + c.p), ["b.pdf7", "a.pdf1", "a.pdf2"]);
  const hits = R.search(ix, q, {qvec: qv}).map(h => h.f + h.p);
  assert.ok(hits.includes("b.pdf7") && hits[0] === "a.pdf1", "both rankings agree on a.pdf p1; b.pdf p7 joins: " + hits);
  assert.deepEqual(R.search(ix, q).map(h => h.f + h.p), kw, "no question vector: the keyword ranking, unchanged");
  assert.equal(R.search(ix, q, {qvec: qv})[0].s, "Boiling", "the section travels with the source");
  const Q = await imp("www/docs/quote.js");
  assert.equal(Q.where(R.search(ix, q, {qvec: qv})[0]), 'page 1, section "Boiling"', "and into the citation");
  assert.equal(Q.where({f: "x.pdf", p: 3, t: "t"}), "page 3", "a passage without a section");
});
await test("hybrid: passages added in this browser (no vectors) still rank by keyword", () => {
  const extra = {f: "mine.pdf", p: 1, t: "Chlorine tablets for drinking water: follow the packet.", blob: "blob:x"};
  const ix = R.createIndex([...CH, extra].map(c => ({...c})), {vectors: VEC, dim: 3});
  assert.equal(R.denseRank(ix, Float32Array.from([1, 0, 0])).length, 3, "only the built-in passages have vectors");
  assert.ok(R.search(ix, "chlorine tablets drinking water", {qvec: Float32Array.from([0, 1, 0])}).some(h => h.f === "mine.pdf"));
});

// ---------------------------------------------------------------- embed_index.mjs
function kitDocs(files = {}){
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "embed-")), e = path.join(d, "embed");
  fs.mkdirSync(e, {recursive: true}); fs.writeFileSync(path.join(e, "embedding.json"), JSON.stringify(CFG));
  for (const [rel, body] of Object.entries(files)){ fs.mkdirSync(path.dirname(path.join(e, rel)), {recursive: true}); fs.writeFileSync(path.join(e, rel), body); }
  fs.writeFileSync(path.join(d, "chunks.json"), JSON.stringify(CH));
  return d;
}
const embedRun = d => spawnSync(process.execPath, [path.join(ROOT, "tools/embed_index.mjs"), "--docs", d, "--chunks", path.join(d, "chunks.json")], {encoding: "utf8"});
await test("embed_index: exit 3 without the model files; refuses a model file that is not the pinned one", async () => {
  let d = kitDocs(), r = embedRun(d);
  assert.equal(r.status, 3, r.stderr); assert.match(r.stderr, /model files not found/); assert.ok(!fs.existsSync(path.join(d, "vectors.bin")));
  d = kitDocs(Object.fromEntries(Object.entries(CFG.files).filter(([k]) => k !== "wasm_dir").map(([, f]) => [f, "not the model"])));
  r = embedRun(d);
  assert.equal(r.status, 1); assert.match(r.stderr, /model_quantized\.onnx: sha256 [0-9a-f]{64}, embedding.json says 6c9c6101/);
  assert.ok(!fs.existsSync(path.join(d, "vectors.bin")), "nothing embedded");
  const index = {chunks: CH, manifest: manifest({revision: "0".repeat(40)})};
  fs.writeFileSync(path.join(d, "vectors.bin"), Buffer.from(VEC.buffer));
  assert.match((await K.openKit(d, index)).problem, /revision differ/, "the eval refuses what the page refuses");
  assert.match((await K.openKit(kitDocs(), index)).problem, /files are missing/);
});

// ---------------------------------------------------------------- the real model (a built kit)
const DOCS = process.env.EMBED_DOCS || path.join(ROOT, "www/docs");
if (K.missingFiles(DOCS, CFG).length) console.log(`skip real-model check (no model files in ${DOCS}; set EMBED_DOCS=<kit>/www/docs)`);
else await test("real model: normalized, deterministic, and a paraphrase ranks first", async () => {
  K.checkFiles(DOCS, CFG);
  const m = await K.embedder(DOCS, CFG), texts = CH.map(E.passageText), vs = [];
  for (const t of texts) vs.push(await m.embed(t));
  const q = await m.query("What kills germs in water?"), q2 = await m.query("What kills germs in water?");
  assert.equal(q.length, CFG.dim); assert.ok(Math.abs(Math.hypot(...q) - 1) < 1e-4);
  assert.deepEqual(Array.from(q), Array.from(q2), "the same question, the same vector");
  const ix = R.createIndex(CH.map(c => ({...c})), {vectors: Float32Array.from(vs.flatMap(v => [...v])), dim: CFG.dim});
  assert.equal(R.denseRank(ix, q)[0][1].s, "Boiling");
  assert.equal(R.denseRank(ix, await m.query("How much bleach do I put in a water container?"))[0][1].s, "Disinfection");
});

process.exit(failed);
