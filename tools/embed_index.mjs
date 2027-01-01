#!/usr/bin/env node
// Build time: embed every passage of the manuals index with the kit's fixed embedding model, using the page's own
// code (www/docs/embed.js) and the model files in the kit. Called by tools/build_index.py; node 22.12+ (build_index.py checks), no npm packages.
//
//   node tools/embed_index.mjs --docs <kit>/www/docs --chunks chunks.json
//
// Writes <docs>/vectors.bin (float32, little-endian, one row of `dim` per passage, in index order) and prints
// {"embedding": {...}, "vectors": {...}} for the index manifest. Exit 3: the model files are not there (a plain
// checkout; a kit build downloads them). Exit 1: a model file does not match embedding.json's sha256.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const E = await import(pathToFileURL(path.join(ROOT, "www/docs/embed.js")).href);
const read = async u => { const b = fs.readFileSync(fileURLToPath(u)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); };
const sha = f => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");

export const config = docs => JSON.parse(fs.readFileSync(path.join(docs, "embed", "embedding.json"), "utf8"));
export function missingFiles(docs, cfg){
  return Object.entries(cfg.files).filter(([k]) => k !== "wasm_dir").map(([, f]) => path.join(docs, "embed", f)).filter(f => !fs.existsSync(f));
}
export function checkFiles(docs, cfg){
  for (const [k, want] of [["model", cfg.model_sha256], ["tokenizer", cfg.tokenizer_sha256]]){
    const got = sha(path.join(docs, "embed", cfg.files[k]));
    if (got !== want) throw new Error(`${cfg.files[k]}: sha256 ${got}, embedding.json says ${want}`);
  }
}
export const embedder = (docs, cfg) => E.loadEmbedder(cfg, pathToFileURL(path.join(docs, "embed") + "/").href, read);

// The eval (tools/llm_eval.mjs): a built kit's vectors and the query embedder, or {problem} when the page would
// refuse them (no vectors, another model, wrong size).
export async function openKit(docs, index){
  if (!fs.existsSync(path.join(docs, "embed", "embedding.json"))) return {problem: "the kit has no embedding model"};
  const cfg = config(docs), vf = path.join(docs, "vectors.bin");
  if (missingFiles(docs, cfg).length) return {problem: "the embedding model files are missing"};
  const n = index.chunks.length, bytes = fs.existsSync(vf) ? fs.statSync(vf).size : null;
  const problem = E.vectorProblem(index.manifest, cfg, n, bytes);
  if (problem) return {problem};
  const b = fs.readFileSync(vf);
  return {cfg, vectors: new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4), embedder: await embedder(docs, cfg)};
}

async function main(argv){
  const arg = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const docs = path.resolve(arg("--docs") || path.join(ROOT, "www/docs")), chunksFile = arg("--chunks");
  if (!chunksFile) throw new Error("usage: embed_index.mjs --docs <www/docs> --chunks <chunks.json>");
  const cfg = config(docs), missing = missingFiles(docs, cfg);
  if (missing.length){ console.error("note: embedding model files not found: " + missing.map(f => path.relative(docs, f)).join(", ")); return 3; }
  checkFiles(docs, cfg);
  const chunks = JSON.parse(fs.readFileSync(chunksFile, "utf8"));
  const t0 = Date.now(), m = await embedder(docs, cfg), out = new Float32Array(chunks.length * cfg.dim);
  for (let i = 0; i < chunks.length; i++){
    out.set(await m.embed(E.passageText(chunks[i])), i * cfg.dim);
    if ((i + 1) % 250 === 0) console.error(`embedded ${i + 1}/${chunks.length}`);
  }
  const buf = Buffer.from(out.buffer);
  fs.writeFileSync(path.join(docs, "vectors.bin"), buf);
  const res = {embedding: {...E.identity(cfg), onnx: cfg.onnx, runtime: cfg.runtime},
               vectors: {file: "vectors.bin", count: chunks.length, dim: cfg.dim, dtype: "float32",
                         sha256: crypto.createHash("sha256").update(buf).digest("hex")}};
  console.error(`embedded ${chunks.length} passages with ${cfg.name} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  process.stdout.write(JSON.stringify(res));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error("embed_index: " + (e.message || e)); process.exit(1); });
