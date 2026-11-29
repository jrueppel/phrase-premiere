#!/usr/bin/env node
/*
 * Phrase Studio MCP server (stdio).
 * Env: PHRASE_API_TOKEN (required), PHRASE_REGION=us|eu (default us)
 *
 * Tools work on local files, so an agent can pair them with a Premiere MCP bridge:
 * render/export from Premiere -> phrase_localize_file -> phrase_download_results -> import into Premiere.
 */
import { createRequire } from "node:module";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const require = createRequire(import.meta.url);
const { PhraseStudioClient } = require("../shared/phrase-client.js");
const Langs = require("../shared/languages.js");

/** Accept names or codes ("French", "fr-ca", "Brazilian"); throw with suggestions for unknown ones. */
function toCodes(list) {
  return list.map((entry) => {
    const r = Langs.resolveLanguage(entry);
    if (!r || !r.code) throw new Error(`Unknown language "${entry}". Use phrase_resolve_languages to find the code.`);
    return r.code;
  });
}

const token = process.env.PHRASE_API_TOKEN;
if (!token) {
  console.error("PHRASE_API_TOKEN is not set");
  process.exit(1);
}
const phrase = new PhraseStudioClient({
  token,
  region: process.env.PHRASE_REGION || "us",
  log: (m) => console.error(m), // stderr only: stdout is the MCP channel
});

const server = new McpServer({ name: "phrase-studio", version: "0.1.0" });

const ok = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });
const langs = z.array(z.string()).min(1).describe("Languages as Phrase codes or names, e.g. [\"de-de\",\"French\",\"Brazilian Portuguese\"]");
const ids = {
  projectId: z.string().describe("Phrase Studio project id"),
  recordingId: z.string().describe("Phrase Studio recording id"),
};

/** Upload into an existing project (signed URL) when projectId is given, else try creating a new project. */
async function upload({ filePath, sourceLanguage, title, projectId }) {
  const data = await readFile(filePath);
  const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  if (projectId) {
    return phrase.addRecordingToProject({
      projectId,
      fileName: path.basename(filePath),
      name: title || path.basename(filePath),
      data: ab,
      sourceLanguage,
    });
  }
  return phrase.createProjectWithFile({
    title: title || path.basename(filePath),
    fileName: path.basename(filePath),
    data: ab,
    sourceLanguage,
  });
}

server.tool(
  "phrase_list_projects",
  "List Phrase Studio projects (id, title). Use one as projectId for uploads.",
  { search: z.string().optional() },
  async ({ search }) => {
    const list = await phrase.listProjects({ search });
    return ok(list.map((p) => ({ id: p.id, title: p.title || p.name, createdAt: p.createdAt, status: p.status })));
  }
);

server.tool(
  "phrase_resolve_languages",
  "Turn language names or codes (\"French\", \"LatAm Spanish\", \"pt-br\") into Phrase Studio codes, with alternatives and whether a voice engine can dub them.",
  {
    languages: z.array(z.string()).min(1),
    ttsEngine: z.string().optional().describe("e.g. eleven_v3, eleven_v2, azure_tts — to check dubbing support"),
  },
  async ({ languages, ttsEngine }) =>
    ok(
      languages.map((l) => {
        const r = Langs.resolveLanguage(l);
        return {
          input: l,
          code: r && r.code,
          name: r && r.name,
          dubbable: r && r.code && ttsEngine ? Langs.dubbingSupport(r.code, ttsEngine) : null,
          alternatives: r ? r.alternatives.slice(0, 6) : [],
        };
      })
    )
);

server.tool(
  "phrase_create_project_from_template",
  "Create a new Phrase Studio project by copying a template project (the API can't create empty projects directly), renaming it and applying settings. Optionally removes the template's recordings from the copy.",
  {
    templateProjectId: z.string(),
    name: z.string().min(3),
    translationModelName: z.enum(["aita", "plai", "gpt-5-mini", "gpt-4o-mini"]).optional(),
    ttsProvider: z.string().optional().describe("Voice engine id from GET /v1/tts/engines, e.g. eleven_v3"),
    isPublic: z.boolean().optional(),
    removeTemplateRecordings: z.boolean().default(true),
  },
  async (a) =>
    ok(
      await phrase.createProjectFromTemplate({
        templateId: a.templateProjectId,
        name: a.name,
        settings: { translationModelName: a.translationModelName, ttsProvider: a.ttsProvider, isPublic: a.isPublic },
        removeTemplateRecordings: a.removeTemplateRecordings,
      })
    )
);

server.tool("phrase_list_tts_engines", "List the voice engines this organization can use for dubbing.", {}, async () =>
  ok(await phrase.listTtsEngines())
);

server.tool(
  "phrase_upload_media",
  "Upload a local video/audio file (mp4, mov, mp3, wav, m4a) to Phrase Studio. With projectId it is added to that project as a new recording (recommended); without, a new project is attempted. Transcription starts automatically.",
  {
    filePath: z.string().describe("Absolute path to the media file"),
    sourceLanguage: z.string().default("en-us"),
    title: z.string().optional(),
    projectId: z.string().optional().describe("Existing Phrase project to add the recording to (see phrase_list_projects)"),
  },
  async (a) => ok(await upload({ ...a, sourceLanguage: toCodes([a.sourceLanguage])[0] }))
);

server.tool("phrase_get_status", "Get transcription / translation / dubbing status of a recording.", ids, async (a) =>
  ok(await phrase.getStatus(a.projectId, a.recordingId))
);

server.tool(
  "phrase_translate",
  "Request translation of a transcribed recording into target languages (subtitles).",
  { ...ids, languages: langs, wait: z.boolean().default(true) },
  async ({ projectId, recordingId, languages: names, wait }) => {
    const languages = toCodes(names);
    await phrase.translate(projectId, recordingId, languages);
    if (wait) await phrase.waitForLanguages(projectId, recordingId, "translation", languages);
    return ok(await phrase.getStatus(projectId, recordingId));
  }
);

server.tool(
  "phrase_dub",
  "Request AI dubbing for languages that are already translated.",
  { ...ids, languages: langs, wait: z.boolean().default(true) },
  async ({ projectId, recordingId, languages: names, wait }) => {
    const languages = toCodes(names);
    await phrase.dub(projectId, recordingId, languages);
    if (wait) await phrase.waitForLanguages(projectId, recordingId, "dubbing", languages);
    return ok(await phrase.getStatus(projectId, recordingId));
  }
);

server.tool(
  "phrase_list_voices",
  "List TTS voices (to assign to speakers before dubbing).",
  { engine: z.string().optional(), locale: z.string().optional(), search: z.string().optional() },
  async (a) => ok(await phrase.listVoices(a))
);

server.tool(
  "phrase_assign_voices",
  "Assign TTS voices to speakers for given languages.",
  {
    ...ids,
    assignments: z
      .array(z.object({ speakerName: z.string(), language: z.string(), voiceId: z.string(), provider: z.string().optional() }))
      .min(1),
  },
  async ({ projectId, recordingId, assignments }) => ok(await phrase.assignVoices(projectId, recordingId, assignments))
);

server.tool(
  "phrase_localize_file",
  "End to end: upload a local media file, wait for transcription, translate, optionally dub. Returns ids for phrase_download_results.",
  {
    filePath: z.string(),
    sourceLanguage: z.string().default("en-us"),
    languages: langs,
    dub: z.boolean().default(true),
    projectId: z.string().optional().describe("Existing Phrase project to add the recording to (recommended)"),
  },
  async ({ filePath, sourceLanguage: srcName, languages: names, dub, projectId: target }) => {
    const languages = toCodes(names);
    const [sourceLanguage] = toCodes([srcName]);
    const { projectId, recordingId } = await upload({ filePath, sourceLanguage, projectId: target });
    await phrase.waitForTranscription(projectId, recordingId);
    await phrase.translate(projectId, recordingId, languages);
    await phrase.waitForLanguages(projectId, recordingId, "translation", languages);
    if (dub) {
      await phrase.dub(projectId, recordingId, languages);
      await phrase.waitForLanguages(projectId, recordingId, "dubbing", languages);
    }
    return ok({ projectId, recordingId, languages, dubbed: dub });
  }
);

server.tool(
  "phrase_download_results",
  "Download subtitles (srt/vtt) and/or dubbed audio for each language into a local folder. Returns file paths, ready to import into Premiere at the source's timeline start.",
  {
    ...ids,
    languages: langs,
    outputDir: z.string().describe("Absolute folder path to save into"),
    subtitleFormat: z.enum(["srt", "vtt"]).default("srt"),
    subtitles: z.boolean().default(true),
    audio: z
      .enum(["none", "voice_me", "dubbed_audio", "dubbed_audio_stems", "dubbed_audio_by_speaker"])
      .default("dubbed_audio")
      .describe("voice_me = separated music & effects background + one file per dubbed line with its start time"),
  },
  async ({ projectId, recordingId, languages: names, outputDir, subtitleFormat, subtitles, audio }) => {
    const languages = toCodes(names);
    await mkdir(outputDir, { recursive: true });
    const files = [];
    for (const lang of languages) {
      if (subtitles) {
        const content = await phrase.getSubtitles(projectId, recordingId, lang, subtitleFormat);
        const p = path.join(outputDir, `${lang}.${subtitleFormat}`);
        await writeFile(p, content, "utf8");
        files.push({ language: lang, kind: "subtitles", path: p });
      }
      if (audio === "voice_me") {
        const vb = await phrase.getVoiceAndBackground(projectId, recordingId, lang);
        if (vb.background && !files.some((f) => f.kind === "background")) {
          const dl = await phrase.download(vb.background);
          const p = path.join(outputDir, `M&E_background.${dl.ext === "bin" ? "wav" : dl.ext}`);
          await writeFile(p, Buffer.from(dl.data));
          files.push({ kind: "background", path: p, startSeconds: 0, note: "music & effects, starts at media time 0" });
        }
        const dir = path.join(outputDir, `${lang}_voice`);
        await mkdir(dir, { recursive: true });
        let i = 0;
        for (const seg of vb.segments) {
          const dl = await phrase.download(seg.url);
          const p = path.join(dir, `${String(++i).padStart(3, "0")}_${seg.speaker || "voice"}_${seg.start.toFixed(2)}s.${dl.ext}`);
          await writeFile(p, Buffer.from(dl.data));
          files.push({ language: lang, kind: "voice_line", path: p, startSeconds: seg.start, endSeconds: seg.end, speaker: seg.speaker });
        }
      } else if (audio !== "none") {
        const exp = await phrase.exportAndWait(projectId, recordingId, { type: audio, dubbingLanguage: lang });
        const dl = await phrase.download(exp.downloadUrl);
        const p = path.join(outputDir, `${lang}_${audio}.${dl.ext}`);
        await writeFile(p, Buffer.from(dl.data));
        files.push({ language: lang, kind: audio, path: p, contentType: dl.contentType });
      }
    }
    return ok({ files });
  }
);

await server.connect(new StdioServerTransport());
console.error("phrase-studio MCP server ready");
