// Offline smoke test of the shared Phrase client against a mocked Phrase Studio API.
import { createRequire } from "node:module";
import assert from "node:assert/strict";
const require = createRequire(import.meta.url);
const { PhraseStudioClient } = require("../shared/phrase-client.js");

const calls = [];
let statusPolls = 0;
const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]);

function res(status, body, headers = {}) {
  return new Response(typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body), {
    status,
    headers,
  });
}

async function fakeFetch(url, init = {}) {
  const u = new URL(url);
  const key = `${init.method || "GET"} ${u.pathname}`;
  calls.push(key);
  if (key === "POST /idm/oauth/token") {
    assert.match(init.body, /grant-type%3Atoken-exchange/);
    assert.match(init.body, /subject_token=tok/);
    return res(200, { access_token: "jwt123", token_type: "Bearer", expires_in: 14399 });
  }
  if (key === "PUT /bucket/rec2.mp4") {
    assert.equal(init.headers["x-goog-content-length-range"], "0,21474836480");
    assert.equal(init.headers.Authorization, undefined, "signed upload must not carry our token");
    return res(200, "");
  }
  if (u.host.startsWith("api.") && !u.pathname.startsWith("/a")) {
    assert.equal(init.headers.Authorization, "Bearer jwt123", "API calls must use the exchanged JWT");
  }
  switch (true) {
    case key === "GET /v1/projects":
      return res(200, { data: [{ id: "proj1", title: "Premiere uploads" }], pagination: { total: 1 } });
    case key === "POST /v1/projects/proj1/recordings/upload-url":
      assert.deepEqual(JSON.parse(init.body), { fileName: "seq2.mp4", contentType: "video/mp4" });
      return res(200, {
        recordingId: "rec2", uploadUrl: "https://storage.googleapis.com/bucket/rec2.mp4?sig=x", method: "PUT",
        headers: { "Content-Type": "video/mp4", "x-goog-content-length-range": "0,21474836480" }, maxSizeBytes: 21474836480,
      });
    case key === "POST /v1/projects/proj1/recordings": {
      const b = JSON.parse(init.body);
      assert.equal(b.recordingId, "rec2");
      assert.equal(b.sourceLanguage, "en-us");
      return res(202, { recordingId: "rec2", statusUrl: "/s" });
    }
    case key === "GET /v1/subtitle-profiles":
      return res(200, { data: [{ id: "sp1", default: true, active: true }] });
    case key === "POST /v1/projects":
      if (u.host.startsWith("api.")) return res(307, "", { Location: "https://upload.phrase.com/v1/projects?x=1" });
      return res(200, { id: "proj1" });
    case key === "GET /v1/projects/proj1/recordings/rec1/subtitles":
      assert.equal(u.searchParams.get("dubbing"), "true");
      return res(200, { bgVolume: 1, subtitles: [
        { id: "s2", time_begin: 13.63, time_end: 16.01, speaker: "Mary", text: "b" },
        { id: "s1", time_begin: 6.12, time_end: 7.4, speaker: "Jeff", text: "a" },
        { id: "s3", time_begin: 21.34, time_end: 26.38, speaker: "Jeff", text: "c" } ] });
    case key === "GET /v1/projects/proj1/recordings/rec1/segment-audio":
      assert.equal(u.searchParams.get("endTime"), "86400");
      return res(200, { backgroundAudioUrl: "https://storage.googleapis.com/b/other.wav?sig=1",
        segments: { s1: { segmentId: "s1", url: "https://storage.googleapis.com/b/s1.mp3?sig" }, s2: { segmentId: "s2", url: "https://storage.googleapis.com/b/s2.mp3?sig" } } });
    case key === "POST /v1/projects/tmpl/copy":
      return res(201, { id: "copy1" });
    case key === "PATCH /v1/projects/copy1":
      assert.deepEqual(JSON.parse(init.body), { name: "Casablanca DE/ES", ttsProvider: "azure_tts" });
      return res(200, { id: "copy1" });
    case key === "GET /v1/projects/copy1":
      return res(200, { id: "copy1", recordings: [{ id: "r-a" }, { id: "r-b" }] });
    case key === "DELETE /v1/projects/copy1/recordings/r-a":
    case key === "DELETE /v1/projects/copy1/recordings/r-b":
      return new Response(null, { status: 204 });
    case key === "GET /v1/projects/proj1":
      return res(200, { id: "proj1", firstRecordingId: "rec1" });
    case key === "GET /v1/projects/proj1/recordings/rec1/status": {
      statusPolls++;
      const done = statusPolls > 1 ? "done" : "in_progress";
      return res(200, {
        transcription: { status: "done" },
        translations: [{ language: "de-de", status: "done" }],
        dubbings: [{ language: "de-de", status: done }],
      });
    }
    case key === "POST /v1/projects/proj1/recordings/rec1/translate":
    case key === "POST /v1/projects/proj1/recordings/rec1/dubbing":
      return res(202, { statusUrl: "/status" });
    case key === "GET /v1/projects/proj1/recordings/rec1/exports/subtitles":
      assert.equal(u.searchParams.get("language"), "de-de");
      return res(200, { language: "de-de", format: "srt", content: "1\n00:00:00,000 --> 00:00:01,000\nHallo\n" });
    case key === "POST /v1/projects/proj1/recordings/rec1/exports":
      assert.deepEqual(JSON.parse(init.body), { type: "dubbed_audio", dubbingLanguage: "de-de" });
      return res(202, { exportId: "de-de_audio", statusUrl: "/x" });
    case key === "GET /v1/projects/proj1/recordings/rec1/exports/de-de_audio":
      return res(200, { status: "done", downloadUrl: "https://cdn.example.com/a?sig=1" });
    case key === "GET /a":
      return res(200, wav, { "Content-Type": "application/octet-stream" });
  }
  throw new Error("Unexpected call " + key);
}

const logged = [];
const c = new PhraseStudioClient({ token: "tok", fetch: fakeFetch, onCall: (i) => logged.push(i) });
const fast = { intervalMs: 1 };

const t = await PhraseStudioClient.testConnection({ token: "tok", region: "eu", fetch: fakeFetch });
assert.equal(t.ok, true);
assert.deepEqual(t.working, { region: "eu", auth: "exchange" });

const made = await c.createProjectFromTemplate({
  templateId: "tmpl", name: "Casablanca DE/ES", settings: { ttsProvider: "azure_tts", translationModelName: "" },
});
assert.deepEqual(made, { projectId: "copy1", removedRecordings: 2 });

const Langs = require("../shared/languages.js");
const codes = Langs.resolveLanguageList("French, German, LatAm Spanish, brazil, en_GB, Klingon").map((r) => r.code);
assert.deepEqual(codes, ["fr-fr", "de-de", "es-419", "pt-br", "en-gb", null]);
assert.equal(Langs.dubbingSupport("fr-ca", "azure_tts"), true);
assert.equal(Langs.dubbingSupport("ga-ie", "eleven_v2"), false);
assert.equal(Langs.dubbingSupport("de-de", "unknown_engine"), null);

const projects = await c.listProjects();
assert.equal(projects[0].title, "Premiere uploads");
const added = await c.addRecordingToProject({
  projectId: "proj1", fileName: "seq2.mp4", name: "seq2", data: new Uint8Array([9, 9]).buffer, sourceLanguage: "en-us",
});
assert.deepEqual(added, { projectId: "proj1", recordingId: "rec2" });

const { projectId, recordingId } = await c.createProjectWithFile({
  fileName: "seq.mp4",
  data: new Uint8Array([1, 2, 3]).buffer,
  sourceLanguage: "en-us",
});
assert.equal(projectId, "proj1");
assert.equal(recordingId, "rec1");
await c.waitForTranscription(projectId, recordingId, fast);
await c.translate(projectId, recordingId, ["de-de"]);
await c.waitForLanguages(projectId, recordingId, "translation", ["de-de"], fast);
await c.dub(projectId, recordingId, ["de-de"]);
await c.waitForLanguages(projectId, recordingId, "dubbing", ["de-de"], fast);
const srt = await c.getSubtitles(projectId, recordingId, "de-de");
assert.match(srt, /Hallo/);
const exp = await c.exportAndWait(projectId, recordingId, { type: "dubbed_audio", dubbingLanguage: "de-de" }, fast);
const dl = await c.download(exp.downloadUrl);
assert.equal(dl.ext, "wav");

const vb = await c.getVoiceAndBackground(projectId, recordingId, "de-de");
assert.equal(vb.background, "https://storage.googleapis.com/b/other.wav?sig=1");
assert.deepEqual(vb.segments.map((x) => [x.id, x.start, x.speaker]), [["s1", 6.12, "Jeff"], ["s2", 13.63, "Mary"]]);
assert.equal(vb.missing, 1, "segment s3 has no audio yet");

assert.ok(logged.some((i) => i.phase === "response" && i.status === 200));
assert.ok(!JSON.stringify(logged).includes("jwt123"), "log must not contain the token");

console.log("smoke test passed:", calls.length, "mocked API calls,", logged.length, "logged events");
