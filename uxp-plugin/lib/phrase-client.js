/*
 * Phrase Studio API client (CommonJS, fetch-only).
 * Runs unchanged in Adobe UXP (Premiere panel) and Node 18+ (MCP server).
 *
 * Docs: https://developers.phrase.com/en/api/studio/introduction
 * Auth: Phrase Platform API token via X-API-Key.
 */
"use strict";

const REGIONS = {
  us: "https://api.studio.us.phrase.com",
  eu: "https://api.studio.eu.phrase.com",
};

// Phrase Platform identity service (token exchange), per datacenter.
const IDM = {
  us: "https://us.phrase.com",
  eu: "https://eu.phrase.com",
};

/** One-line, token-free summary of a JSON response/request for the log. */
function summarize(data) {
  if (data === null || data === undefined || data === "") return "(empty)";
  if (typeof data === "string") return data.length > 160 ? data.slice(0, 160) + "…" : data;
  if (data.access_token) return "{access_token: …}";
  const pick = {};
  for (const k of ["id", "recordingId", "exportId", "status", "progress", "message", "statusCode", "language", "firstRecordingId"]) {
    if (data[k] !== undefined) pick[k] = data[k];
  }
  if (Array.isArray(data.data)) pick.items = data.data.length;
  if (data.transcription) pick.transcription = data.transcription.status;
  if (data.translations) pick.translations = data.translations.map((t) => `${t.language}:${t.status}`).join(",");
  if (data.dubbings) pick.dubbings = data.dubbings.map((t) => `${t.language}:${t.status}`).join(",");
  if (data.downloadUrl) pick.downloadUrl = "(ready)";
  if (data.content) pick.content = `${String(data.content).length} chars`;
  let s = JSON.stringify(Object.keys(pick).length ? pick : data);
  return s.length > 200 ? s.slice(0, 200) + "…" : s;
}

const MIME = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
};

class PhraseError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "PhraseError";
    this.status = status;
    this.body = body;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function extOf(fileName) {
  const m = /\.([a-z0-9]+)$/i.exec(fileName || "");
  return m ? m[1].toLowerCase() : "";
}

/** UTF-8 encode without TextEncoder (not available in Premiere UXP). */
function utf8Encode(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      const d = str.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00);
        i++;
      }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return new Uint8Array(out);
}

/** UTF-8 decode without TextDecoder. */
function utf8Decode(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i++) s += "%" + ("0" + b[i].toString(16)).slice(-2);
  return decodeURIComponent(s);
}

/** Build a multipart/form-data body by hand, so we don't depend on FormData/Blob support in UXP. */
function buildMultipart(fields, file) {
  const boundary = "----phrasepremiere" + Math.random().toString(16).slice(2);
  const enc = { encode: utf8Encode }; // UXP has no TextEncoder
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    const v = typeof value === "string" ? value : JSON.stringify(value);
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    parts.push(
      enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${file.name}"\r\n` +
          `Content-Type: ${file.contentType}\r\n\r\n`
      )
    );
    parts.push(new Uint8Array(file.data));
    parts.push(enc.encode("\r\n"));
  }
  parts.push(enc.encode(`--${boundary}--\r\n`));
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const body = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    body.set(p, off);
    off += p.byteLength;
  }
  return { body: body.buffer, contentType: `multipart/form-data; boundary=${boundary}` };
}

class PhraseStudioClient {
  /**
   * @param {{token: string, region?: "us"|"eu", baseUrl?: string, fetch?: Function, log?: Function}} opts
   */
  /**
   * authMode:
   *  "auto"     – exchange the Platform API token for a JWT (Bearer); fall back to X-API-Key if exchange fails
   *  "exchange" – always exchange (Platform API token → JWT)
   *  "apikey"   – send the token as-is in X-API-Key
   *  A token of the form "clientId:clientSecret" is treated as a service account (client_credentials).
   * onCall(info) – called for every HTTP call: {phase:"request"|"response", method, url, status, ms, summary}
   */
  constructor(opts) {
    if (!opts || !opts.token) throw new Error("Phrase API token is required");
    this.token = String(opts.token).trim();
    this.region = opts.region || "us";
    this.baseUrl = opts.baseUrl || REGIONS[this.region];
    this.idmUrl = opts.idmUrl || IDM[this.region];
    this.authMode = opts.authMode || "auto";
    this.fetch = opts.fetch || globalThis.fetch.bind(globalThis);
    this.log = opts.log || (() => {});
    this.onCall = opts.onCall || (() => {});
    this._jwt = null;
    this._jwtExpires = 0;
    this._resolvedAuth = null; // "bearer" | "apikey" once known
  }

  /** POST {idm}/idm/oauth/token — Platform API token (or service account) → short-lived JWT. */
  async exchangeToken() {
    const url = `${this.idmUrl}/idm/oauth/token`;
    const sa = /^[^:\s]+:[^:\s]+$/.test(this.token) ? this.token.split(":") : null;
    const form = sa
      ? `grant_type=client_credentials&client_id=${encodeURIComponent(sa[0])}&client_secret=${encodeURIComponent(sa[1])}`
      : "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:token-exchange") +
        "&subject_token=" + encodeURIComponent(this.token) +
        "&subject_token_type=" + encodeURIComponent("urn:phrase:params:oauth:token-type:api_token") +
        "&requested_token_type=" + encodeURIComponent("urn:ietf:params:oauth:token-type:access_token");
    const t0 = Date.now();
    this.onCall({ phase: "request", method: "POST", url, summary: sa ? "client_credentials (service account)" : "token-exchange" });
    const res = await this.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form,
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (_) {}
    this.onCall({
      phase: "response", method: "POST", url, status: res.status, ms: Date.now() - t0,
      summary: res.ok && data && data.access_token
        ? `access_token received (expires in ${data.expires_in}s)`
        : summarize(data || text),
    });
    if (!res.ok || !data || !data.access_token) {
      throw new PhraseError(
        `Token exchange failed (${res.status}): ${(data && (data.error_description || data.message || data.error)) || text.slice(0, 200)}`,
        res.status, data
      );
    }
    this._jwt = data.access_token;
    this._jwtExpires = Date.now() + Math.max(60, (data.expires_in || 3600) - 120) * 1000;
    return data;
  }

  async authHeaders() {
    const mode = this._resolvedAuth || this.authMode;
    if (mode === "apikey") return { "X-API-Key": this.token };
    if (!this._jwt || Date.now() > this._jwtExpires) {
      try {
        await this.exchangeToken();
      } catch (e) {
        if (mode === "exchange") throw e;
        this.log(`Token exchange failed, trying the token directly as X-API-Key (${e.message})`);
        this._resolvedAuth = "apikey";
        return { "X-API-Key": this.token };
      }
    }
    return { Authorization: `Bearer ${this._jwt}` };
  }

  async request(method, path, { query, json, body, headers, raw, redirect } = {}) {
    let url = path.startsWith("http") ? path : this.baseUrl + path;
    if (query) {
      const qs = Object.entries(query)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&");
      if (qs) url += (url.includes("?") ? "&" : "?") + qs;
    }
    let payload = body;
    const baseHeaders = Object.assign({ Accept: "application/json" }, headers);
    if (json !== undefined) {
      baseHeaders["Content-Type"] = "application/json";
      payload = JSON.stringify(json);
    }
    const reqSummary =
      json !== undefined ? summarize(json) : body ? `${(body.byteLength || body.length || 0).toLocaleString()} bytes` : "";
    for (let attempt = 0; ; attempt++) {
      const h = Object.assign({}, baseHeaders, await this.authHeaders());
      const t0 = Date.now();
      this.onCall({ phase: "request", method, url, summary: reqSummary });
      const init = { method, headers: h, body: payload };
      if (redirect) init.redirect = redirect;
      const res = await this.fetch(url, init);
      if (res.status === 429 && attempt < 5) {
        this.onCall({ phase: "response", method, url, status: 429, ms: Date.now() - t0, summary: "rate limited, retrying" });
        await sleep(2000 * (attempt + 1));
        continue;
      }
      // Expired/rejected JWT: refresh once.
      if (res.status === 401 && attempt === 0 && this._jwt) {
        this.onCall({ phase: "response", method, url, status: 401, ms: Date.now() - t0, summary: "refreshing token" });
        this._jwt = null;
        continue;
      }
      if (raw) {
        this.onCall({ phase: "response", method, url, status: res.status, ms: Date.now() - t0, summary: "" });
        return res;
      }
      const text = await res.text();
      let data = text;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (_) {
        /* not JSON */
      }
      this.onCall({ phase: "response", method, url, status: res.status, ms: Date.now() - t0, summary: summarize(data) });
      if (!res.ok) {
        const msg = (data && (data.message || data.error)) || `${res.status} ${res.statusText}`;
        throw new PhraseError(`Phrase ${method} ${path.split("?")[0]} failed (${res.status}): ${msg}`, res.status, data);
      }
      return data;
    }
  }

  /**
   * Diagnose auth: tries token exchange + Bearer, then raw X-API-Key, on this region and the other one.
   * Returns {ok, working: {region, auth} | null, results: [...]}. Read-only, costs no credits.
   */
  static async testConnection({ token, region = "us", fetch, onCall, log }) {
    const results = [];
    const regions = [region, region === "us" ? "eu" : "us"];
    for (const r of regions) {
      for (const authMode of ["exchange", "apikey"]) {
        const c = new PhraseStudioClient({ token, region: r, authMode, fetch, onCall, log });
        try {
          const res = await c.request("GET", "/v1/projects", { query: { pageSize: 1 } });
          const total = res && res.pagination ? res.pagination.total : Array.isArray(res && res.data) ? res.data.length : "?";
          results.push({ region: r, auth: authMode, ok: true, detail: `${total} project(s) visible` });
          return { ok: true, working: { region: r, auth: authMode }, results };
        } catch (e) {
          results.push({ region: r, auth: authMode, ok: false, detail: e.message });
        }
      }
    }
    return { ok: false, working: null, results };
  }

  // ---------- Reference data ----------

  listSubtitleProfiles() {
    return this.request("GET", "/v1/subtitle-profiles");
  }

  async defaultSubtitleProfileId() {
    const res = await this.listSubtitleProfiles();
    const list = (res && res.data) || [];
    const p = list.find((x) => x.default && x.active !== false) || list[0];
    if (!p) throw new Error("No subtitle profiles found in this Phrase workspace");
    return p.id;
  }

  listVoices({ engine, locale, search, pageSize = 25, nextPageToken } = {}) {
    return this.request("GET", "/v1/tts/voices", { query: { engine, locale, search, pageSize, nextPageToken } });
  }

  listClonedVoices() {
    return this.request("GET", "/v1/voices/clones");
  }

  // ---------- Projects & recordings ----------

  /**
   * Create a project from a local file's bytes (multipart, follows the 307 to the upload service).
   * @param {{title: string, fileName: string, data: ArrayBuffer, sourceLanguage: string, subtitleProfileId?: string}} p
   * @returns {Promise<{projectId: string, recordingId: string}>}
   */
  async createProjectWithFile(p) {
    const subtitleProfileId = p.subtitleProfileId || (await this.defaultSubtitleProfileId());
    const contentType = MIME[extOf(p.fileName)];
    if (!contentType) throw new Error(`Unsupported file type: ${p.fileName} (use mp4, mov, mp3, wav or m4a)`);
    const mp = buildMultipart(
      {
        sourceLanguage: p.sourceLanguage,
        subtitleProfiles: [{ subtitleProfileId, languageCode: p.sourceLanguage }],
      },
      { name: p.fileName, contentType, data: p.data }
    );
    const path = `/v1/projects?title=${encodeURIComponent(p.title || p.fileName)}`;

    // Step A: ask the API for the upload-service URL (307) WITHOUT the file — the API host
    // rejects large bodies with 413 before redirecting.
    let res = await this.request("POST", path, { raw: true, redirect: "manual" });
    const loc = res.headers.get("Location") || (res.redirected ? res.url : "");
    if (!loc || /signin/.test(loc)) {
      throw new PhraseError(
        `Phrase did not return an upload address (status ${res.status}). ` +
          "Creating new projects over the API is not working for this account — choose an existing Phrase project instead.",
        res.status
      );
    }
    // Step B: send the multipart body to the upload service.
    this.log(`Uploading ${p.fileName} (${(p.data.byteLength / 1e6).toFixed(1)} MB) to the Phrase upload service…`);
    res = await this.request("POST", loc, { body: mp.body, headers: { "Content-Type": mp.contentType }, raw: true });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = text;
    }
    if (!res.ok || !data || !data.id) {
      const signin = /signin/.test(res.url || "") || (typeof data === "string" && /<html/i.test(data));
      throw new PhraseError(
        signin
          ? "Phrase's upload service redirected to the web sign-in page instead of accepting the API upload. " +
            "Choose an existing Phrase project instead (this is a Phrase-side limitation)."
          : `Project upload failed: ${(data && data.message) || res.status}`,
        res.status,
        data
      );
    }
    const projectId = data.id;
    const recordingId = await this.waitForFirstRecording(projectId);
    return { projectId, recordingId };
  }

  /** List projects (newest first as returned by the API). */
  async listProjects({ search, pageSize = 200, status } = {}) {
    const res = await this.request("GET", "/v1/projects", { query: { search, pageSize, status } });
    return (res && res.data) || [];
  }

  /** GET .../subtitles — structured segments with timings. `dubbing: true` reads the dubbing track. */
  getSubtitleTrack(projectId, recordingId, language, { source, dubbing } = {}) {
    return this.request("GET", `/v1/projects/${projectId}/recordings/${recordingId}/subtitles`, {
      query: { language, source: source || undefined, dubbing: dubbing || undefined },
    });
  }

  /** GET .../segment-audio — signed links to each dubbed segment's audio and to the background (M&E) audio. */
  getSegmentAudio(projectId, recordingId, language, startTime = 0, endTime = 86400) {
    return this.request("GET", `/v1/projects/${projectId}/recordings/${recordingId}/segment-audio`, {
      query: { language, startTime, endTime },
    });
  }

  /**
   * Everything needed to rebuild a dub as separate tracks:
   *   background: signed URL of the separated music & effects (starts at media time 0)
   *   segments:   [{id, start, end, speaker, text, url}] sorted by start — the dubbed voice, line by line
   */
  async getVoiceAndBackground(projectId, recordingId, language) {
    const [track, audio] = await Promise.all([
      this.getSubtitleTrack(projectId, recordingId, language, { dubbing: true }),
      this.getSegmentAudio(projectId, recordingId, language),
    ]);
    const urls = audio.segments || {};
    const segments = (track.subtitles || [])
      .map((s) => ({
        id: s.id,
        start: s.time_begin,
        end: s.time_end,
        speaker: s.speaker || "",
        text: s.text || "",
        url: urls[s.id] && (urls[s.id].url || urls[s.id]),
      }))
      .filter((s) => typeof s.url === "string")
      .sort((a, b) => a.start - b.start);
    const missing = (track.subtitles || []).length - segments.length;
    return { background: audio.backgroundAudioUrl || null, bgVolume: track.bgVolume, segments, missing };
  }

  /** POST /v1/projects/{id}/copy — copy with recordings, media and settings. Returns the new project id. */
  async copyProject(projectId) {
    const res = await this.request("POST", `/v1/projects/${projectId}/copy`);
    return res.id;
  }

  /**
   * PATCH /v1/projects/{id} — rename and/or change settings.
   * @param {{name?: string, translationModelName?: string, ttsProvider?: string, isPublic?: boolean,
   *          mtProfileId?: string, translationMemoryId?: string, insightsModelName?: string}} settings
   */
  updateProject(projectId, settings) {
    const body = {};
    for (const [k, v] of Object.entries(settings || {})) if (v !== undefined && v !== null && v !== "") body[k] = v;
    return this.request("PATCH", `/v1/projects/${projectId}`, { json: body });
  }

  deleteRecording(projectId, recordingId) {
    return this.request("DELETE", `/v1/projects/${projectId}/recordings/${recordingId}`);
  }

  /** GET /v1/tts/engines — the voice engines this organization may use. */
  async listTtsEngines() {
    const res = await this.request("GET", "/v1/tts/engines");
    return (res && res.data) || [];
  }

  /**
   * New project without Phrase's upload service: copy a template project, rename it, apply settings,
   * and (optionally) delete the recordings that came along with the copy.
   * @returns {Promise<{projectId: string, removedRecordings: number}>}
   */
  async createProjectFromTemplate({ templateId, name, settings, removeTemplateRecordings = true }) {
    if (!name || name.trim().length < 3) throw new Error("Project name must be at least 3 characters");
    this.log(`Copying template project…`);
    const projectId = await this.copyProject(templateId);
    await this.updateProject(projectId, Object.assign({}, settings, { name: name.trim() }));
    let removed = 0;
    if (removeTemplateRecordings) {
      const proj = await this.getProject(projectId);
      for (const r of proj.recordings || []) {
        await this.deleteRecording(projectId, r.id);
        removed++;
      }
    }
    return { projectId, removedRecordings: removed };
  }

  /** Create a project from a public https media URL (no upload from this machine). */
  async createProjectFromUrl({ title, fileUrl, sourceLanguage, subtitleProfileId }) {
    subtitleProfileId = subtitleProfileId || (await this.defaultSubtitleProfileId());
    const mp = buildMultipart({
      sourceLanguage,
      fileUrls: [fileUrl],
      subtitleProfiles: [{ subtitleProfileId, languageCode: sourceLanguage }],
    });
    const data = await this.request("POST", `/v1/projects?title=${encodeURIComponent(title || "Premiere import")}`, {
      body: mp.body,
      headers: { "Content-Type": mp.contentType },
    });
    const recordingId = await this.waitForFirstRecording(data.id);
    return { projectId: data.id, recordingId };
  }

  /** Add a recording to an existing project via a signed upload URL. */
  /**
   * Add a recording to an existing project via a signed upload URL (direct to cloud storage):
   *   1. POST /recordings/upload-url  → signed PUT URL (valid 30 min, up to 20 GB)
   *   2. PUT the bytes to that URL with the headers it specifies
   *   3. POST /recordings              → registers the file; transcription starts (uses credits)
   */
  async addRecordingToProject({ projectId, fileName, data, sourceLanguage, name, subtitleProfileId }) {
    const contentType = MIME[extOf(fileName)];
    if (!contentType) throw new Error(`Unsupported file type: ${fileName} (use mp4, mov, mp3, wav or m4a)`);
    const up = await this.request("POST", `/v1/projects/${projectId}/recordings/upload-url`, {
      json: { fileName, contentType },
    });
    if (up.maxSizeBytes && data.byteLength > up.maxSizeBytes) {
      throw new Error(`File is ${(data.byteLength / 1e9).toFixed(2)} GB; Phrase allows ${(up.maxSizeBytes / 1e9).toFixed(0)} GB`);
    }

    const method = up.method || "PUT";
    const t0 = Date.now();
    this.onCall({ phase: "request", method, url: up.uploadUrl, summary: `${data.byteLength.toLocaleString()} bytes (signed upload)` });
    const putRes = await this.fetch(up.uploadUrl, {
      method,
      headers: Object.assign({ "Content-Type": contentType }, up.headers || {}),
      body: data,
    });
    const putText = putRes.ok ? "" : await putRes.text().catch(() => "");
    this.onCall({
      phase: "response", method, url: up.uploadUrl, status: putRes.status, ms: Date.now() - t0,
      summary: putRes.ok ? "uploaded" : putText.slice(0, 200),
    });
    if (!putRes.ok) throw new PhraseError(`Signed upload failed (${putRes.status}): ${putText.slice(0, 200)}`, putRes.status);

    const body = { recordingId: up.recordingId, fileName, contentType, sourceLanguage };
    if (name) body.name = name;
    if (subtitleProfileId) body.subtitleProfiles = { [sourceLanguage]: subtitleProfileId };
    const added = await this.request("POST", `/v1/projects/${projectId}/recordings`, { json: body });
    return { projectId, recordingId: added.recordingId || up.recordingId };
  }

  getProject(projectId) {
    return this.request("GET", `/v1/projects/${projectId}`);
  }

  async waitForFirstRecording(projectId, { timeoutMs = 10 * 60e3 } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const proj = await this.getProject(projectId);
      const id = proj.firstRecordingId || (proj.recordings && proj.recordings[0] && proj.recordings[0].id);
      if (id) return id;
      await sleep(3000);
    }
    throw new Error("Timed out waiting for Phrase to register the recording");
  }

  getStatus(projectId, recordingId) {
    return this.request("GET", `/v1/projects/${projectId}/recordings/${recordingId}/status`);
  }

  /**
   * Poll until `predicate(status)` is true. Throws on failed steps.
   * @param {(s: any) => boolean} predicate
   */
  async waitFor(projectId, recordingId, predicate, { intervalMs = 5000, timeoutMs = 3 * 3600e3, onTick } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const s = await this.getStatus(projectId, recordingId);
      if (onTick) onTick(s);
      const failed = []
        .concat(s.transcription ? [Object.assign({ step: "transcription" }, s.transcription)] : [])
        .concat((s.translations || []).map((t) => Object.assign({ step: "translation" }, t)))
        .concat((s.dubbings || []).map((d) => Object.assign({ step: "dubbing" }, d)))
        .filter((x) => x.status === "failed");
      if (failed.length) {
        const f = failed[0];
        throw new Error(`Phrase ${f.step}${f.language ? " " + f.language : ""} failed: ${f.errorMessage || f.errorCode}`);
      }
      if (predicate(s)) return s;
      await sleep(intervalMs);
    }
    throw new Error("Timed out waiting for Phrase Studio");
  }

  waitForTranscription(projectId, recordingId, opts) {
    return this.waitFor(projectId, recordingId, (s) => s.transcription && s.transcription.status === "done", opts);
  }

  waitForLanguages(projectId, recordingId, kind, languages, opts) {
    const key = kind === "dubbing" ? "dubbings" : "translations";
    return this.waitFor(
      projectId,
      recordingId,
      (s) =>
        languages.every((lang) =>
          (s[key] || []).some((x) => x.language.toLowerCase() === lang.toLowerCase() && (x.status === "done" || x.skipped))
        ),
      opts
    );
  }

  // ---------- Translation & dubbing ----------

  translate(projectId, recordingId, languages, extra = {}) {
    return this.request("POST", `/v1/projects/${projectId}/recordings/${recordingId}/translate`, {
      json: Object.assign({ languages }, extra),
    });
  }

  dub(projectId, recordingId, languages, extra = {}) {
    return this.request("POST", `/v1/projects/${projectId}/recordings/${recordingId}/dubbing`, {
      json: Object.assign({ languages }, extra),
    });
  }

  /** @param {{speakerName: string, language: string, voiceId: string, provider?: string}[]} assignments */
  assignVoices(projectId, recordingId, assignments) {
    return this.request("PUT", `/v1/projects/${projectId}/recordings/${recordingId}/speakers`, {
      json: { payload: assignments },
    });
  }

  estimate(projectId, recordingId, body) {
    return this.request("POST", `/v1/projects/${projectId}/recordings/${recordingId}/estimates`, { json: body || {} });
  }

  // ---------- Exports ----------

  /** @returns {Promise<string>} the subtitle file content */
  async getSubtitles(projectId, recordingId, language, format = "srt", { source, dubbing } = {}) {
    const res = await this.request("GET", `/v1/projects/${projectId}/recordings/${recordingId}/exports/subtitles`, {
      query: { language, format, source, dubbing },
    });
    return res.content;
  }

  /**
   * Start a file export and wait until it has a downloadUrl.
   * @param {object} body e.g. {type:"dubbed_audio", dubbingLanguage:"de-de"}
   */
  async exportAndWait(projectId, recordingId, body, { intervalMs = 5000, timeoutMs = 3600e3, onProgress } = {}) {
    const base = `/v1/projects/${projectId}/recordings/${recordingId}/exports`;
    const started = await this.request("POST", base, { json: body });
    if (started.downloadUrl) return started;
    const exportId = started.exportId;
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const e = await this.request("GET", `${base}/${exportId}`);
      if (onProgress) onProgress(e);
      if (e.status === "done") return e;
      if (e.status === "failed") throw new Error(`Phrase export failed: ${e.errorMessage || "unknown error"}`);
      await sleep(intervalMs);
    }
    throw new Error("Timed out waiting for Phrase export");
  }

  /** Download a signed URL. Returns {data: ArrayBuffer, contentType, ext}. */
  async download(url) {
    const res = await this.fetch(url);
    if (!res.ok) throw new PhraseError(`Download failed: ${res.status}`, res.status);
    const data = await res.arrayBuffer();
    const contentType = (res.headers.get("Content-Type") || "").split(";")[0];
    return { data, contentType, ext: PhraseStudioClient.guessExtension(url, contentType, data) };
  }

  /** The docs don't specify the dubbed-audio container, so sniff it. */
  static guessExtension(url, contentType, data) {
    const b = new Uint8Array(data.slice(0, 12));
    const ascii = String.fromCharCode.apply(null, b);
    if (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WAVE") return "wav";
    if (ascii.startsWith("ID3") || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "mp3";
    if (ascii.startsWith("PK")) return "zip";
    if (ascii.slice(4, 8) === "ftyp") return contentType.startsWith("audio") ? "m4a" : "mp4";
    const fromUrl = extOf(String(url).split("?")[0]);
    if (fromUrl) return fromUrl;
    if (contentType.includes("wav")) return "wav";
    if (contentType.includes("mpeg")) return "mp3";
    return "bin";
  }
}

module.exports = { PhraseStudioClient, PhraseError, REGIONS, IDM, buildMultipart, summarize, utf8Encode, utf8Decode };
