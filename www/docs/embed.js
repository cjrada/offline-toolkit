// The kit's fixed embedding model (embed/embedding.json), the same code in the page and at build time:
// tools/embed_index.mjs embeds every passage with it under node, Ask the Manuals embeds each question with it in the
// browser. Only the LLM is swappable; this model is not, so the index's manifest must name exactly this model.
//
// Runs on onnxruntime-web (wasm, one thread) with the Hugging Face tokenizer; no network: every file comes from the kit.

// What identifies the vectors: a change to any of these makes an index's vectors unusable.
export const IDENTITY = ["name", "revision", "model_sha256", "tokenizer_sha256", "dim", "pooling", "normalize", "max_tokens", "query_prefix"];
export const identity = cfg => Object.fromEntries(IDENTITY.map(k => [k, cfg[k] ?? null]));

// The text embedded for a passage: its section heading (PDF chunks) and its text. Kit notes carry the heading in t.
export const passageText = c => (c.s && !c.t.startsWith(c.s) ? c.s + "\n" : "") + c.t;

// Why an index's vectors must not be used with the shipped model (cfg), or null when they may.
// manifest: DOCS_INDEX.manifest; n: number of built-in passages; bytes: size of vectors.bin once read (optional).
export function vectorProblem(manifest, cfg, n, bytes){
  if (!manifest || !manifest.vectors || !manifest.embedding) return "this index has no vectors";
  if (!cfg) return "the kit has no embedding model";
  const want = identity(cfg), got = identity(manifest.embedding);
  const diff = IDENTITY.filter(k => JSON.stringify(want[k]) !== JSON.stringify(got[k]));
  if (diff.length) return `the index was embedded with ${got.name}@${String(got.revision).slice(0, 12)}, not the kit's ` +
    `${want.name}@${String(want.revision).slice(0, 12)} (${diff.join(", ")} ${diff.length > 1 ? "differ" : "differs"})`;
  if (manifest.vectors.dim !== cfg.dim || manifest.vectors.count !== n)
    return `the index has ${manifest.vectors.count} vectors of ${manifest.vectors.dim}, for ${n} passages of ${cfg.dim}`;
  if (bytes != null && bytes !== n * cfg.dim * 4) return `vectors.bin is ${bytes} bytes, not ${n * cfg.dim * 4}`;
  return null;
}

// -> {embed(text) -> Float32Array, query(text) -> Float32Array}. base: URL of the embed/ folder (ends with "/");
// read(url) -> ArrayBuffer (the page: fetch; node: a file reader).
export async function loadEmbedder(cfg, base, read = async u => (await fetch(u)).arrayBuffer()){
  const at = rel => new URL(rel, base).href;
  const json = async rel => JSON.parse(new TextDecoder().decode(await read(at(rel))));
  const [{Tokenizer}, ort] = await Promise.all([import(at(cfg.files.tokenizers)), import(at(cfg.files.ort))]);
  ort.env.wasm.numThreads = 1;              // threads need cross-origin isolation; one thread is also deterministic
  ort.env.wasm.wasmPaths = at(cfg.files.wasm_dir);
  const tok = new Tokenizer(await json(cfg.files.tokenizer), await json(cfg.files.tokenizer_config));
  const session = await ort.InferenceSession.create(new Uint8Array(await read(at(cfg.files.model))));
  const out = session.outputNames[0];
  async function embed(text){
    let ids = tok.encode(String(text)).ids;
    if (ids.length > cfg.max_tokens) ids = [...ids.slice(0, cfg.max_tokens - 1), ids[ids.length - 1]];   // keep [SEP]
    const t = a => new ort.Tensor("int64", BigInt64Array.from(a, BigInt), [1, ids.length]);
    const feeds = {input_ids: t(ids), attention_mask: t(ids.map(() => 1))};
    if (session.inputNames.includes("token_type_ids")) feeds.token_type_ids = t(ids.map(() => 0));
    const h = (await session.run(feeds))[out], d = h.dims[2];
    const v = cfg.pooling === "cls" ? Float32Array.from(h.data.subarray(0, d))
      : Float32Array.from({length: d}, (_, j) => { let s = 0; for (let i = 0; i < ids.length; i++) s += h.data[i * d + j]; return s / ids.length; });
    if (cfg.normalize){ let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; for (let j = 0; j < d; j++) v[j] /= n; }
    return v;
  }
  return {embed, query: q => embed(cfg.query_prefix + q)};
}
