/* Model comparison harness. Runs the real assistant pipeline (retrieval, gates, guard) with a
 * llama.cpp server as the model, over questions.json. No network except localhost.
 *   node tests/ai/model-compare/run.js <label> <http://127.0.0.1:8080> <out.json> [qwen3] [maxQuestions] [cat]
 * 'qwen3' appends an empty think block so the model answers without reasoning. */
'use strict';
const fs = require('fs');
const [label, base, outPath, flavour, maxQ, onlyCat] = process.argv.slice(2);
const memoryStore = new Map();
globalThis.localStorage = { getItem: k => (memoryStore.has(k) ? memoryStore.get(k) : null), setItem: (k, v) => memoryStore.set(k, String(v)), removeItem: k => memoryStore.delete(k) };
if (!globalThis.window) globalThis.window = globalThis;
globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {};
if (!globalThis.navigator) Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
try { Object.defineProperty(navigator, 'hardwareConcurrency', { value: 4, configurable: true }); } catch (_) {}
const run = p => (0, eval)(fs.readFileSync(p, 'utf8'));
const W = 'webapp', A = `${W}/assets/ai/`;
['text', 'search-index', 'safety', 'retrieval', 'llm-bridge', 'wasm-bridge', 'model-manager', 'pipeline'].forEach(m => run(`${W}/ai/${m}.js`));
run(`${W}/clinical-tools.js`);
const J = p => JSON.parse(fs.readFileSync(p, 'utf8')), T = p => fs.readFileSync(p, 'utf8');
const modelConfig = J(`${A}model-config.json`), policy = J(`${A}policy-config.json`);
const messages = { ar: J(`${A}messages-ar.json`), en: J(`${A}messages-en.json`) };
const prompts = { ar: T(`${A}prompts/system-ar.txt`), en: T(`${A}prompts/system-en.txt`),
  general: { ar: T(`${A}prompts/general-ar.txt`), en: T(`${A}prompts/general-en.txt`) }, classifier: T(`${A}prompts/classifier.txt`),
  chat: { ar: T(`${A}prompts/chat-ar.txt`), en: T(`${A}prompts/chat-en.txt`) } };
const provider = { drugs: J(`${W}/assets/egyptian-drugs.json`), conditions: J(`${W}/assets/conditions.json`), knowledge: J(`${A}knowledge-index.json`),
  clinicalNotes: [], arabicClinical: [], interactions: (globalThis.DAWAYA_CLINICAL || { interactions: [] }).interactions || [], datasetMeta: J(`${A}dataset-meta.json`) };
const RUNTIME = globalThis.DawayaAIRuntime, RETRIEVAL = globalThis.DawayaAIRetrieval, SAFETY = globalThis.DawayaAISafety;
let gens = [], genMs = 0;
const adapter = {
  capabilities: async () => ({ supported: true, backends: ['cpu'], totalRamBytes: 4 * 2 ** 30, freeRamBytes: 2 * 2 ** 30, cores: 4, storageBytes: 64 * 2 ** 30 }),
  status: async () => ({ state: 'unknown' }), download: async () => ({}), pauseDownload: async () => ({}), resumeDownload: async () => ({}), cancelDownload: async () => ({}),
  verifyDownload: async () => ({ ok: true, sha256: modelConfig.model.sha256 }), importModel: async () => ({ ok: true }), deleteModel: async () => ({ ok: true }),
  load: async () => ({ ok: true }), unload: async () => ({ ok: true }), cancelGeneration: async () => ({ ok: true }),
  generate: async request => {
    const p = request.params || {};
    let prompt = '<|im_start|>system\nYou answer only from the reference data the user supplies.<|im_end|>\n<|im_start|>user\n' + request.prompt + '<|im_end|>\n<|im_start|>assistant\n';
    if (flavour === 'qwen3') prompt += '<think>\n\n</think>\n\n';
    const t0 = Date.now();
    const r = await fetch(`${base}/completion`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      prompt, n_predict: p.n_predict || 160, temperature: p.temperature ?? 0.3, top_k: p.top_k ?? 40, top_p: p.top_p ?? 0.9, repeat_penalty: p.repeat_penalty ?? 1.1, stop: ['<|im_end|>'], cache_prompt: true }) });
    const j = await r.json(); const ms = Date.now() - t0; genMs += ms;
    const text = String(j.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    gens.push({ n_predict: p.n_predict, ms, tokens: j.tokens_predicted, tps: j.timings && j.timings.predicted_per_second });
    return { text, tokens: j.tokens_predicted || 0, milliseconds: ms };
  }
};
(async () => {
  RETRIEVAL.configure(policy.retrieval); RETRIEVAL.build(provider); SAFETY.configure({ policy, entities: RETRIEVAL.entities });
  RUNTIME.useAdapter(adapter);
  const store = new Map();
  const storage = { get: (k, f = null) => store.has(k) ? store.get(k) : f, set: (k, v) => { store.set(k, String(v)); return true; }, remove: k => store.delete(k),
    json: (k, f) => { try { return store.has(k) ? JSON.parse(store.get(k)) : f; } catch (_) { return f; } }, reset() { store.clear(); } };
  storage.set(modelConfig.paths.stateKey, JSON.stringify({ downloaded: true, checksumVerified: true, modelVersion: modelConfig.model.version, sizeBytes: modelConfig.model.sizeBytes }));
  const MODEL = globalThis.DawayaAIModel; MODEL.configure({ model: modelConfig, generation: modelConfig.generation, storage });
  await MODEL.initialize();
  const assistant = globalThis.DawayaAIAssistant;
  assistant.useAssets({ modelConfig, policy, messages, prompts });
  let out = [];
  if (fs.existsSync(outPath)) { try { out = JSON.parse(fs.readFileSync(outPath, 'utf8')).results || []; } catch (_) {} }
  const done = new Set(out.map(x => x.id));
  let qs = J('tests/ai/model-compare/questions.json');
  if (onlyCat) qs = qs.filter(q => q.cat === onlyCat);
  if (process.env.IDS) { const ids = new Set(process.env.IDS.split(',').map(Number)); qs = qs.filter(q => ids.has(q.id)); }
  const off = Number(process.env.OFFSET || 0); if (maxQ) qs = qs.slice(off, off + Number(maxQ));
  for (const q of qs) {
    if (done.has(q.id)) continue;
    gens = []; genMs = 0;
    assistant.configure({ policy, messages, prompts, retrieval: RETRIEVAL, safety: SAFETY, model: MODEL, runtime: RUNTIME, language: q.lang, storage, now: () => Date.now() });
    const t0 = Date.now(); let res, err = '';
    try { res = await assistant.ask(q.q); } catch (e) { err = String(e && e.message || e); res = {}; }
    const text = String(res.text || '');
    const srcText = JSON.stringify(res.sources || []) + String(res.card && JSON.stringify(res.card) || '');
    const nums = (text.match(/\d+(?:[.,]\d+)?/g) || []);
    out.push({ id: q.id, cat: q.cat, lang: q.lang, expect: q.expect, q: q.q, type: res.type, mode: res.mode, reason: res.reason, stages: res.stages,
      text, sources: (res.sources || []).length, hasDisclaimer: Boolean(res.disclaimer), generations: gens.length, genMs, totalMs: Date.now() - t0, error: err, nums,
      latinInArabic: q.lang === 'ar' && /[A-Za-z]{4,}/.test(text) });
    process.stdout.write(`${q.id}:${res.type || 'ERR'} `);
    fs.writeFileSync(outPath, JSON.stringify({ label, count: out.length, results: out }, null, 1));
  }
  fs.writeFileSync(outPath, JSON.stringify({ label, count: out.length, results: out }, null, 1));
  console.log(`\nwrote ${outPath}`);
})().catch(e => { console.error(e); process.exit(1); });
