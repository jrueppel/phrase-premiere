/*
 * Phrase Studio Localize — Premiere UXP panel.
 * Flow: source media -> Phrase Studio (transcribe, translate, dub) -> subtitles + dubbed audio
 * imported into a "Phrase Studio" bin and placed on new tracks aligned to the source.
 */
"use strict";

const uxp = require("uxp");
const { PhraseStudioClient, utf8Decode } = require("./lib/phrase-client.js");
const L = require("./lib/languages.js");
const P = require("./premiere.js");

const $ = (id) => document.getElementById(id);
const TOKEN_KEY = "phrase.token";

// ---------------- logging & state ----------------

function log(msg, cls) {
  const el = $("log");
  const ts = new Date().toLocaleTimeString();
  const line = document.createElement("div");
  line.textContent = `[${ts}] ${msg}`;
  if (cls) line.className = cls;
  else if (/^ERROR|failed/i.test(msg)) line.className = "err";
  else if (/^Step /.test(msg)) line.className = "step";
  else if (/^Done|placed|complete|saved|^OK/i.test(msg)) line.className = "ok";
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
  scheduleLogFile();
  // Make sure errors are seen even if the log section is collapsed.
  if (line.className === "err") setCollapsed(document.querySelector('.section[data-key="log"]'), false);
}

// ---------------- UI helpers ----------------

/** sp-picker.value is read-only in UXP: read/write via the menu items instead. */
function pickerItems(id) {
  return Array.from($(id).querySelectorAll("sp-menu-item"));
}

const pickerCache = {};
["region", "sourceMode", "subFormat", "audioType", "fetchLang", "phraseProject", "npTemplate", "npModel", "npTts"].forEach((id) =>
  $(id).addEventListener("change", (e) => {
    const items = pickerItems(id);
    const idx = e.target.selectedIndex;
    const v = (typeof idx === "number" && items[idx] && items[idx].getAttribute("value")) || e.target.value;
    if (v) pickerCache[id] = v;
  })
);

function getPicker(id) {
  if (pickerCache[id]) return pickerCache[id];
  const el = $(id);
  const items = pickerItems(id);
  const sel =
    items.find((i) => i.selected) ||
    (typeof el.selectedIndex === "number" && el.selectedIndex >= 0 ? items[el.selectedIndex] : null) ||
    items.find((i) => i.hasAttribute("selected")) ||
    items[0];
  return sel ? sel.getAttribute("value") : "";
}

function setPicker(id, value) {
  const items = pickerItems(id);
  const idx = items.findIndex((i) => i.getAttribute("value") === value);
  if (idx < 0) return;
  pickerCache[id] = value;
  items.forEach((i, n) => {
    try {
      i.selected = n === idx;
    } catch (_) {}
    if (n === idx) i.setAttribute("selected", "");
    else i.removeAttribute("selected");
  });
  try {
    $(id).selectedIndex = idx;
  } catch (_) {}
}

function setCollapsed(section, collapsed) {
  if (!section) return;
  section.classList.toggle("collapsed", collapsed);
  section.querySelector(".chev").textContent = collapsed ? "▸" : "▾";
  store.set("phrase.collapsed." + section.dataset.key, collapsed ? "1" : "0");
}

function initSections() {
  document.querySelectorAll(".section").forEach((s) => {
    const saved = store.get("phrase.collapsed." + s.dataset.key);
    setCollapsed(s, saved === "1");
    s.querySelector(".section-header").addEventListener("click", (e) => {
      if (e.target.id === "clearLog" || e.target.id === "copyLog") return;
      setCollapsed(s, !s.classList.contains("collapsed"));
    });
  });
  $("clearLog").addEventListener("click", () => ($("log").innerHTML = ""));
  $("copyLog").addEventListener("click", () => copyLog());
}

function saveJob(job) {
  store.set("phrase.lastJob", JSON.stringify(job));
  showJob(job);
}

function loadJob() {
  try {
    return JSON.parse(store.get("phrase.lastJob") || "null");
  } catch (_) {
    return null;
  }
}

function showJob(job) {
  $("jobInfo").textContent = job
    ? `Job: "${job.sequenceName}" · project ${job.projectId.slice(0, 8)}… · recording ${job.recordingId.slice(0, 8)}… · ` +
      `${job.targets.join(", ")} · offset ${job.offsetSeconds.toFixed(2)}s`
    : "No job yet.";
  // "Bring back" picker: first language (default), any single language, or all of them.
  const menu = $("fetchLangMenu");
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  const add = (value, label) => {
    const item = document.createElement("sp-menu-item");
    item.setAttribute("value", value);
    item.textContent = label;
    menu.appendChild(item);
  };
  const targets = job ? job.targets : [];
  targets.forEach((c, i) => add(c, `${c.toUpperCase()} — ${L.languageName(c) || c}${i === 0 ? " (first)" : ""}`));
  if (targets.length > 1) add("__all__", `All ${targets.length} languages`);
  if (!targets.length) add("", "First target language");
  delete pickerCache.fetchLang;
  setPicker("fetchLang", targets[0] || "");
}

/** Languages Fetch should bring back, from the "Bring back" picker (defaults to the first target). */
function fetchLanguages(job) {
  const v = getPicker("fetchLang");
  if (v === "__all__") return job.targets;
  return [job.targets.includes(v) ? v : job.targets[0]];
}

// ---------------- settings ----------------

/**
 * Persistent settings: a JSON file in the plugin's data folder (survives plugin reloads and
 * Premiere restarts), mirrored to localStorage. Load once at startup, then get/set synchronously.
 */
const store = {
  data: {},
  file: null,
  path: "",
  _timer: null,
  async load() {
    try {
      const folder = await uxp.storage.localFileSystem.getDataFolder();
      this.path = folder.nativePath + "/settings.json";
      try {
        const entry = await folder.getEntry("settings.json");
        this.data = JSON.parse(await entry.read()) || {};
      } catch (_) {
        this.data = {};
      }
      this.file = folder;
    } catch (e) {
      log("Settings file unavailable, using local storage only: " + e.message);
    }
    // Bring over anything only in localStorage (older versions).
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith("phrase.") && this.data[k] === undefined) this.data[k] = localStorage.getItem(k);
    }
  },
  get(k) {
    return this.data[k] !== undefined ? this.data[k] : localStorage.getItem(k);
  },
  set(k, v) {
    this.data[k] = String(v);
    try { localStorage.setItem(k, String(v)); } catch (_) {}
    this._schedule();
  },
  remove(k) {
    delete this.data[k];
    try { localStorage.removeItem(k); } catch (_) {}
    this._schedule();
  },
  _schedule() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 300);
  },
  async flush() {
    clearTimeout(this._timer);
    if (!this.file) return;
    try {
      const f = await this.file.createFile("settings.json", { overwrite: true });
      await f.write(JSON.stringify(this.data, null, 2));
    } catch (e) {
      log("ERROR: could not write settings file: " + e.message);
    }
  },
};

function logText() {
  return Array.from($("log").children).map((d) => d.textContent).join("\n");
}

/** Mirror the log to <plugin data folder>/phrase-log.txt (debounced) so it can be read outside Premiere. */
let logFileTimer = null;
let logFilePath = "";
function scheduleLogFile() {
  clearTimeout(logFileTimer);
  logFileTimer = setTimeout(async () => {
    try {
      const folder = await uxp.storage.localFileSystem.getDataFolder();
      const f = await folder.createFile("phrase-log.txt", { overwrite: true });
      await f.write(logText());
      logFilePath = folder.nativePath + "/phrase-log.txt";
    } catch (_) {
      /* best effort */
    }
  }, 500);
}

async function copyLog() {
  const text = logText();
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
    else await navigator.clipboard.setContent({ "text/plain": text });
    log(`OK — copied ${text.split("\n").length} log lines to the clipboard.`, "ok");
    return;
  } catch (e) {
    // Fallback: show the log in a text box, pre-selected, so ⌘C works.
    const box = $("logCopy");
    box.value = text;
    box.style.display = "block";
    try {
      box.focus();
      box.select();
    } catch (_) {}
    log(`Clipboard not available (${e.message}). The log is in the box below — click in it, ⌘A, ⌘C. ` +
        `It's also saved to ${logFilePath || "phrase-log.txt in the plugin data folder"}.`);
  }
}

async function getToken() {
  try {
    const v = await uxp.storage.secureStorage.getItem(TOKEN_KEY);
    if (v) {
      const s = typeof v === "string" ? v : utf8Decode(v);
      if (s) return s;
    }
  } catch (_) {}
  return store.get(TOKEN_KEY) || "";
}

/**
 * Save the token in UXP secureStorage AND in the plugin's settings file, because secureStorage
 * doesn't reliably survive developer reloads from UXP Developer Tools.
 */
async function storeToken(token) {
  let secure = false;
  try {
    await uxp.storage.secureStorage.setItem(TOKEN_KEY, token);
    secure = true;
  } catch (_) {}
  store.set(TOKEN_KEY, token);
  await store.flush();
  return (secure ? "secure storage + " : "") + "plugin settings file";
}

function settingsHint(hasToken) {
  $("settingsHint").textContent = hasToken ? `token saved · ${getPicker("region").toUpperCase()}` : "token needed";
}

// ---------------- Phrase project picker ----------------

const NEW_PROJECT = "__new__";
let projectNames = {};

function projectLabel(id) {
  if (id === NEW_PROJECT) return "New project per upload";
  return projectNames[id] || store.get("phrase.projectLabel") || id;
}

/** Rebuild the picker's menu items. sp-picker reads its options from the child sp-menu. */
function fillProjectPicker(projects, selectedId) {
  const menu = $("phraseProjectMenu");
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  const add = (value, label) => {
    const item = document.createElement("sp-menu-item");
    item.setAttribute("value", value);
    item.textContent = label;
    menu.appendChild(item);
  };
  add("", "— choose a Phrase project —");
  for (const p of projects) add(p.id, p.label);
  add(NEW_PROJECT, "➕ New project per upload (Phrase upload service — currently refused)");
  setPicker("phraseProject", selectedId && (selectedId === NEW_PROJECT || projectNames[selectedId]) ? selectedId : "");
}

function restoreProjectPicker() {
  const id = store.get("phrase.project");
  const label = store.get("phrase.projectLabel");
  if (id && id !== NEW_PROJECT && label) {
    projectNames[id] = label;
    fillProjectPicker([{ id, label }], id);
    $("projectNote").textContent = "Click Refresh to see all your projects.";
  } else if (id === NEW_PROJECT) {
    fillProjectPicker([], id);
  }
}

async function refreshProjects() {
  const phrase = await client();
  const search = $("projectSearch").value.trim() || undefined;
  log(`Loading Phrase projects${search ? ` matching "${search}"` : ""}…`);
  const list = await phrase.listProjects({ search, pageSize: 200 });
  projectNames = {};
  const items = list
    .filter((p) => p.status !== "ARCHIVED")
    .map((p) => {
      const name = p.title || p.name || p.id;
      const date = p.createdAt ? new Date(p.createdAt).toLocaleDateString() : "";
      projectNames[p.id] = name;
      return { id: p.id, label: date ? `${name}  ·  ${date}` : name };
    });
  lastProjects = items;
  fillProjectPicker(items, store.get("phrase.project"));
  fillTemplatePicker();
  $("projectNote").textContent = `${items.length} project(s) loaded. ＋ New copies a template project into a fresh one.`;
  log(`OK — ${items.length} Phrase project(s) loaded.`, "ok");
  onProjectChosen(getPicker("phraseProject"), false).catch(() => {});
}

// ---------------- language entry: names → Phrase codes ----------------

const LANG_UI = {
  sourceLang: { chips: "sourceChips", alts: "sourceAlts", single: true },
  targets: { chips: "targetChips", alts: "targetAlts", single: false },
};
let currentTts = null; // voice engine of the chosen Phrase project, e.g. "eleven_v3"
let ttsLabels = { eleven_v2: "ElevenLabs v2", eleven_v3: "ElevenLabs v3", azure_tts: "Azure TTS" };
const ttsLabel = (id) => ttsLabels[id] || id || "this voice engine";

function fieldEntries(id) {
  const parts = $(id).value.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
  return LANG_UI[id].single ? parts.slice(0, 1) : parts;
}

function resolveField(id) {
  return fieldEntries(id).map((e) => L.resolveLanguage(e));
}

/** Replace entry #i of a language field with `code` and re-render. */
function setEntry(id, i, code) {
  const parts = fieldEntries(id);
  parts[i] = code;
  $(id).value = parts.join(", ");
  renderLangChips(id);
}

function renderLangChips(id) {
  const ui = LANG_UI[id];
  const box = $(ui.chips);
  const alts = $(ui.alts);
  while (box.firstChild) box.removeChild(box.firstChild);
  alts.style.display = "none";
  const results = resolveField(id);
  const dubbing = id === "targets" && $("doDub").checked;
  results.forEach((r, i) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    if (!r.code) {
      chip.className += " err";
      chip.textContent = `${r.input} → ?`;
      chip.title = "Not a known Phrase language";
    } else {
      const support = dubbing ? L.dubbingSupport(r.code, currentTts) : null;
      const shown = r.how === "code" ? `${r.name} (${r.code})` : `${r.input} → ${r.code}`;
      chip.textContent = shown + (r.alternatives.length ? " ▾" : "") + (support === false ? "  · subtitles only" : "");
      if (support === false) chip.className += " warn";
      chip.title = `${r.name}${support === false ? ` — ${ttsLabel(currentTts)} can't dub this` : ""}`;
    }
    chip.addEventListener("click", () => showAlternatives(id, i, r, chip));
    box.appendChild(chip);
  });
  if (id === "targets") updateDubNote(results);
}

function showAlternatives(id, i, r, chip) {
  const alts = $(LANG_UI[id].alts);
  const wasOpen = chip.classList.contains("open");
  document.querySelectorAll(`#${LANG_UI[id].chips} .chip`).forEach((c) => c.classList.remove("open"));
  if (wasOpen) {
    alts.style.display = "none";
    return;
  }
  chip.classList.add("open");
  while (alts.firstChild) alts.removeChild(alts.firstChild);
  const title = document.createElement("div");
  title.className = "alt-title";
  title.textContent = r.code ? `"${r.input}" is ${r.name} (${r.code}). Other options:` : `"${r.input}" not recognised. Did you mean:`;
  alts.appendChild(title);
  let options = r.alternatives || [];
  if (!r.code) {
    // Offer fuzzy matches on the first word as suggestions.
    const first = L.resolveLanguage(r.input.split(" ")[0].slice(0, 3));
    options = first && first.code ? [{ code: first.code, name: first.name }].concat(first.alternatives) : [];
  }
  if (!options.length) {
    const none = document.createElement("div");
    none.className = "alt";
    none.textContent = "No suggestions — type a Phrase code like fr-ca";
    alts.appendChild(none);
  }
  for (const a of options) {
    const row = document.createElement("div");
    row.className = "alt";
    const sup = id === "targets" && $("doDub").checked ? L.dubbingSupport(a.code, currentTts) : null;
    row.textContent = `${a.name} — ${a.code}${sup === false ? "  (no dubbing voice)" : ""}`;
    row.addEventListener("click", () => setEntry(id, i, a.code));
    alts.appendChild(row);
  }
  alts.style.display = "block";
}

function updateDubNote(results) {
  const note = $("dubNote");
  if (!$("doDub").checked) {
    note.textContent = "";
    return;
  }
  if (!currentTts) {
    note.textContent = "Choose a project to check which languages its voice engine can dub.";
    return;
  }
  const known = L.dubbingSupport("en", currentTts) !== null;
  const blocked = results.filter((r) => r.code && L.dubbingSupport(r.code, currentTts) === false);
  note.textContent = !known
    ? `Voice engine: ${ttsLabel(currentTts)} (language list not published — Phrase will report unsupported languages).`
    : blocked.length
    ? `Voice engine: ${ttsLabel(currentTts)} — can't dub ${blocked.map((r) => r.code).join(", ")}. Pick another variant (▾), change the engine, or untick Dub.`
    : `Voice engine: ${ttsLabel(currentTts)} — all targets can be dubbed.`;
}

function initLanguageFields() {
  for (const id of Object.keys(LANG_UI)) {
    $(id).addEventListener("input", () => renderLangChips(id));
    $(id).addEventListener("change", () => renderLangChips(id));
    renderLangChips(id);
  }
  $("doDub").addEventListener("change", () => renderLangChips("targets"));
}

/** When a project is picked: remember it, read its voice engine, restore its saved targets. */
async function onProjectChosen(id, restoreTargets = true) {
  currentTts = null;
  if (id && id !== NEW_PROJECT) {
    if (restoreTargets) {
      const saved = store.get("phrase.targets." + id);
      if (saved) $("targets").value = saved;
    }
    try {
      const proj = await (await client()).getProject(id);
      currentTts = (proj.preferences && proj.preferences.ttsProvider) || null;
    } catch (_) {}
  }
  renderLangChips("targets");
}

// ---------------- new project from template ----------------

let lastProjects = [];

function fillTemplatePicker() {
  const menu = $("npTemplateMenu");
  while (menu.firstChild) menu.removeChild(menu.firstChild);
  const add = (v, t) => {
    const it = document.createElement("sp-menu-item");
    it.setAttribute("value", v);
    it.textContent = t;
    menu.appendChild(it);
  };
  add("", lastProjects.length ? "— choose a template project —" : "— click Refresh first —");
  for (const p of lastProjects) add(p.id, p.label);
  const saved = store.get("phrase.templateProject");
  setPicker("npTemplate", saved && projectNames[saved] ? saved : "");
}

async function openNewProjectForm() {
  const form = $("newProjectForm");
  if (form.style.display === "block") {
    form.style.display = "none";
    return;
  }
  form.style.display = "block";
  if (!lastProjects.length) await refreshProjects();
  fillTemplatePicker();
  try {
    const { sequence } = await P.getContext();
    if (!$("npName").value) $("npName").value = `${sequence.name} — localization`;
  } catch (_) {}
  // Voice engines this organization may use.
  try {
    const engines = await (await client()).listTtsEngines();
    const menu = $("npTtsMenu");
    while (menu.children.length > 1) menu.removeChild(menu.lastChild);
    for (const e of engines) {
      ttsLabels[e.id] = e.label || e.id;
      const it = document.createElement("sp-menu-item");
      it.setAttribute("value", e.id);
      const n = L.dubbingSupport("en", e.id) === null ? "" : ` · ${e.id === "azure_tts" ? "155 locales" : e.id === "eleven_v3" ? "77 languages" : e.id === "eleven_v2" ? "30 languages" : ""}`;
      it.textContent = (e.label || e.id) + n;
      menu.appendChild(it);
    }
    setPicker("npTts", "");
  } catch (e) {
    log("Could not load voice engines: " + e.message);
  }
}

async function createProject() {
  const name = $("npName").value.trim();
  const templateId = getPicker("npTemplate");
  if (!templateId) throw new Error("Choose a template project to copy");
  if (name.length < 3) throw new Error("Project name needs at least 3 characters");
  const targetsText = $("targets").value.trim();
  const bad = resolveField("targets").filter((r) => !r.code);
  if (bad.length) throw new Error(`Fix the target languages first: ${bad.map((r) => r.input).join(", ")}`);
  const settings = {
    translationModelName: getPicker("npModel") || undefined,
    ttsProvider: getPicker("npTts") || undefined,
    isPublic: $("npPublic").checked ? true : undefined,
  };
  const phrase = await client();
  log(`Step: creating project "${name}" from template "${projectLabel(templateId)}"…`, "step");
  const { projectId, removedRecordings } = await phrase.createProjectFromTemplate({
    templateId,
    name,
    settings,
    removeTemplateRecordings: $("npStrip").checked,
  });
  store.set("phrase.templateProject", templateId);
  store.set("phrase.targets." + projectId, targetsText);
  store.set("phrase.project", projectId);
  store.set("phrase.projectLabel", name);
  log(`OK — created "${name}" (${projectId.slice(0, 8)}…)` + (removedRecordings ? `, removed ${removedRecordings} copied recording(s).` : "."), "ok");
  $("newProjectForm").style.display = "none";
  $("npName").value = "";
  await refreshProjects();
  setPicker("phraseProject", projectId);
  await onProjectChosen(projectId, false);
}

async function loadSettings() {
  await store.load();
  const token = await getToken();
  log(token ? `Loaded saved settings and token (${store.path || "local storage"}).` : "No saved token yet — paste it in Settings.");
  $("token").value = token;
  setPicker("region", store.get("phrase.region") || "us");
  $("preset").value = store.get("phrase.preset") || P.DEFAULT_PRESET_MAC;
  $("sourceLang").value = store.get("phrase.sourceLang") || "en-us";
  $("targets").value = store.get("phrase.targets") || "de-de";
  initLanguageFields();
  if (store.get("phrase.audioType")) setPicker("audioType", store.get("phrase.audioType"));
  if (store.get("phrase.subFormat")) setPicker("subFormat", store.get("phrase.subFormat"));
  settingsHint(!!token);
  if (!token) setCollapsed(document.querySelector('.section[data-key="settings"]'), false);
  showJob(loadJob());
  restoreProjectPicker();
  if (token) refreshProjects().catch((e) => log("Could not load Phrase projects: " + e.message));
}

async function saveSettings() {
  const token = $("token").value.trim();
  const preset = $("preset").value.trim();
  if (!token) throw new Error("The Phrase API token field is empty — paste the token into the first field");
  if (preset && !/\.epr$/i.test(preset)) {
    throw new Error(
      "The export preset field must be a path ending in .epr (it looks like something else was pasted there). " +
        "Clear it to use the default."
    );
  }
  const where = await storeToken(token);
  store.remove("phrase.authMode"); // re-detect auth for a new token
  store.set("phrase.region", getPicker("region"));
  store.set("phrase.preset", preset || P.DEFAULT_PRESET_MAC);
  if (!preset) $("preset").value = P.DEFAULT_PRESET_MAC;
  settingsHint(true);
  log(`Settings saved (token in ${where}).`);
  setCollapsed(document.querySelector('.section[data-key="settings"]'), true);
}

/** Log each HTTP call: "→ POST /v1/projects (…)" and "← 200 in 340 ms: {…}". Signed URLs are shortened. */
const pollSeen = {};
function apiLogger(info) {
  if (!$("verboseApi").checked) return;
  // Status/export polling repeats every few seconds: only log when the answer changes.
  const isPoll = info.method === "GET" && /\/(status|exports\/[^/]+)(\?|$)/.test(info.url) && !/exports\/subtitles/.test(info.url);
  if (isPoll) {
    if (info.phase === "request") return;
    const key = info.url;
    const sig = `${info.status} ${info.summary}`;
    if (pollSeen[key] === sig) return;
    pollSeen[key] = sig;
  }
  let shown = info.url;
  try {
    const u = new URL(info.url);
    shown = (u.host.startsWith("api.studio") ? "" : u.host) + u.pathname + (u.search && u.host.startsWith("api.studio") ? u.search : "");
  } catch (_) {}
  if (info.phase === "request") {
    log(`→ ${info.method} ${shown}${info.summary ? "  " + info.summary : ""}`, "api");
  } else {
    const good = info.status >= 200 && info.status < 400;
    log(`← ${info.status} ${info.method} ${shown} (${info.ms} ms)${info.summary ? "  " + info.summary : ""}`, good ? "api" : "err");
  }
}

async function client() {
  const token = $("token").value.trim() || (await getToken());
  if (!token) throw new Error("Add your Phrase API token in Settings first");
  const authMode = store.get("phrase.authMode") || "auto";
  return new PhraseStudioClient({ token, region: getPicker("region") || "us", authMode, log, onCall: apiLogger });
}

async function testConnection() {
  const token = $("token").value.trim() || (await getToken());
  if (!token) throw new Error("Paste your Phrase API token in Settings first");
  const region = getPicker("region") || "us";
  log(`Step: testing Phrase API connection (region ${region.toUpperCase()}). Read-only, uses no credits.`, "step");
  const r = await PhraseStudioClient.testConnection({ token, region, onCall: apiLogger, log });
  for (const x of r.results) {
    log(`${x.ok ? "OK " : "✗  "} ${x.region.toUpperCase()} + ${x.auth === "exchange" ? "token exchange → Bearer JWT" : "raw X-API-Key"}: ${x.detail}`,
        x.ok ? "ok" : "err");
  }
  if (r.ok) {
    store.set("phrase.authMode", r.working.auth);
    if (r.working.region !== region) {
      setPicker("region", r.working.region);
      store.set("phrase.region", r.working.region);
      log(`Your token works on ${r.working.region.toUpperCase()}, not ${region.toUpperCase()} — switched Region.`, "ok");
    }
    const where = await storeToken(token); // a token that works is always worth keeping
    settingsHint(true);
    log(`OK — Phrase Studio API is reachable and your token is accepted (saved in ${where}).`, "ok");
  } else {
    log("ERROR: no region/auth combination accepted this token. Check it's a Phrase Platform API token " +
        "(Phrase Platform → Settings → Access Tokens) with Phrase Studio access.");
  }
}

function readOptions() {
  const tgt = resolveField("targets");
  const bad = tgt.filter((r) => !r.code).map((r) => `"${r.input}"`);
  if (bad.length) throw new Error(`Unknown target language ${bad.join(", ")} — pick a suggestion or type a Phrase code`);
  const targets = [...new Set(tgt.map((r) => r.code))];
  if (!targets.length) throw new Error("Enter at least one target language");
  const src = resolveField("sourceLang")[0];
  if (!src || !src.code) throw new Error("Unknown source language — type a name like \"English US\" or a code like en-us");
  if (targets.includes(src.code)) throw new Error(`${src.name} is the source language; remove it from the targets`);
  const opts = {
    sourceMode: getPicker("sourceMode") || "sequence",
    sourceLang: src.code,
    targets,
    dub: $("doDub").checked,
    importSubs: $("importSubs").checked,
    importAudio: $("importAudio").checked,
    subFormat: getPicker("subFormat") || "srt",
    audioType: getPicker("audioType") || "dubbed_audio",
  };
  store.set("phrase.sourceLang", $("sourceLang").value.trim());
  store.set("phrase.targets", $("targets").value.trim());
  const pid = getPicker("phraseProject");
  if (pid && pid !== NEW_PROJECT) store.set("phrase.targets." + pid, $("targets").value.trim());
  if (opts.dub) {
    const noDub = targets.filter((c) => L.dubbingSupport(c, currentTts) === false);
    if (noDub.length) throw new Error(`${ttsLabel(currentTts)} can't dub ${noDub.join(", ")} — change the language, the project's voice engine, or untick Dub`);
  }
  return opts;
}

// ---------------- workflow ----------------

async function send() {
  const opts = readOptions();
  const targetProject = getPicker("phraseProject");
  if (!targetProject) throw new Error("Choose a Phrase Studio project in section 1 (click Refresh to load your projects)");
  const phrase = await client();
  const { project, sequence } = await P.getContext();
  const outDir = await P.outputDir(project, sequence);

  // Check auth before spending time on a render.
  log("Step 1/6: checking Phrase API access…");
  await phrase.request("GET", "/v1/projects", { query: { pageSize: 1 } });

  let mediaPath;
  let offsetSeconds = 0;
  log("Step 2/6: preparing source media…");
  if (opts.sourceMode === "sequence") {
    mediaPath = `${outDir}/${P.safeName(sequence.name)}_source.mp4`;
    await P.renderSequence(sequence, mediaPath, $("preset").value.trim(), log);
  } else {
    const src = await P.selectedClipSource(sequence);
    mediaPath = src.mediaPath;
    offsetSeconds = src.offsetSeconds;
    log(`Using clip media ${P.basename(mediaPath)} (media 0s sits at ${offsetSeconds.toFixed(2)}s on the timeline)`);
  }

  const data = await P.readFile(mediaPath);
  const mb = (data.byteLength / 1e6).toFixed(1);
  let projectId, recordingId;
  if (targetProject === NEW_PROJECT) {
    log(`Step 3/6: creating a new Phrase Studio project and uploading ${P.basename(mediaPath)} (${mb} MB). ` +
        "Phrase needs a subtitle profile to create a project, so we look up your default one first.");
    ({ projectId, recordingId } = await phrase.createProjectWithFile({
      title: `${project.name || "Premiere"} — ${sequence.name}`,
      fileName: P.basename(mediaPath),
      data,
      sourceLanguage: opts.sourceLang,
    }));
    log(`Phrase project ${projectId} created; transcribing…`);
  } else {
    log(`Step 3/6: uploading ${P.basename(mediaPath)} (${mb} MB) into "${projectLabel(targetProject)}" ` +
        "as a new recording (signed upload link → cloud storage → register recording).");
    ({ projectId, recordingId } = await phrase.addRecordingToProject({
      projectId: targetProject,
      fileName: P.basename(mediaPath),
      name: `${sequence.name} (${new Date().toLocaleString()})`,
      data,
      sourceLanguage: opts.sourceLang,
    }));
    log(`Recording ${recordingId} added to the project; transcription queued.`);
  }
  const job = {
    projectId,
    recordingId,
    region: getPicker("region"),
    targets: opts.targets,
    dub: opts.dub,
    offsetSeconds,
    sequenceName: sequence.name,
    sequenceGuid: P.sequenceGuid(sequence),
    createdAt: new Date().toISOString(),
  };
  saveJob(job);

  let lastLine = "";
  const onTick = (s) => {
    const line =
      `transcription: ${s.transcription ? s.transcription.status : "?"}; ` +
      (s.translations || []).map((t) => `${t.language}:${t.status}`).join(" ") +
      ((s.dubbings || []).length ? " | dub " + s.dubbings.map((d) => `${d.language}:${d.status}`).join(" ") : "");
    if (line !== lastLine) log(line);
    lastLine = line;
  };

  log("Step 4/6: waiting for transcription (usually 30–90 s for a short clip)…");
  await phrase.waitForTranscription(projectId, recordingId, { onTick });
  log(`Step 5/6: transcription done. Requesting translation into ${opts.targets.join(", ")}…`);
  await phrase.translate(projectId, recordingId, opts.targets);
  await phrase.waitForLanguages(projectId, recordingId, "translation", opts.targets, { onTick });
  if (opts.dub) {
    log("Step 6/6: translation done. Requesting dubbing…");
    await phrase.dub(projectId, recordingId, opts.targets);
    await phrase.waitForLanguages(projectId, recordingId, "dubbing", opts.targets, { onTick });
  }
  log("Phrase Studio processing complete.");
  return job;
}

/** Seconds as m:ss.cc for log lines. */
function tc(sec) {
  const m = Math.floor(sec / 60);
  return `${m}:${(sec - m * 60).toFixed(2).padStart(5, "0")}`;
}

/**
 * Subtitles: save the chosen format, then put it on a caption track at the source offset.
 * If Premiere won't take WebVTT, the same subtitles are fetched as SRT and placed instead
 * (the .vtt file stays on disk). A caption track that already holds this file is left alone.
 */
async function importSubtitles({ phrase, job, lang, tag, project, sequence, outDir, bin, format }) {
  const base = `${P.safeName(job.sequenceName)}_${lang}`;
  const save = async (fmt) => {
    const path = `${outDir}/${base}.${fmt}`;
    await P.writeFile(path, await phrase.getSubtitles(job.projectId, job.recordingId, lang, fmt));
    return path;
  };
  const tryPlace = async (path) => {
    const name = P.basename(path);
    let item;
    try {
      [{ item }] = await P.importOrReuse(project, bin, [path]);
    } catch (e) {
      return { ok: false, why: e.message };
    }
    if (!item) return { ok: false, why: "not found in bin after import" };
    const existing = await P.findCaptionTrackWith(sequence, name);
    if (existing >= 0) return { ok: true, existing, name };
    const r = await P.placeCaptions(project, sequence, item, job.offsetSeconds);
    log(`${tag}: caption edit attempts — ${r.tried.join("; ")}`, "api");
    return r.ok
      ? { ok: true, name, track: r.after }
      : { ok: false, why: "Premiere didn't create a caption track from it" };
  };

  let last = await save(format);
  let r = await tryPlace(last);
  if (!r.ok && format !== "srt") {
    log(`${tag}: Premiere didn't take the ${format.toUpperCase()} file (${r.why}); trying the SRT version too.`);
    last = await save("srt");
    r = await tryPlace(last);
  }
  if (r.ok && r.existing != null) {
    log(`${tag}: subtitles already on caption track ${r.existing + 1} (${r.name}); file refreshed from Phrase. ` +
        "Delete that caption track first if you want it rebuilt.");
  } else if (r.ok) {
    log(`${tag}: subtitles placed on new caption track ${r.track} at ${tc(job.offsetSeconds)} (${r.name}).`);
  } else {
    log(`${tag}: subtitles NOT placed (${r.why}). Drag ${P.basename(last)} from the ` +
        `Phrase Studio → ${P.safeName(job.sequenceName)} bin onto the timeline at ${tc(job.offsetSeconds)}.`, "err");
  }
}

/**
 * "Voice + M&E": the dub as editable tracks instead of one mixed file.
 *   - "<LANG> voice": every dubbed line as its own clip at offset + its start time
 *   - "M&E (background)": Phrase's separated music & effects at the source offset (once per fetch)
 * Re-fetching replaces the clips on those tracks instead of adding new tracks.
 */
async function importVoiceAndBackground({ phrase, job, lang, tag, project, sequence, outDir, bin, state }) {
  log(`${tag}: reading dubbed lines and background audio…`);
  const vb = await phrase.getVoiceAndBackground(job.projectId, job.recordingId, lang);
  if (vb.missing) log(`${tag}: ${vb.missing} line(s) have no audio yet — re-run Fetch later to get them.`);
  const base = P.safeName(job.sequenceName);

  if (!state.backgroundPlaced && vb.background) {
    const dl = await phrase.download(vb.background);
    const bgPath = `${outDir}/${base}_M&E_background.${dl.ext === "bin" ? "wav" : dl.ext}`;
    await P.writeFile(bgPath, dl.data);
    const [{ item }] = await P.importOrReuse(project, bin, [bgPath]);
    const r = await P.placeClipsOnNamedTrack(project, sequence, [{ item, seconds: job.offsetSeconds }], "M&E (background)");
    if (r.placed) {
      log(`M&E background ${r.replaced ? "replaced on" : "placed on new"} track A${r.trackIndex + 1} "M&E (background)" ` +
          `at ${tc(job.offsetSeconds)}` +
          (vb.bgVolume != null && vb.bgVolume !== 1 ? ` (Phrase's mix used background volume ${vb.bgVolume}×)` : "") + ".");
    } else {
      log(`M&E background imported; placing it failed — drag it in at ${tc(job.offsetSeconds)}.`);
    }
    state.backgroundPlaced = true;
  } else if (!vb.background) {
    log(`${tag}: Phrase returned no background audio for this recording.`);
  }

  if (!vb.segments.length) {
    log(`${tag}: no dubbed lines found.`);
    return;
  }
  const dir = `${outDir}/${base}_${lang}_voice`;
  await P.ensureDir(dir);
  const files = [];
  for (let i = 0; i < vb.segments.length; i++) {
    const s = vb.segments[i];
    const dl = await phrase.download(s.url);
    const name = `${lang}_${String(i + 1).padStart(3, "0")}_${P.safeName(s.speaker || "voice")}_${s.start.toFixed(2)}s.${dl.ext}`;
    await P.writeFile(`${dir}/${name}`, dl.data);
    files.push({ path: `${dir}/${name}`, seconds: job.offsetSeconds + s.start });
  }
  log(`${tag}: downloaded ${files.length} voice line(s); importing…`);
  const voiceBin = await P.getOrCreateBin(project, `${tag} voice`, bin);
  const items = await P.importOrReuse(project, voiceBin, files.map((f) => f.path));
  const r = await P.placeClipsOnNamedTrack(
    project, sequence, files.map((f, i) => ({ item: items[i].item, seconds: f.seconds })), `${tag} voice`
  );
  log(`${tag}: ${r.placed}/${files.length} voice line(s) ${r.replaced ? "replaced on" : "placed on new"} track ` +
      `A${r.trackIndex + 1} "${tag} voice" (first at ${tc(files[0].seconds)}).`);
}

/** Mixed / per-speaker export: one file per language on track "<LANG> dub". */
async function importMixedDub({ phrase, job, lang, tag, project, sequence, outDir, bin, audioType }) {
  log(`${tag}: exporting dubbed audio (${audioType})…`);
  const exp = await phrase.exportAndWait(job.projectId, job.recordingId, { type: audioType, dubbingLanguage: lang }, {
    onProgress: (e) => e.progress != null && log(`${tag}: export ${e.progress}%`),
  });
  const dl = await phrase.download(exp.downloadUrl);
  const audioPath = `${outDir}/${P.safeName(job.sequenceName)}_${lang}_${audioType}.${dl.ext}`;
  await P.writeFile(audioPath, dl.data);
  if (dl.ext === "zip") {
    log(`${tag}: Phrase returned a zip (${P.basename(audioPath)}). Unzip it and import the files; place them at ${tc(job.offsetSeconds)}.`);
    return;
  }
  const [{ item }] = await P.importOrReuse(project, bin, [audioPath]);
  const r = await P.placeClipsOnNamedTrack(project, sequence, [{ item, seconds: job.offsetSeconds }], `${tag} dub`);
  log(r.placed
    ? `${tag}: dubbed audio ${r.replaced ? "replaced on" : "placed on new"} track A${r.trackIndex + 1} "${tag} dub".`
    : `${tag}: audio imported; placing it failed — drag it in at ${tc(job.offsetSeconds)}.`);
}

async function fetchResults(job) {
  job = job || loadJob();
  if (!job) throw new Error("No Phrase job yet — run Send first");
  const opts = readOptions();
  const phrase = await client();
  const project = await P.getContext().then((c) => c.project);

  // Results go back into the sequence that was sent, not whatever happens to be open.
  const { sequence, matched } = await P.findJobSequence(project, job);
  if (!sequence) throw new Error(`Can't find sequence "${job.sequenceName}" in this project`);
  log(matched
    ? `Bringing results back into sequence "${sequence.name}".`
    : `Couldn't find the sent sequence "${job.sequenceName}"; using the active sequence "${sequence.name}".`);

  const outDir = await P.outputDir(project, sequence);
  const root = await P.getOrCreateBin(project, "Phrase Studio");
  const bin = await P.getOrCreateBin(project, P.safeName(job.sequenceName), root);
  const langs = fetchLanguages(job);
  log(`Fetching ${langs.join(", ")}` + (langs.length < job.targets.length ? ` (of ${job.targets.join(", ")})` : "") + "…");

  const meState = { backgroundPlaced: false };
  for (const lang of langs) {
    const tag = lang.toUpperCase();
    const ctx = { phrase, job, lang, tag, project, sequence, outDir, bin };
    if (opts.importSubs) await importSubtitles({ ...ctx, format: opts.subFormat });
    else log(`${tag}: subtitles skipped ("Import subtitles" is unticked in section 2).`);
    if (!opts.importAudio) {
      log(`${tag}: audio skipped ("Import dubbed audio" is unticked in section 2).`);
      continue;
    }
    if (!job.dub) {
      log(`${tag}: this job wasn't dubbed, so there's no audio to bring back.`);
      continue;
    }
    if (opts.audioType === "voice_me") await importVoiceAndBackground({ ...ctx, state: meState });
    else await importMixedDub({ ...ctx, audioType: opts.audioType });
  }
  log(`Done. Files saved in ${outDir}`);
}

// ---------------- wiring ----------------

let busy = false;
function guard(fn) {
  return async () => {
    if (busy) return;
    busy = true;
    document.querySelectorAll("sp-button").forEach((b) => b.setAttribute("disabled", ""));
    try {
      await fn();
    } catch (e) {
      log("ERROR: " + (e && e.message ? e.message : e));
      console.error(e);
    } finally {
      busy = false;
      document.querySelectorAll("sp-button").forEach((b) => b.removeAttribute("disabled"));
    }
  };
}

$("saveSettings").addEventListener("click", guard(saveSettings));
$("testConn").addEventListener("click", guard(testConnection));
$("audioType").addEventListener("change", () => store.set("phrase.audioType", getPicker("audioType")));
$("subFormat").addEventListener("change", () => store.set("phrase.subFormat", getPicker("subFormat")));
$("refreshProjects").addEventListener("click", guard(refreshProjects));
$("phraseProject").addEventListener("change", () => {
  const v = getPicker("phraseProject");
  if (v) {
    store.set("phrase.project", v);
    store.set("phrase.projectLabel", projectLabel(v));
  }
  onProjectChosen(v).catch(() => {});
});
$("newProjectBtn").addEventListener("click", guard(openNewProjectForm));
$("npCreate").addEventListener("click", guard(createProject));
$("npCancel").addEventListener("click", () => ($("newProjectForm").style.display = "none"));
$("sendOnly").addEventListener("click", guard(send));
$("fetchOnly").addEventListener("click", guard(() => fetchResults()));
$("runAll").addEventListener("click", guard(async () => fetchResults(await send())));

initSections();
loadSettings().catch((e) => log("Settings load failed: " + e.message));
