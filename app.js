"use strict";
const $ = (id) => document.getElementById(id);
const MOBILE = matchMedia("(pointer: coarse)").matches;
// iPads call themselves Macs, so check for touch as well.
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1);
const DEVICE = MOBILE ? "phone" : "computer";
const keep = {
  get(k, d = null) { try { return localStorage.getItem(k) ?? d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} },
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const icon = (n) => `<svg><use href="#i-${n}" /></svg>`;
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
// A short record of what the sound did, for bug reports. It never includes anything from a document.
const soundLog = [];
function trace(...a) {
  soundLog.push(Math.round(performance.now()) / 1000 + "s " + a.join(" ") + (document.hidden ? " (in background)" : ""));
  if (soundLog.length > 80) soundLog.shift();
}
const setStatus = (m) => ($("status").textContent = m);

// ---------------------------------------------------------------- Theme
const darkMq = matchMedia("(prefers-color-scheme: dark)");
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  keep.set("narrately_theme", t);
  document.querySelectorAll("[data-theme-set]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.themeSet === t));
  const dark = t === "dark" || (t === "system" && darkMq.matches);
  document.querySelector('meta[name="theme-color"]').content = dark ? "#0a271d" : "#fafdfb";
}
document.querySelectorAll("[data-theme-set]").forEach((b) => b.addEventListener("click", () => applyTheme(b.dataset.themeSet)));
darkMq.addEventListener("change", () => applyTheme(document.documentElement.dataset.theme));
applyTheme(keep.get("narrately_theme", "system"));

// ---------------------------------------------------------------- Books on this device (IndexedDB)
// Each record: { id, owner, title, chunks, idx, addedAt, openedAt, dirty }
// owner is "guest" or a user id. dirty means the account doesn't have the latest version yet.
let dbp = null;
function db() {
  dbp ??= new Promise((ok, no) => {
    const r = indexedDB.open("narrately", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("books", { keyPath: "id" });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  return dbp;
}
async function books(mode, fn) {
  const d = await db();
  return new Promise((ok, no) => {
    const tx = d.transaction("books", mode);
    const q = fn(tx.objectStore("books"));
    tx.oncomplete = () => ok(q && q.result);
    tx.onerror = tx.onabort = () => no(tx.error || new Error("storage is full"));
  });
}
const putLocal = (b) => books("readwrite", (s) => s.put(b));
const dropLocal = (id) => books("readwrite", (s) => s.delete(id));

let LIB = {};
let me = null;
// With an expired sign-in and no internet, keep working in that person's library until they're back online.
const owner = () => (me ? me.id : keep.get("narrately_owner", "guest"));
const hasAccount = () => owner() !== "guest";

async function loadLocal(who) {
  const all = await books("readonly", (s) => s.getAll()).catch(() => []);
  return Object.fromEntries(all.filter((b) => b.owner === who).map((b) => [b.id, b]));
}

// Books added before accounts existed were kept in localStorage.
async function adoptLegacyBooks() {
  if (keep.get("narrately_legacy_done")) return;
  let imported = false;
  try { imported = Object.keys(localStorage).some((k) => k.startsWith("narrately_imported_")); } catch (e) {}
  if (!imported) {
    let old = {};
    try { old = JSON.parse(keep.get("audiobook_library", "{}")); } catch (e) {}
    for (const [id, b] of Object.entries(old)) {
      if (b && Array.isArray(b.chunks) && b.chunks.length) await putLocal({ id, owner: "guest", title: b.title, chunks: b.chunks, idx: b.idx || 0, addedAt: b.addedAt || Date.now() });
    }
  }
  keep.set("narrately_legacy_done", "1");
}

// ---------------------------------------------------------------- Account (Supabase). Values live in config.js.
const CFG = window.NARRATELY_CONFIG || {};
const sb = CFG.url && window.supabase ? window.supabase.createClient(CFG.url, CFG.key) : null;

async function pushBook(b) {
  const sentIdx = b.idx || 0;
  const { error } = await sb.from("books").upsert({ id: b.id, title: b.title, chunks: b.chunks, idx: sentIdx, added_at: b.addedAt });
  if (error) return error;
  b.inCloud = true;
  b.dirty = (b.idx || 0) !== sentIdx;
  await putLocal(b).catch(() => {});
  return null;
}
let syncing = null;
function sync() {
  if (!sb || !me) return Promise.resolve();
  return (syncing ??= (async () => {
    for (const b of Object.values(LIB)) {
      if (!b.dirty || !me) continue;
      if (!b.inCloud) { await pushBook(b); continue; }
      const sent = b.idx;
      const { error } = await sb.from("books").update({ idx: sent }).eq("id", b.id);
      if (!error && b.idx === sent) { b.dirty = false; await putLocal(b).catch(() => {}); }
    }
  })().catch(() => {}).finally(() => (syncing = null)));
}
let saveTimer = null;
function savePlace(b) {
  b.dirty = hasAccount();
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flushPlace(b); }, 3000);
}
function flushPlace(b) {
  if (!b || !LIB[b.id]) return;
  putLocal(b).catch(() => {});
  sync();
}
document.addEventListener("visibilitychange", () => { if (document.hidden) flushPlace(LIB[bookId]); });
addEventListener("online", () => sync());

async function loadCloud() {
  // Titles first: text is only fetched for books this device doesn't have, to save data.
  const { data, error } = await sb.from("books").select("id,title,idx,added_at").order("added_at", { ascending: false });
  if (error) throw error;
  const uid = me.id;
  const seen = new Set(data.map((r) => r.id));
  for (const id of Object.keys(LIB)) {
    if (!seen.has(id) && LIB[id].inCloud && id !== bookId) { delete LIB[id]; await dropLocal(id); }
  }
  for (const r of data) {
    const have = LIB[r.id];
    if (have) {
      have.inCloud = true;
      if (!have.dirty && r.id !== bookId) have.idx = r.idx || 0;
      continue;
    }
    const full = await sb.from("books").select("chunks").eq("id", r.id).single();
    if (full.error || !me || me.id !== uid) continue;
    LIB[r.id] = { id: r.id, owner: uid, title: r.title, chunks: full.data.chunks || [], idx: r.idx || 0, addedAt: Number(r.added_at) || 0, inCloud: true };
    await putLocal(LIB[r.id]).catch(() => {});
    renderLibrary();
  }
}

async function onSession(session) {
  const user = session && session.user;
  if ((user && user.id) === (me && me.id)) return;
  closeBook();
  if (!user) {
    const gone = me && me.id;
    me = null;
    keep.del("narrately_owner");
    if (gone) for (const id of Object.keys(await loadLocal(gone))) await dropLocal(id);
    LIB = await loadLocal("guest");
    hasRated = false;
  } else {
    me = user;
    keep.set("narrately_owner", user.id);
    const guest = await loadLocal("guest");
    LIB = await loadLocal(user.id);
    const moved = Object.values(guest);
    for (const b of moved) {
      Object.assign(b, { owner: user.id, dirty: true, inCloud: false });
      LIB[b.id] = b;
      await putLocal(b).catch(() => {});
    }
    if ($("authSheet").open) $("authSheet").close();
    renderAll();
    try {
      await sync();
      await loadCloud();
      setStatus(moved.length ? `${moved.length === 1 ? "1 book is" : moved.length + " books are"} now in your account.` : "");
    } catch (e) {
      setStatus("Can't reach your account right now. You can still listen to everything saved here.");
    }
    sb.from("ratings").select("id").limit(1).then(({ data }) => (hasRated = !!(data && data.length)), () => {});
  }
  renderAll();
}

let signUp = false;
function setAuthMode(up) {
  signUp = up;
  $("authTitle").textContent = up ? "Create your account" : "Sign in";
  $("authSubmit").textContent = up ? "Create account" : "Sign in";
  $("authToggle").textContent = up ? "Have an account? Sign in" : "New here? Create an account";
  $("authPass").autocomplete = up ? "new-password" : "current-password";
  $("authStatus").textContent = "";
}
function openAuth() { setAuthMode(false); openSheet("authSheet"); }
$("authToggle").addEventListener("click", () => setAuthMode(!signUp));
$("authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!sb) return void ($("authStatus").textContent = "Accounts aren't connected. Check config.js.");
  const creds = { email: $("authEmail").value.trim(), password: $("authPass").value };
  $("authSubmit").disabled = true;
  $("authStatus").textContent = signUp ? "Creating your account…" : "Signing in…";
  try {
    const { data, error } = signUp ? await sb.auth.signUp(creds) : await sb.auth.signInWithPassword(creds);
    if (error) throw error;
    if (signUp && !data.session) { setAuthMode(false); $("authStatus").textContent = "Check your email to confirm your account, then sign in."; }
    else $("authPass").value = "";
  } catch (err) {
    $("authStatus").textContent = /fetch|network/i.test(err.message) ? "Can't connect. Check your internet and try again." : err.message;
  }
  $("authSubmit").disabled = false;
});
$("acctBtn").addEventListener("click", async () => {
  if (!me) return openAuth();
  stop();
  await sync();
  if (Object.values(LIB).some((b) => b.dirty) && !confirm("Some changes haven't reached your account yet, and signing out removes them from this device. Sign out anyway?")) return;
  await sb.auth.signOut({ scope: "local" });
});

// ---------------------------------------------------------------- Sheets and views
function openSheet(id) { if (!$(id).open) $(id).showModal(); }
document.querySelectorAll("dialog").forEach((d) => d.addEventListener("click", (e) => {
  if (e.target !== d) return;
  const r = d.getBoundingClientRect();
  if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right) d.close();
}));

let view = "library", settingsFrom = "library";
function render(v) {
  view = v;
  for (const n of ["library", "player", "settings"]) $(n + "View").hidden = n !== v;
  if (v === "library") renderLibrary();
  renderMini();
  scrollTo(0, 0);
}
// Views go through browser history so the phone's back button works inside the app.
function go(v) {
  if (v === view) return;
  if (v === "library") { if (history.state && history.state.v) return void history.go(-(history.state.n || 1)); return render(v); }
  history.pushState({ v, n: ((history.state && history.state.n) || 0) + 1 }, "");
  render(v);
}
addEventListener("popstate", (e) => {
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  const v = (e.state && e.state.v) || "library";
  render(v === "player" && !book() ? "library" : v);
});
history.replaceState(null, "");
$("openSettings").addEventListener("click", () => go("settings"));
$("settingsBack").addEventListener("click", () => history.back());
$("backBtn").addEventListener("click", () => history.back());
$("miniOpen").addEventListener("click", () => go("player"));

// ---------------------------------------------------------------- The shape of a book
// Bars come from the text itself (how long the words run at each point), so every book looks different.
function shape(chunks, n) {
  const raw = [];
  for (let k = 0; k < n; k++) {
    const p = ((k + 0.5) / n) * chunks.length;
    const c = chunks[Math.floor(p)] || "";
    const at = Math.floor((p % 1) * Math.max(0, c.length - 24));
    const w = c.slice(at, at + 24).split(/\s+/).filter(Boolean);
    raw.push(w.length ? w.join("").length / w.length : 3);
  }
  // Rank rather than raw size, so one very long word doesn't flatten everything else.
  const order = raw.map((v, i) => i).sort((a, b) => raw[a] - raw[b]);
  const out = [];
  order.forEach((i, at) => (out[i] = 0.24 + 0.76 * (at / (n - 1 || 1)) ** 1.5));
  return out;
}
function bars(heights, done, gap = 0.45) {
  const n = heights.length, w = 10, step = w * (1 + gap), W = n * step - w * gap;
  return heights.map((h, i) => `<rect class="${i / n < done ? "on" : "off"}" x="${((i * step) / W) * 100}%" y="${50 - h * 50}%" width="${(w / W) * 100}%" height="${h * 100}%" rx="2.5"/>`).join("");
}
const progress = (b) => (b.chunks.length > 1 ? (b.idx || 0) / (b.chunks.length - 1) : 0);
const COVERS = [["#0e4b37", "#ffb0d3"], ["#ffb0d3", "#0b2c21"], ["#f4bd3a", "#0b2c21"], ["#d93c2b", "#ffffff"], ["#b8a8f5", "#0b2c21"], ["#2b4fc7", "#ffffff"], ["#9fd6ea", "#0b2c21"]];
function coverIndex(b) {
  let h = 0;
  for (const c of b.id + b.title) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
  return h % COVERS.length;
}

// ---------------------------------------------------------------- Time estimates
let cps = 14.5; // characters per second at 1x; corrected once real audio has been made
const chars = (b) => (b.n ??= b.chunks.reduce((a, c) => a + c.length, 0));
function words(sec) {
  const m = Math.round(sec / 60);
  if (m < 1) return "less than a minute";
  const h = Math.floor(m / 60), r = m % 60;
  return [h && `${h} hr`, r && `${r} min`].filter(Boolean).join(" ");
}
function clock(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

// ---------------------------------------------------------------- Library
function renderLibrary() {
  const list = Object.values(LIB).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  $("emptyState").hidden = list.length > 0;
  $("shelf").hidden = !list.length;
  $("emptySignIn").parentElement.hidden = !!me;
  const last = list.filter((b) => b.openedAt).sort((a, b) => b.openedAt - a.openedAt)[0];
  $("continueSlot").innerHTML = "";
  if (last && progress(last) < 1) {
    const left = (chars(last) * (1 - progress(last))) / cps / rate;
    const el = document.createElement("section");
    el.className = "continue";
    el.innerHTML = `<h2><button>${esc(last.title)}</button></h2><p>${words(left)} left</p><button class="playBtn" aria-label="Continue ${esc(last.title)}">${icon(playing && last.id === bookId ? "pause" : "play")}</button><svg class="bars" aria-hidden="true">${bars(shape(last.chunks, innerWidth > 800 ? 90 : 44), progress(last))}</svg>`;
    el.addEventListener("click", (e) => {
      const play = e.target.closest(".playBtn");
      openBook(last.id);
      if (play) toggle();
    });
    $("continueSlot").append(el);
  }
  if (me && !hasRated && Number(keep.get("narrately_heard", "0")) >= 40 && !keep.get("narrately_asked")) {
    const ask = document.createElement("p");
    ask.className = "notice";
    ask.innerHTML = 'You\'ve listened to quite a bit now. <button class="link">Rate Narrately</button> <button class="link">Not now</button>';
    ask.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      keep.set("narrately_asked", "1");
      ask.remove();
      if (b.textContent.startsWith("Rate")) { go("settings"); $("feedbackGroup").scrollIntoView(); }
    });
    $("continueSlot").append(ask);
  }
  $("libraryGrid").innerHTML = "";
  let before = -1, above = -1;
  for (const b of list) {
    let k = coverIndex(b);
    while (k === before || k === above) k = (k + 1) % COVERS.length; // neighbours never match
    above = before;
    before = k;
    const [bg, fg] = COVERS[k];
    const pct = Math.round(progress(b) * 100);
    const t = document.createElement("div");
    t.className = "tile";
    t.innerHTML = `<button class="cover" style="background:${bg};color:${fg}"><span>${esc(b.title)}</span><svg class="bars" aria-hidden="true">${bars(shape(b.chunks, 15), pct === 100 ? 1 : progress(b))}</svg></button>
      <div class="tileFoot"><span>${pct === 0 ? words(chars(b) / cps / rate) : pct === 100 ? "Finished" : pct + "% heard"}</span><button aria-label="Remove ${esc(b.title)}">${icon("close")}</button></div>`;
    t.querySelector(".cover").addEventListener("click", () => openBook(b.id));
    t.querySelector(".tileFoot button").addEventListener("click", () => removeBook(b));
    $("libraryGrid").append(t);
  }
}
async function removeBook(b) {
  if (!confirm(`Remove "${b.title}" from your library?`)) return;
  if (b.inCloud && !me) return setStatus(`Sign in again to remove "${b.title}", so it's removed from your account too.`);
  if (b.inCloud) {
    const { error } = await sb.from("books").delete().eq("id", b.id);
    if (error) return setStatus(`Couldn't remove "${b.title}" from your account. Check your internet and try again.`);
  }
  if (b.id === bookId) closeBook();
  delete LIB[b.id];
  await dropLocal(b.id);
  renderAll();
}
function renderMini() {
  const b = book();
  $("mini").hidden = !b || view === "player" || (view === "library" && !playing);
  if (!b) return;
  $("miniTitle").textContent = b.title;
  $("miniSub").textContent = `${words((chars(b) * (1 - progress(b))) / cps / rate)} left`;
}
function renderAll() {
  if (view === "library") renderLibrary();
  renderMini();
  renderSettings();
}
function renderSettings() {
  $("acctText").textContent = me ? `Signed in as ${me.email}. Your library is saved to your account.` : hasAccount() ? "You're offline or your sign-in has expired. New books and progress will reach your account after you sign in." : "You're not signed in, so your documents stay on this device only.";
  $("acctBtn").textContent = me ? "Sign out" : "Sign in or create an account";
  $("feedbackBtn").textContent = me ? "Send" : "Sign in to send";
}

// ---------------------------------------------------------------- Adding documents
const scripts = {};
const loadScript = (src) => (scripts[src] ??= new Promise((ok, no) => {
  const s = document.createElement("script");
  s.src = src;
  s.onload = ok;
  s.onerror = () => { delete scripts[src]; no(new Error("part of the app didn't load. Check your internet and try again")); };
  document.head.append(s);
}));
async function readPdf(file, say) {
  await loadScript("vendor/pdf.min.js");
  pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
  const doc = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    say(`Reading page ${i} of ${doc.numPages}…`);
    const page = await doc.getPage(i);
    const { items } = await page.getTextContent();
    const lines = [];
    let line = "", y = null, h = 10;
    for (const it of items) {
      if (it.str === undefined) continue;
      if (it.str.trim()) { y = it.transform[5]; h = it.height || h; }
      line += it.str;
      if (it.hasEOL) { lines.push({ t: line.trim(), y, h }); line = ""; }
    }
    if (line.trim()) lines.push({ t: line.trim(), y, h });
    pages.push(lines.filter((l) => l.t));
    page.cleanup();
  }
  doc.destroy();
  // Page numbers and running headers would be read out on every page, so drop them.
  const key = (l) => l.t.replace(/\d+/g, "#").toLowerCase();
  const count = {};
  for (const p of pages) for (const k of new Set([...p.slice(0, 2), ...p.slice(-2)].map(key))) count[k] = (count[k] || 0) + 1;
  const often = Math.max(3, pages.length * 0.4);
  let out = "";
  for (const p of pages) {
    const gaps = p.slice(1).map((l, i) => Math.abs(p[i].y - l.y)).filter((g) => g > 0).sort((a, b) => a - b);
    const usual = gaps[Math.floor(gaps.length / 2)] || 14;
    let prev = null;
    p.forEach((l, i) => {
      const edge = i < 2 || i >= p.length - 2;
      if (edge && (/^(page\s*)?\d{1,4}(\s*(of|\/)\s*\d+)?$/i.test(l.t) || (p.length > 7 && l.t.length < 80 && count[key(l)] >= often))) return;
      if (prev && Math.abs(prev.y - l.y) > usual * 1.45) out += "\n";
      out += l.t + "\n";
      prev = l;
    });
  }
  return out;
}
async function readDocx(file) {
  await loadScript("vendor/mammoth.browser.min.js");
  return (await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() })).value;
}
function toChunks(text, max = 240) {
  const out = [];
  const paras = text.replace(/\r\n?/g, "\n").replace(/\u00ad/g, "").replace(/(\p{Ll})-\n(?=\p{Ll})/gu, "$1").split(/\n\s*\n/);
  for (const p of paras) {
    const clean = p.replace(/\s+/g, " ").trim();
    if (!/[\p{L}\p{N}]/u.test(clean)) continue;
    const first = out.length;
    let cur = "";
    const add = (s) => {
      if (cur && (cur + " " + s).length > max) { out.push(cur); cur = ""; }
      cur = cur ? cur + " " + s : s;
    };
    for (let s of clean.split(/(?<=[.!?…]["'”’)\]]*)(?<!\b(?:Dr|Mr|Mrs|Ms|Prof|Engr|St|vs|Fig|No|Vol|al|e\.g|i\.e)\.)\s+/)) {
      while (s.length > max * 1.3) {
        let cut = Math.max(s.lastIndexOf(", ", max), s.lastIndexOf("; ", max));
        if (cut < max / 3) cut = s.lastIndexOf(" ", max);
        if (cut < max / 3) cut = max;
        add(s.slice(0, cut + 1).trim());
        s = s.slice(cut + 1).trim();
      }
      if (s) add(s);
    }
    if (cur) out.push(cur);
    if (out.length > first) out[out.length - 1] += "\n"; // marks the end of a paragraph
  }
  return out;
}
async function addText(title, text) {
  const chunks = toChunks(text);
  if (!chunks.length) return null;
  const b = { id: "b_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7), owner: owner(), title, chunks, idx: 0, addedAt: Date.now(), dirty: hasAccount() };
  await putLocal(b);
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  LIB[b.id] = b;
  if (me) pushBook(b).then((err) => err && setStatus(`"${title}" is on this device but not in your account yet. It will sync when you're back online.`), () => {});
  return b;
}
async function addFile(file) {
  const say = (m) => ($("addStatus").textContent = m);
  openSheet("addSheet");
  say("Opening your document…");
  try {
    const ext = file.name.split(".").pop().toLowerCase();
    if (!["pdf", "docx", "txt", "md"].includes(ext)) return say(`Narrately can't read .${ext} files yet. Try a PDF, .docx or .txt file.`);
    const text = ext === "pdf" ? await readPdf(file, say) : ext === "docx" ? await readDocx(file) : await file.text();
    let title = file.name.replace(/\.[^.]+$/, "");
    if (!/\s/.test(title)) title = title.replace(/[_-]+/g, " ");
    const b = await addText(title.trim() || "Untitled", text);
    if (!b) return say(ext === "pdf" ? "There's no text in this PDF. It's probably a scan, which is a set of pictures. Try a version where you can select the words." : "This file has no text in it.");
    say("");
    $("addSheet").close();
    openBook(b.id);
  } catch (e) {
    say(e.name === "PasswordException" ? "This PDF is locked with a password. Save an unlocked copy and add that." : "Couldn't add this file: " + (e.message || e) + ".");
  }
}
function openAdd() { $("addStatus").textContent = ""; openSheet("addSheet"); }
$("addBtn").addEventListener("click", openAdd);
$("emptyAdd").addEventListener("click", openAdd);
$("emptySignIn").addEventListener("click", openAuth);
$("fileInput").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) addFile(f); });
$("pasteAdd").addEventListener("click", async () => {
  const text = $("pasteText").value;
  const title = $("pasteTitle").value.trim() || text.trim().split(/\s+/).slice(0, 6).join(" ");
  const b = await addText(title, text).catch((e) => void ($("addStatus").textContent = "Couldn't save this: " + e.message + "."));
  if (b === undefined) return;
  if (!b) return void ($("addStatus").textContent = "Paste some text first.");
  $("pasteText").value = $("pasteTitle").value = "";
  $("addSheet").close();
  openBook(b.id);
});
$("sampleBtn").addEventListener("click", async () => {
  const b = await addText("Put your phone down", `This is Narrately. You give it something to read, and it reads it to you.

Try it with the thing you have been putting off. The lecture notes from week three. The forty page report. The novel with a bookmark stuck at chapter two. Press play, lock your phone, and go and do something with your hands.

Cook. Braid hair. Wait for the bus. Walk home the long way. The words keep coming.

If you drift off, and everybody does, tap any line on the page to hear it again. If it's dragging, speed it up. If you're in bed, set the sleep timer and let it stop by itself.

When you come back, it remembers your place. That's the whole idea. Now go and add something of your own.`);
  openBook(b.id);
});
let dragDepth = 0;
addEventListener("dragenter", (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) { dragDepth++; document.body.classList.add("dropping"); } });
addEventListener("dragleave", () => { if (dragDepth && !--dragDepth) document.body.classList.remove("dropping"); });
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => { e.preventDefault(); dragDepth = 0; document.body.classList.remove("dropping"); const f = e.dataTransfer.files[0]; if (f) addFile(f); });

// ================================================================ PLAYBACK
// Two ways to speak:
//  "device"  the browser's built-in speech. Instant, but phones silence it when you leave the app.
//  "saved"   a voice stored on the device. The worker turns text into real audio, which plays through
//            the <audio> element like a podcast, so it carries on in the background and on the lock screen.
let bookId = "", chunks = [], starts = [], total = 0;
let idx = 0, playing = false, mode = "device";
const book = () => LIB[bookId];

let rate = clamp(parseFloat(keep.get("audiobook_rate", "1")) || 1, 0.5, 2.5);
const audio = $("audio");
audio.preservesPitch = true;

function openBook(id) {
  const b = LIB[id];
  if (!b || !b.chunks.length) return;
  if (id !== bookId) {
    closeBook();
    bookId = id;
    chunks = b.chunks;
    starts = [];
    total = 0;
    for (const c of chunks) { starts.push(total); total += c.length; }
    idx = clamp(b.idx || 0, 0, chunks.length - 1);
    if (idx === chunks.length - 1 && idx > 0) idx = 0; // finished last time, so start over
    scrubShape = shape(chunks, MOBILE || innerWidth < 600 ? 56 : 90);
  }
  b.openedAt = Date.now();
  putLocal(b).catch(() => {});
  $("nowTitle").textContent = b.title;
  go("player");
  following = true;
  showPlace(true);
  renderNote();
}
function closeBook() {
  stop();
  flushPlace(book());
  bookId = "";
  chunks = [];
  renderMini();
}

// ---- What's on screen
let scrubShape = [], drawn = [-1, -1], following = true, barsDrawn = -1;
function paintText(force) {
  const box = $("readView");
  if (force || idx < drawn[0] + 5 || idx > drawn[1] - 8) {
    drawn = [Math.max(0, idx - 40), Math.min(chunks.length, idx + 80)];
    if (idx < drawn[0] + 5) drawn[0] = 0;
    let h = "";
    for (let i = drawn[0]; i < drawn[1]; i++) h += `<span data-i="${i}">${esc(chunks[i].trimEnd())}</span> ${chunks[i].endsWith("\n") ? "<i></i>" : ""}`;
    box.innerHTML = h;
  }
  const old = box.querySelector(".cur");
  const cur = box.querySelector(`[data-i="${idx}"]`);
  if (old && old !== cur) { old.classList.remove("cur"); old.textContent = old.textContent; }
  if (!cur) return;
  cur.classList.add("cur");
  if (following) follow(force);
}
function follow(instant) {
  const box = $("readView"), cur = box.querySelector(".cur");
  if (!cur) return;
  const top = cur.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - box.clientHeight * 0.22;
  const still = instant || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches;
  box.scrollTo({ top, behavior: still ? "instant" : "smooth" });
}
function markWord(from, to) {
  const cur = $("readView").querySelector(".cur");
  if (!cur) return;
  const t = chunks[idx].trimEnd();
  cur.innerHTML = esc(t.slice(0, from)) + "<mark>" + esc(t.slice(from, to)) + "</mark>" + esc(t.slice(to));
}
const unfollow = () => { following = false; $("followBtn").hidden = false; };
$("readView").addEventListener("wheel", unfollow, { passive: true });
$("readView").addEventListener("touchmove", unfollow, { passive: true });
$("followBtn").addEventListener("click", () => { following = true; $("followBtn").hidden = true; paintText(true); });
$("readView").addEventListener("click", (e) => {
  const s = e.target.closest("[data-i]");
  if (s) { following = true; $("followBtn").hidden = true; jumpTo(Number(s.dataset.i)); }
});

// Seconds at 1x speed from the start of the book to right now.
function position() {
  if (!chunks.length) return 0;
  let into = 0;
  if (segOn()) into = Math.max(0, audio.currentTime - cueOf(idx));
  return (starts[idx] || 0) / cps + into;
}
function paintTime() {
  if (!chunks.length) return;
  const at = Math.min(position(), total / cps), end = total / cps;
  $("timeGone").textContent = clock(at / rate);
  $("timeLeft").textContent = clock((end - at) / rate) + " left";
  const f = end ? at / end : 0;
  if (!scrubbing) { $("scrub").value = Math.round(f * 1000); paintBars(f); }
  $("scrub").setAttribute("aria-valuetext", `${clock(at / rate)} of ${clock(end / rate)}`);
}
function paintBars(f) {
  const n = Math.round(f * scrubShape.length);
  if (n === barsDrawn) return;
  barsDrawn = n;
  $("scrubBars").setAttribute("class", "bars");
  $("scrubBars").innerHTML = bars(scrubShape, f, 0.5);
}
function showPlace(force) {
  const b = book();
  if (!b) return;
  if ((b.idx || 0) !== idx) { b.idx = idx; savePlace(b); }
  if (force) barsDrawn = -1;
  paintText(force);
  paintTime();
  renderMini();
  lockScreen();
}
function setPlaying(on) {
  playing = on;
  document.documentElement.classList.toggle("playing", on);
  for (const id of ["playBtn", "miniPlay"]) {
    $(id).innerHTML = icon(on ? "pause" : "play");
    $(id).setAttribute("aria-label", on ? "Pause" : "Play");
  }
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = on ? "playing" : "paused";
  renderMini();
  if (!on) flushPlace(book());
  if (view === "library") renderLibrary();
  wake();
  renderNote();
}

// ---- Lock screen and headphone buttons
let lockKey = "";
function lockScreen() {
  if (!("mediaSession" in navigator) || !book()) return;
  const ms = navigator.mediaSession;
  if (lockKey !== bookId) {
    lockKey = bookId;
    ms.metadata = new MediaMetadata({ title: book().title, artist: "Narrately", artwork: [{ src: "icon-512.png", sizes: "512x512", type: "image/png" }] });
  }
  try {
    const end = Math.max(1, total / cps);
    ms.setPositionState({ duration: end, playbackRate: rate, position: clamp(position(), 0, end) });
  } catch (e) {}
}
if ("mediaSession" in navigator) {
  const on = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch (e) {} };
  on("play", () => !playing && play());
  on("pause", () => playing && pause());
  on("stop", () => stop());
  on("previoustrack", () => jumpTo(idx - 1));
  on("nexttrack", () => jumpTo(idx + 1));
  on("seekbackward", (d) => skip(-(d.seekOffset || 10)));
  on("seekforward", (d) => skip(d.seekOffset || 10));
  on("seekto", (d) => seekTo(d.seekTime));
}
// iPhone: play even when the ring switch is on silent, like any audiobook app.
try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch (e) {}

// ---- Keep the screen on. Device voices need it, because they stop when the screen locks.
let lock = null;
async function wake() {
  const want = playing && !document.hidden && "wakeLock" in navigator && ($("wakeToggle").checked || (MOBILE && mode === "device"));
  if (want && !lock) {
    try { lock = await navigator.wakeLock.request("screen"); lock.addEventListener("release", () => (lock = null)); } catch (e) {}
    if (lock && !playing) wake();
  } else if (!want && lock) { const l = lock; lock = null; l.release().catch(() => {}); }
}
$("wakeToggle").checked = keep.get("narrately_wake") === "1";
$("wakeToggle").addEventListener("change", () => { keep.set("narrately_wake", $("wakeToggle").checked ? "1" : "0"); wake(); });

// ---- Saved voices
const VOICES = [
  { id: "alba", path: "alba/medium/en_GB-alba-medium", name: "Alba", about: "Scottish woman" },
  { id: "jenny", path: "jenny_dioco/medium/en_GB-jenny_dioco-medium", name: "Jenny (Dioco)", about: "Irish woman" },
  { id: "northern", path: "northern_english_male/medium/en_GB-northern_english_male-medium", name: "Northern", about: "Man from northern England" },
];
const SIZE = "63 MB";
const voiceById = (id) => VOICES.find((v) => v.id === id);
let choice = keep.get("narrately_voice") || ""; // a saved voice id, "device", or "" when never chosen
let have = {}; // voice id -> { done, loaded, total }
let ready = ""; // voice id loaded in the worker
let getting = "", gotPct = 0;
// If the browser runs out of memory it reloads the page with no error. Leave a marker while doing the heavy
// part, so a crash is noticed next time instead of repeating.
const CRASH = "narrately_heavy";
const heavy = (on) => (on ? keep.set(CRASH, String(Number(keep.get(CRASH, "0")) + 1)) : keep.del(CRASH));
addEventListener("pagehide", () => heavy(false));

let worker = null, replies = new Map(), nextId = 1;
function ask(msg) {
  return new Promise((ok, no) => { const id = nextId++; replies.set(id, { ok, no }); brain().postMessage({ ...msg, id }); });
}
function brain() {
  if (worker) return worker;
  worker = new Worker("voice-worker.js");
  worker.onmessage = ({ data: m }) => {
    if (m.type === "progress") return onProgress(m);
    if (m.type === "audio") return onAudio(m);
    const r = replies.get(m.id);
    replies.delete(m.id);
    if (m.type === "error") {
      if (r) return r.no(Object.assign(new Error(m.message), { cancelled: m.cancelled }));
      if (m.epoch === epoch) savedFailed(m.message);
    } else if (r) r.ok(m);
  };
  worker.onerror = (e) => {
    e.preventDefault && e.preventDefault();
    const dead = replies;
    replies = new Map();
    worker.terminate();
    worker = null;
    ready = "";
    dead.forEach((r) => r.no(new Error("the voice couldn't start on this " + DEVICE)));
    if (mode === "saved") savedFailed("the voice stopped working");
  };
  return worker;
}
async function checkVoices() {
  const { metas } = await ask({ type: "list", paths: VOICES.map((v) => v.path) });
  have = Object.fromEntries(VOICES.map((v) => [v.id, metas[v.path]]));
  renderVoices();
}
const isSaved = (id) => !!(have[id] && have[id].done);

// Download if needed, then load. Speech can start with the device voice while this runs.
async function useVoice(id) {
  const v = voiceById(id);
  choice = id;
  keep.set("narrately_voice", id);
  note = "";
  if (ready === id && !getting) {
    // Already loaded, and this is a tap, so it can switch right now.
    if (playing && mode === "device") start(idx);
    renderVoices();
    return renderNote();
  }
  if (getting && getting !== id) brain().postMessage({ type: "cancelDownload" });
  getting = id;
  gotPct = have[id] && have[id].total ? Math.floor((have[id].loaded / have[id].total) * 100) : 0;
  renderVoices();
  renderNote();
  try {
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if (ready !== id) { newEpoch(); pcm.clear(); dropSegment(); if (playing) start(idx); }
    if (isSaved(id) && ready !== id) heavy(true);
    trace("load", id);
    await ask({ type: "load", path: v.path });
    heavy(false);
    trace("loaded", id);
    if (getting === id) getting = "";
    have[id] = { done: true, loaded: 1, total: 1 };
    if (choice !== id) return;
    ready = id;
    newEpoch();
    pcm.clear();
    if (playing && mode === "device") {
      // Switch at the next passage rather than mid-sentence. On iPhones wait for a tap: the built-in voice
      // holds on to the sound, and Safari is strict about letting go of it without one.
      handover = !IOS;
      prepare(idx + 1);
    }
    if (playing && mode === "saved") start(idx);
  } catch (e) {
    heavy(false);
    trace("load failed", e.message);
    if (getting === id) getting = "";
    await checkVoices().catch(() => {});
    if (!e.cancelled) {
      note = isSaved(id) ? `${v.name} couldn't start on this ${DEVICE}. Using the ${DEVICE}'s own voice.` : navigator.onLine === false ? `You're offline. ${v.name} will pick up where it left off next time you press play.` : have[id] && have[id].loaded ? `Saving ${v.name} was interrupted. Press play to carry on from ${Math.floor((have[id].loaded / have[id].total) * 100)}%.` : `Couldn't save ${v.name}. Check your internet, then press play to try again.`;
      failed = isSaved(id) ? id : failed;
      if (playing && mode === "saved") start(idx);
    }
  } finally {
    renderVoices();
    renderNote();
  }
}
function onProgress(m) {
  const v = VOICES.find((x) => x.path === m.path);
  have[v.id] = { done: false, loaded: m.loaded, total: m.total };
  const p = Math.floor((m.loaded / (m.total || 1)) * 100);
  if (p === gotPct && getting === v.id) return;
  gotPct = p;
  const el = $("get-" + v.id);
  if (el) el.textContent = p + "%";
  renderNote();
}

// ---- The queue of prepared audio
const AHEAD = IOS ? 300 : 600; // seconds of speech to keep ready; less on iPhones, which close pages that use a lot of memory
const SEGMENT = 180; // longest single stretch of audio; fewer joins means fewer chances to be interrupted
const pcm = new Map(); // passage -> { data, rate, sec }
let epoch = 1, askNext = 0, inFlight = 0, waitingFor = -1, handover = false;
let cushion = 0; // after running dry, wait for a bit of a lead rather than stuttering
function newEpoch() {
  epoch++;
  inFlight = 0;
  if (worker) worker.postMessage({ type: "epoch", epoch });
}
function prepare(from) {
  if (!ready || ready !== choice) return;
  if (from !== undefined && (from < askNext - inFlight || from > askNext) && !pcm.has(from)) { newEpoch(); askNext = from; }
  else if (from !== undefined && pcm.has(from)) { let j = from; while (pcm.has(j)) j++; if (j !== askNext - inFlight) { newEpoch(); askNext = j; } }
  for (const i of pcm.keys()) if (i < idx - 12 || i > idx + 400) pcm.delete(i);
  let ahead = lead(idx + 1);
  while (inFlight < 2 && askNext < chunks.length && ahead < AHEAD) {
    brain().postMessage({ type: "synth", epoch, i: askNext, text: chunks[askNext] });
    askNext++;
    inFlight++;
  }
}
function lead(i) {
  let t = 0;
  while (pcm.has(i)) t += pcm.get(i++).sec;
  return t;
}
let heardChars = 0, heardSec = 0;
function onAudio(m) {
  if (m.epoch !== epoch) return;
  inFlight--;
  const sec = m.pcm.length / m.rate;
  pcm.set(m.i, { data: m.pcm, rate: m.rate, sec });
  heardChars += chunks[m.i].length;
  heardSec += sec;
  if (heardChars > 1500) cps = clamp(heardChars / heardSec, 8, 25);
  const enough = waitingFor >= 0 && pcm.has(waitingFor) && (lead(waitingFor) >= cushion || m.i === chunks.length - 1);
  if (playing && mode === "saved" && enough) playSegment(waitingFor);
  prepare();
}

// ---- Joining passages into one stretch of audio
let seg = null, segUrl = "", holdUrl = "", source = "";
const segOn = () => source === "seg" && seg;
const cueOf = (i) => (seg && i >= seg.from && i <= seg.to ? seg.cues[i - seg.from] : 0);
function wav(parts, hz) {
  const n = parts.reduce((a, p) => a + p.length, 0) * 2;
  const h = new DataView(new ArrayBuffer(44));
  const s = (o, t) => [...t].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  s(0, "RIFF"); h.setUint32(4, 36 + n, true); s(8, "WAVEfmt "); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, hz, true); h.setUint32(28, hz * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); s(36, "data"); h.setUint32(40, n, true);
  return URL.createObjectURL(new Blob([h, ...parts], { type: "audio/wav" }));
}
function dropSegment() {
  seg = null;
  if (source === "seg") { audio.pause(); source = ""; }
}
function setSource(url, kind, at = 0) {
  source = kind;
  audio.loop = kind === "hold";
  audio.src = url;
  audio.defaultPlaybackRate = audio.playbackRate = kind === "seg" ? rate : 1;
  if (at) audio.currentTime = at;
}
// Near-silence that keeps the app alive in the background while the next passage is being made.
function holdOpen() {
  if (!holdUrl) {
    const d = new Int16Array(16000);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() - 0.5) * 50;
    holdUrl = wav([d], 8000);
  }
  setSource(holdUrl, "hold");
  return audio.play().catch(playRefused);
}
function playRefused(e) {
  trace("play refused", e.name);
  if (e.name !== "NotAllowedError" || !playing || mode !== "saved") return;
  setPlaying(false);
  note = "Your browser paused this. Press play to carry on.";
  renderNote();
}
function playSegment(i) {
  waitingFor = -1;
  const parts = [], cues = [];
  let t = 0, j = i;
  const hz = pcm.get(i).rate;
  while (pcm.has(j) && (j === i || t + pcm.get(j).sec <= SEGMENT)) {
    const a = pcm.get(j);
    cues.push(t);
    parts.push(a.data);
    t += a.sec;
    j++;
  }
  const old = segUrl;
  seg = { from: i, to: j - 1, cues, sec: t };
  segUrl = wav(parts, hz);
  setSource(segUrl, "seg");
  if (old) URL.revokeObjectURL(old);
  audio.play().catch(playRefused);
  at(i);
  prepare(i);
  renderNote();
}
// Move the on-screen place without touching the sound.
function at(i) {
  if (i === idx) return;
  if (i > idx) countHeard(i - idx);
  idx = i;
  showPlace();
}
audio.addEventListener("timeupdate", () => {
  checkSleep();
  if (!segOn() || !playing) return;
  let k = seg.cues.length - 1;
  while (k > 0 && seg.cues[k] > audio.currentTime + 0.05) k--;
  if (seg.from + k !== idx) { at(seg.from + k); prepare(); }
  paintTime();
});
audio.addEventListener("ended", () => {
  if (!segOn() || !playing || mode !== "saved") return;
  const next = seg.to + 1;
  if (next >= chunks.length) return finish();
  at(next);
  startSaved(next, 20);
});
// On iPhones the built-in voice pauses all other sound on the page, sometimes a moment after it has stopped.
// Pauses in that window are Safari's doing, so start again. Any other pause is a phone call or headphones being
// unplugged, and that should really stop.
let settleUntil = 0;
audio.addEventListener("pause", () => {
  if (!playing || mode !== "saved" || audio.ended || !audio.paused) return;
  trace("paused from outside");
  if (performance.now() < settleUntil) return void setTimeout(nudge, 150);
  setPlaying(false);
});
function nudge() {
  if (!playing || mode !== "saved" || !audio.paused || !source) return;
  trace("play again");
  audio.play().catch(playRefused);
}
function quietSpeech() {
  if (!synth) return;
  if (synth.speaking || synth.pending) settleUntil = performance.now() + 2500;
  synth.cancel();
}
// Sound can also stall with no event at all. If it hasn't moved for a few seconds, start it again; if that
// doesn't help, say so instead of sitting there silently.
let lastT = -1, stuck = 0;
setInterval(() => {
  if (!playing || mode !== "saved" || !segOn() || document.hidden) return void (stuck = 0);
  if (audio.currentTime !== lastT) { lastT = audio.currentTime; stuck = 0; return; }
  if (++stuck === 2) { trace("stalled"); audio.play().catch(playRefused); }
  if (stuck === 4) { stuck = 0; setPlaying(false); note = "The sound got stuck. Press play to carry on."; renderNote(); }
}, 1500);
for (const n of ["playing", "ended", "stalled", "waiting"]) audio.addEventListener(n, () => trace("audio", n, source));
audio.addEventListener("error", () => trace("audio error", source, audio.error ? audio.error.code + " " + audio.error.message : ""));
audio.addEventListener("error", () => { if (playing && mode === "saved" && source) savedFailed("the audio couldn't play"); });

function startSaved(i, need = 0) {
  quietSpeech();
  if (seg && i >= seg.from && i <= seg.to) {
    if (source !== "seg") setSource(segUrl, "seg");
    audio.currentTime = cueOf(i);
    audio.play().catch(playRefused);
    prepare();
    return;
  }
  if (pcm.has(i)) return playSegment(i);
  waitingFor = i;
  cushion = need;
  holdOpen();
  prepare(i);
  renderNote();
}
function savedFailed(why) {
  trace("saved voice failed", why);
  ready = "";
  failed = choice;
  pcm.clear();
  dropSegment();
  newEpoch();
  note = `The saved voice ran into a problem (${why}). Using your ${DEVICE}'s own voice.`;
  if (playing) start(idx);
  renderNote();
}
let failed = "";

// ---- Device speech
const synth = window.speechSynthesis;
let turn = 0, deviceVoices = [];
function startDevice(i) {
  if (!synth) { audio.pause(); source = ""; setPlaying(false); note = "This browser can't speak by itself. Choose a saved voice to listen."; return renderNote(); }
  if (source) { audio.pause(); source = ""; }
  const mine = ++turn;
  synth.cancel();
  const v = synth.getVoices().find((x) => x.voiceURI === $("voiceSelect").value);
  const last = Math.min(i + 12, chunks.length) - 1; // a few at a time, so there are no gaps between passages
  for (let k = i; k <= last; k++) {
    const u = new SpeechSynthesisUtterance(chunks[k]);
    if (v) { u.voice = v; u.lang = v.lang; } else u.lang = "en-GB";
    u.rate = rate;
    u.onstart = () => {
      if (mine !== turn || !playing) return;
      checkSleep();
      if (!playing) return;
      at(k);
      paintTime();
      if (handover && ready === choice) { if (pcm.has(k)) start(k); else prepare(k + 1); }
    };
    u.onboundary = (e) => {
      if (mine !== turn || !playing || k !== idx || (e.name && e.name !== "word")) return;
      const rest = chunks[k].slice(e.charIndex).search(/\s/);
      markWord(e.charIndex, rest < 0 ? chunks[k].length : e.charIndex + rest);
    };
    if (k === last) u.onend = () => {
      if (mine !== turn || !playing) return;
      if (k + 1 >= chunks.length) return finish();
      at(k + 1);
      start(k + 1);
    };
    synth.speak(u);
  }
}

// ---- Controls
function start(i) {
  // A voice that's already saved takes a few seconds to load; wait for it rather than starting with the other one.
  const loading = getting === choice && (isSaved(choice) || !synth);
  mode = choice && ((ready && ready === choice) || loading) ? "saved" : "device";
  trace("start", mode);
  if (mode === "saved") { turn++; handover = false; startSaved(i); } else startDevice(i);
  wake();
  renderNote();
}
function play() {
  if (!book()) return;
  if (!choice) return offer();
  note = "";
  // A tap is the only moment a phone lets a page start sound, so claim the player now for later.
  setPlaying(true);
  if (choice !== "device" && ready !== choice && getting !== choice && failed !== choice) useVoice(choice);
  // Not on iPhones when the built-in voice is next, because the two fight over the sound there.
  if (source !== "seg" && audio.paused && !(IOS && ready !== choice && !isSaved(choice))) holdOpen();
  // Carry on from the exact word where it was paused.
  if (ready && ready === choice && segOn() && idx >= seg.from && idx <= seg.to && !audio.ended) {
    mode = "saved";
    audio.play().catch(playRefused);
    prepare();
    wake();
    return renderNote();
  }
  start(idx);
}
function pause() {
  setPlaying(false);
  turn++;
  if (synth) synth.cancel();
  if (source === "hold") source = "";
  audio.pause();
}
function stop() {
  if (playing) pause();
  dropSegment();
  newEpoch();
  pcm.clear();
  askNext = idx;
  waitingFor = -1;
  handover = false;
  setSleep(0);
}
const toggle = () => (playing ? pause() : play());
function finish() {
  pause();
  dropSegment();
  idx = chunks.length - 1;
  showPlace();
  note = "That's the end.";
  renderNote();
}
function jumpTo(i) {
  if (!chunks.length) return;
  idx = clamp(i, 0, chunks.length - 1);
  if (note === "That's the end.") note = "";
  if (!playing) dropSegment();
  else start(idx);
  showPlace();
}
// Seconds of listening time, at the current speed.
function skip(sec) {
  if (!chunks.length) return;
  const t = audio.currentTime + sec * rate;
  if (segOn() && t >= 0 && t < seg.sec) {
    audio.currentTime = t;
    let k = seg.cues.length - 1;
    while (k > 0 && seg.cues[k] > t) k--;
    idx = seg.from + k;
    return showPlace();
  }
  const to = passageAt(position() + sec * rate);
  jumpTo(to === idx ? idx + Math.sign(sec) : to);
}
function passageAt(sec) {
  const c = sec * cps;
  let lo = 0, hi = chunks.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= c) lo = mid; else hi = mid - 1; }
  return lo;
}
const seekTo = (sec) => jumpTo(passageAt(sec));

$("playBtn").addEventListener("click", toggle);
$("miniPlay").addEventListener("click", toggle);
$("prevBtn").addEventListener("click", () => jumpTo(idx - 1));
$("nextBtn").addEventListener("click", () => jumpTo(idx + 1));
document.querySelectorAll("[data-sec]").forEach((b) => b.addEventListener("click", () => skip(Number(b.dataset.sec))));
let scrubbing = false;
$("scrub").addEventListener("input", (e) => {
  scrubbing = true;
  const f = e.target.value / 1000;
  paintBars(f);
  $("timeGone").textContent = clock((f * total) / cps / rate);
});
$("scrub").addEventListener("change", (e) => { scrubbing = false; following = true; $("followBtn").hidden = true; seekTo(((e.target.value / 1000) * total) / cps); });
addEventListener("keydown", (e) => {
  if (view !== "player" || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]") || e.target.closest("button, input, textarea, select")) return;
  if (e.key === " ") { e.preventDefault(); toggle(); }
  else if (e.key === "ArrowLeft") skip(-10);
  else if (e.key === "ArrowRight") skip(10);
});
document.addEventListener("visibilitychange", () => {
  wake();
  if (document.hidden) return;
  if (book()) { paintText(following); paintTime(); }
  if (playing && mode === "device" && synth && !synth.speaking) {
    note = `Your ${DEVICE}'s voice stopped when you left.`;
    startDevice(idx);
    renderNote();
  }
});

// ---- The line under the controls: will this keep playing if I leave?
let note = "";
function renderNote() {
  const el = $("bgNote"), v = voiceById(choice);
  let text = note, link = "", act = () => openSheet("voiceSheet");
  if (getting) {
    const n = voiceById(getting).name;
    text = isSaved(getting) ? `Getting ${n} ready. Keep the app open for a moment.` : `Saving ${n}, ${gotPct}%. Keep the app open until it's done.`;
  } else if (note) { if (choice === "device") link = "Use a voice that keeps going"; }
  else if (ready && ready === choice && playing && mode === "device" && !handover) { text = `${v.name} is ready.`; link = `Switch to ${v.name}`; act = () => start(idx); }
  else if (ready && ready === choice) text = waitingFor >= 0 && playing ? (cushion ? `This ${DEVICE} makes speech slowly, so it's building up a lead…` : "Getting ready…") : "Keeps playing with your screen off.";
  else if (choice === "device" && MOBILE) { text = "This voice stops when you leave the app."; link = "Use one that keeps going"; }
  else if (v && !isSaved(choice)) text = `${v.name} isn't fully saved yet. Press play to carry on.`;
  el.innerHTML = esc(text) + (link ? ` <button class="link">${link}</button>` : "");
  const a = el.querySelector("button");
  if (a) a.addEventListener("click", act);
  const name = v ? v.name.split(" ")[0] : "This " + DEVICE;
  $("voiceLabel").textContent = name;
  $("setVoiceLabel").textContent = name;
}

// ---- First play: explain the choice once, with the cost up front
function offer() {
  $("offerText").textContent = `Your ${DEVICE}'s built-in voice goes quiet when you leave the app. Narrately can save a voice here instead, so it plays like a podcast, even offline. It's a one-time ${SIZE} download, so use Wi-Fi if data is tight.`;
  $("offerSave").textContent = `Save Alba's voice (${SIZE})`;
  $("offerSkip").textContent = `Use my ${DEVICE}'s voice`;
  openSheet("offerSheet");
}
$("offerSave").addEventListener("click", () => { $("offerSheet").close(); useVoice("alba"); play(); });
$("offerMore").addEventListener("click", () => { $("offerSheet").close(); openSheet("voiceSheet"); });
$("offerSkip").addEventListener("click", () => { $("offerSheet").close(); choose("device"); play(); });
function choose(id) {
  failed = "";
  if (id !== "device") return useVoice(id);
  choice = "device";
  keep.set("narrately_voice", "device");
  note = "";
  if (getting) brain().postMessage({ type: "cancelDownload" });
  handover = false;
  dropSegment();
  if (playing) start(idx);
  renderVoices();
  renderNote();
}

// ---- Voice sheet
const sampler = new Audio();
function renderVoices() {
  $("savedHint").textContent = `Keep playing with your screen off, and work offline. Each is ${SIZE}, downloaded once.`;
  $("deviceHead").textContent = `Your ${DEVICE}'s voice`;
  $("deviceHint").textContent = MOBILE ? "Nothing to download, but it stops when you leave the app." : "Nothing to download.";
  $("deviceName").textContent = "Built-in voice";
  $("savedList").innerHTML = VOICES.map((v) => {
    const part = have[v.id] && !have[v.id].done && have[v.id].loaded > 0;
    const state = getting === v.id && !isSaved(v.id) ? `<span id="get-${v.id}">${gotPct}%</span> saved` : isSaved(v.id) ? "Saved on this " + DEVICE : part ? `${Math.floor((have[v.id].loaded / have[v.id].total) * 100)}% saved` : v.about;
    return `<div class="voiceRow"><label class="pick"><input type="radio" name="voice" value="${v.id}" ${choice === v.id ? "checked" : ""}/><span><b>${v.name}</b><small>${state}</small></span></label>
      ${isSaved(v.id) && choice !== v.id ? `<button class="link" data-remove="${v.id}" aria-label="Remove ${v.name}">Remove</button>` : ""}<button class="btn quiet small" data-sample="${v.id}" aria-label="Listen to ${v.name}">Listen</button></div>`;
  }).join("");
  document.querySelector('input[name="voice"][value="device"]').checked = choice === "device";
}
$("voiceSheet").addEventListener("change", (e) => { if (e.target.name === "voice") choose(e.target.value); });
$("voiceSheet").addEventListener("click", async (e) => {
  const s = e.target.closest("[data-sample]"), r = e.target.closest("[data-remove]");
  if (s) { if (playing) pause(); if (synth) synth.cancel(); sampler.src = `samples/${s.dataset.sample}.mp3`; sampler.play().catch(() => {}); }
  if (r) { await ask({ type: "remove", path: voiceById(r.dataset.remove).path }).catch(() => {}); if (ready === r.dataset.remove) ready = ""; checkVoices(); }
});
$("voiceSheet").addEventListener("close", () => sampler.pause());
$("voiceBtn").addEventListener("click", () => openSheet("voiceSheet"));
$("setVoice").addEventListener("click", () => openSheet("voiceSheet"));

function voiceScore(v) {
  const name = v.name.toLowerCase(), lang = v.lang.toLowerCase().replace("_", "-");
  return (lang.startsWith("en-ng") ? 200 : lang.startsWith("en-gb") ? 100 : lang.startsWith("en") ? 10 : 0) + (/natural|neural|premium|enhanced|online/.test(name) ? 40 : 0) + (/daniel|serena|arthur|martha|kate|oliver|stephanie|google uk/.test(name) ? 5 : 0);
}
function voiceGroup(v) {
  const l = v.lang.toLowerCase().replace("_", "-");
  return l.startsWith("en-ng") ? "Nigerian English" : l.startsWith("en-gb") ? "British English" : l.startsWith("en") ? "Other English" : "Other languages";
}
function renderDeviceVoices() {
  const all = $("allLangs").checked;
  let list = deviceVoices.filter((v) => all || /Nigerian|British/.test(voiceGroup(v)));
  if (!list.length) list = deviceVoices.filter((v) => /^en/i.test(v.lang));
  if (!list.length) list = deviceVoices.slice();
  list.sort((a, b) => voiceScore(b) - voiceScore(a));
  const sel = $("voiceSelect");
  sel.innerHTML = ["Nigerian English", "British English", "Other English", "Other languages"].map((g) => {
    const o = list.filter((v) => voiceGroup(v) === g).map((v) => `<option value="${esc(v.voiceURI)}">${esc(v.name)}</option>`).join("");
    return o && `<optgroup label="${g}">${o}</optgroup>`;
  }).join("");
  sel.hidden = !list.length;
  const saved = keep.get("narrately_device_voice");
  if (list.some((v) => v.voiceURI === saved)) sel.value = saved;
  else if (list.length) sel.value = list[0].voiceURI;
}
if (synth) {
  const refresh = () => { deviceVoices = synth.getVoices(); renderDeviceVoices(); };
  synth.addEventListener ? synth.addEventListener("voiceschanged", refresh) : (synth.onvoiceschanged = refresh);
  refresh();
}
$("allLangs").addEventListener("change", (e) => { e.stopPropagation(); renderDeviceVoices(); });
$("voiceSelect").addEventListener("change", () => { keep.set("narrately_device_voice", $("voiceSelect").value); choose("device"); });
$("deviceTest").addEventListener("click", () => {
  if (!synth) return;
  if (playing) pause();
  sampler.pause();
  synth.cancel();
  const u = new SpeechSynthesisUtterance("Hello. This is how your book will sound.");
  const v = synth.getVoices().find((x) => x.voiceURI === $("voiceSelect").value);
  if (v) { u.voice = v; u.lang = v.lang; }
  u.rate = rate;
  synth.speak(u);
});

// ---- Speed
const fmtRate = (r) => r.toFixed(1).replace(/\.0$/, "") + "x";
function setRate(r, final) {
  rate = Math.round(clamp(r, 0.5, 2.5) * 10) / 10;
  $("rate").value = rate;
  for (const id of ["speedLabel", "setSpeedLabel", "rateVal"]) $(id).textContent = fmtRate(rate);
  document.querySelectorAll("#rateChips button").forEach((b) => b.setAttribute("aria-pressed", Number(b.dataset.r) === rate));
  keep.set("audiobook_rate", String(rate));
  if (source === "seg") audio.defaultPlaybackRate = audio.playbackRate = rate;
  if (final && playing && mode === "device") startDevice(idx);
  paintTime();
  lockScreen();
}
$("rateChips").innerHTML = [0.8, 1, 1.2, 1.5, 1.8, 2].map((r) => `<button data-r="${r}">${fmtRate(r)}</button>`).join("");
$("rateChips").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) setRate(Number(b.dataset.r), true); });
$("rate").addEventListener("input", (e) => setRate(Number(e.target.value)));
$("rate").addEventListener("change", (e) => setRate(Number(e.target.value), true));
$("speedBtn").addEventListener("click", () => openSheet("speedSheet"));
$("setSpeed").addEventListener("click", () => openSheet("speedSheet"));

// ---- Sleep timer
let sleepAt = 0, sleepTimer = null;
function setSleep(min) {
  sleepAt = min ? Date.now() + min * 60000 : 0;
  clearInterval(sleepTimer);
  if (min) sleepTimer = setInterval(checkSleep, 5000);
  checkSleep();
  document.querySelectorAll("#sleepChips button").forEach((b) => b.setAttribute("aria-pressed", Number(b.dataset.m) === min));
}
function checkSleep() {
  const left = sleepAt ? sleepAt - Date.now() : 0;
  if (sleepAt && left <= 0) { if (playing) pause(); setSleep(0); }
  $("sleepLabel").textContent = sleepAt ? `${Math.ceil(left / 60000)} min` : "Off";
}
$("sleepChips").innerHTML = [10, 15, 30, 45, 60, 0].map((m) => `<button data-m="${m}">${m ? m + " min" : "Off"}</button>`).join("");
$("sleepChips").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { setSleep(Number(b.dataset.m)); $("sleepSheet").close(); } });
$("sleepBtn").addEventListener("click", () => openSheet("sleepSheet"));

// ================================================================ FEEDBACK
let hasRated = false, stars = 0;
function countHeard(n) {
  const c = (Number(keep.get("narrately_heard", "0")) || 0) + n;
  keep.set("narrately_heard", String(c));
}
for (let n = 1; n <= 5; n++) {
  const b = document.createElement("button");
  b.textContent = "★";
  b.setAttribute("aria-label", `${n} star${n > 1 ? "s" : ""}`);
  b.addEventListener("click", () => { stars = n; [...$("stars").children].forEach((c, i) => { c.classList.toggle("on", i < n); c.setAttribute("aria-pressed", i === n - 1); }); });
  $("stars").append(b);
}
$("feedbackBtn").addEventListener("click", async () => {
  if (!me) return openAuth();
  const text = $("feedbackText").value.trim(), out = $("feedbackStatus");
  if (!stars && !text) return void (out.textContent = "Tap a star or write something first.");
  out.textContent = "Sending…";
  const { error } = stars ? await sb.from("ratings").insert({ stars, comment: text || null }) : await sb.from("feedback").insert({ message: text });
  if (error) return void (out.textContent = "That didn't send. Check your internet and try again.");
  hasRated = hasRated || !!stars;
  stars = 0;
  [...$("stars").children].forEach((c) => c.classList.remove("on"));
  $("feedbackText").value = "";
  out.textContent = "Sent. Thank you.";
});

// ================================================================ INSTALL
let installEvent = null;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvent = e; $("installBtn").hidden = false; $("installHelp").hidden = true; });
$("installBtn").addEventListener("click", async () => { if (!installEvent) return; installEvent.prompt(); await installEvent.userChoice; installEvent = null; $("installBtn").hidden = true; });
if (matchMedia("(display-mode: standalone)").matches || navigator.standalone) $("installGroup").hidden = true;
if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));

// ================================================================ START
(async () => {
  setRate(rate);
  setSleep(0);
  renderVoices();
  renderNote();
  renderSettings();
  await adoptLegacyBooks().catch(() => {});
  // Show the last library straight away, even offline; the account catches up after.
  const last = keep.get("narrately_owner");
  LIB = await loadLocal(last && sb ? last : "guest");
  render("library");
  if (sb) sb.auth.onAuthStateChange((_e, session) => setTimeout(() => onSession(session).catch(() => {}), 0));
  await checkVoices().catch(() => {});
  if (Number(keep.get(CRASH, "0")) >= 2 && voiceById(choice)) {
    failed = choice;
    heavy(false);
    note = `Getting ${voiceById(choice).name} ready closed the app last time, so this is using your ${DEVICE}'s own voice. Choose ${voiceById(choice).name} again to retry.`;
    renderNote();
  } else if (choice && choice !== "device" && isSaved(choice) && !getting) useVoice(choice);
})();

$("soundReport").addEventListener("click", async () => {
  const text = ["Narrately sound report", navigator.userAgent, `voice ${choice || "none"}, ready ${ready || "none"}, mode ${mode}, speed ${rate}`, ...soundLog].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    $("soundReportDone").textContent = "Copied. Paste it wherever you're reporting the problem. It has nothing from your documents in it.";
  } catch (e) {
    $("feedbackText").value = text;
    $("soundReportDone").textContent = "It's in the feedback box above, ready to send.";
  }
});
