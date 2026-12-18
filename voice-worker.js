// Narrately voice worker.
// Downloads a Piper voice once, keeps it on the device, and turns text into real audio.
// It runs off the main thread so the page never freezes while speech is being made.
importScripts("vendor/ort.wasm.min.js", "vendor/phonemizer.js");

ort.env.wasm.numThreads = 1; // GitHub Pages can't send the headers threads need
ort.env.wasm.wasmPaths = new URL("vendor/", self.location.href).href;

const HOST = "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_GB/";
const PART = 2 * 1024 * 1024;

// ---- Voice files live in IndexedDB, saved in parts so a dropped download can resume ----
let dbp = null;
function db() {
  dbp ??= new Promise((ok, no) => {
    const r = indexedDB.open("narrately-voices", 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("parts");
      r.result.createObjectStore("meta");
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  return dbp;
}
async function store(name, mode, fn) {
  const d = await db();
  return new Promise((ok, no) => {
    const tx = d.transaction(name, mode);
    const req = fn(tx.objectStore(name));
    tx.oncomplete = () => ok(req && req.result);
    tx.onerror = tx.onabort = () => no(tx.error || (req && req.error) || new Error("storage failed"));
  });
}
const getMeta = (v) => store("meta", "readonly", (s) => s.get(v));
const putMeta = (v, m) => store("meta", "readwrite", (s) => s.put(m, v));
const partRange = (v) => IDBKeyRange.bound([v, 0], [v, Infinity]);

async function removeVoice(path) {
  await store("parts", "readwrite", (s) => s.delete(partRange(path)));
  await store("meta", "readwrite", (s) => s.delete(path));
}

let aborter = null;
async function download(path) {
  let meta = (await getMeta(path)) || { parts: 0, bytes: 0, total: 0, done: false };
  if (meta.done) return meta;
  aborter = new AbortController();
  const { signal } = aborter;
  const url = HOST + path + ".onnx";
  if (!meta.config) {
    const c = await fetch(url + ".json", { signal });
    if (!c.ok) throw new Error("The voice server answered " + c.status);
    meta.config = await c.json();
  }
  let res = null;
  if (meta.bytes) {
    res = await fetch(url, { signal, headers: { Range: `bytes=${meta.bytes}-` } }).catch((e) => {
      if (signal.aborted) throw e;
      return null;
    });
    if (!res || res.status !== 206) {
      // Can't resume here, so start again cleanly.
      if (res && res.body) res.body.cancel().catch(() => {});
      res = null;
      await store("parts", "readwrite", (s) => s.delete(partRange(path)));
      meta = { ...meta, parts: 0, bytes: 0 };
    }
  }
  if (!res) {
    res = await fetch(url, { signal });
    if (!res.ok) throw new Error("The voice server answered " + res.status);
    meta.total = Number(res.headers.get("content-length")) || 63201294;
  }
  const reader = res.body.getReader();
  let held = [], size = 0;
  const flush = async () => {
    if (!size) return;
    const bytes = await new Blob(held).arrayBuffer(); // plain bytes: Safari won't store Blobs in private tabs
    await store("parts", "readwrite", (s) => s.put(bytes, [path, meta.parts]));
    meta.parts++;
    meta.bytes += size;
    held = [];
    size = 0;
    await putMeta(path, meta);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      held.push(value);
      size += value.length;
      if (size >= PART) await flush();
      postMessage({ type: "progress", path, loaded: meta.bytes + size, total: meta.total });
    }
  } catch (e) {
    await flush().catch(() => {});
    throw e;
  }
  await flush();
  if (meta.total && meta.bytes < meta.total) throw new Error("The download was cut short");
  meta.done = true;
  await putMeta(path, meta);
  return meta;
}

// ---- Speech ----
let session = null, config = null, loaded = "";
async function load(path) {
  if (loaded === path) return;
  const meta = await download(path);
  const parts = await store("parts", "readonly", (s) => s.getAll(partRange(path)));
  const bytes = await new Blob(parts).arrayBuffer();
  if (session) await session.release().catch(() => {});
  session = null;
  loaded = "";
  try {
    session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"], enableMemPattern: false });
  } catch (e) {
    // A damaged file would fail forever, so drop it and let the next try fetch it fresh.
    if (/protobuf|parse|invalid/i.test(e.message || "")) await removeVoice(path);
    throw e;
  }
  config = meta.config;
  loaded = path;
}

function sentences(text) {
  const out = [];
  // "Dr. Ade" is not the end of a sentence.
  text = text.replace(/\b(Dr|Mr|Mrs|Ms|Prof|Engr|St|vs|Fig|No|Vol)\.(?=\s)/g, "$1");
  for (const s of text.split(/(?<=[.!?…]["'”’)\]]*)\s+/)) {
    let rest = s.trim();
    while (rest.length > 320) {
      let cut = rest.lastIndexOf(",", 300);
      if (cut < 80) cut = rest.lastIndexOf(" ", 300);
      if (cut < 80) cut = 300;
      out.push(rest.slice(0, cut + 1));
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) out.push(rest);
  }
  return out;
}

// eSpeak drops punctuation, but the voice needs it for pauses and intonation, so keep it alongside.
async function phonemes(sentence) {
  const text = sentence
    .normalize("NFC")
    .replace(/[“”"()\[\]{}*_#|<>~^`]/g, " ")
    .replace(/[‘’]/g, "'")
    .replace(/₦\s?([\d,.]*\d)/g, "$1 naira")
    .replace(/(\d),(?=\d{3}\b)/g, "$1")
    .replace(/\s[–—-]+\s|—/g, ", ")
    .replace(/…/g, ".");
  let out = "";
  for (const piece of text.split(/([,;:!?.]+(?=\s|$))/)) {
    if (/^[,;:!?.]+$/.test(piece)) out = out.trimEnd() + piece[0] + " ";
    else if (/[\p{L}\p{N}]/u.test(piece)) out += (await Phonemizer.phonemize(piece.trim(), config.espeak.voice)).join(" ") + " ";
  }
  return out.trim().normalize("NFD");
}

async function say(sentence) {
  const ph = await phonemes(sentence);
  if (!/\p{L}/u.test(ph)) return null;
  const map = config.phoneme_id_map;
  const ids = [...map["^"], ...map["_"]];
  for (const c of ph) if (map[c]) ids.push(...map[c], ...map["_"]);
  ids.push(...map["$"]);
  const { noise_scale, length_scale, noise_w } = config.inference;
  const feeds = {
    input: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new ort.Tensor("int64", BigInt64Array.of(BigInt(ids.length)), [1]),
    scales: new ort.Tensor("float32", Float32Array.of(noise_scale, length_scale, noise_w), [3]),
  };
  if (session.inputNames.includes("sid")) feeds.sid = new ort.Tensor("int64", BigInt64Array.of(0n), [1]);
  const res = await session.run(feeds);
  return res[session.outputNames[0]].data;
}

async function synth(text) {
  const rate = config.audio.sample_rate;
  const pieces = [];
  let n = 0;
  const gap = Math.round(rate * 0.22);
  for (const s of sentences(text)) {
    const a = await say(s);
    if (!a) continue;
    pieces.push(a);
    n += a.length + gap;
  }
  if (/\n$/.test(text)) n += Math.round(rate * 0.3); // a longer breath between paragraphs
  const pcm = new Int16Array(n || gap);
  let at = 0;
  for (const a of pieces) {
    for (let i = 0; i < a.length; i++) pcm[at + i] = Math.max(-1, Math.min(1, a[i])) * 32767;
    at += a.length + gap;
  }
  return { pcm, rate };
}

// Loading and speaking happen one at a time; newer synth requests replace ones that are still waiting.
let chain = Promise.resolve();
let epoch = 0;
onmessage = ({ data: m }) => {
  if (m.type === "cancelDownload") return aborter && aborter.abort();
  if (m.type === "epoch") return void (epoch = m.epoch);
  chain = chain.then(async () => {
    try {
      if (m.type === "list") {
        const metas = {};
        for (const p of m.paths) {
          const x = await getMeta(p);
          metas[p] = x ? { done: x.done, loaded: x.bytes, total: x.total } : null;
        }
        postMessage({ type: "list", id: m.id, metas });
      } else if (m.type === "load") {
        await load(m.path);
        postMessage({ type: "reply", id: m.id });
      } else if (m.type === "remove") {
        if (loaded === m.path && session) {
          await session.release().catch(() => {});
          session = null;
          loaded = "";
        }
        await removeVoice(m.path);
        postMessage({ type: "reply", id: m.id });
      } else if (m.type === "synth") {
        if (m.epoch !== epoch) return;
        const { pcm, rate } = await synth(m.text);
        postMessage({ type: "audio", epoch: m.epoch, i: m.i, pcm, rate }, [pcm.buffer]);
      }
    } catch (e) {
      const cancelled = e && e.name === "AbortError";
      postMessage({ type: "error", id: m.id, epoch: m.epoch, i: m.i, cancelled, message: (e && e.message) || String(e) });
    }
  });
};
