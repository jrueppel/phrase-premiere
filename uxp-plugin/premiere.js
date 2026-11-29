/*
 * Premiere Pro host operations (UXP, Premiere 25.6+; written against the 27.x API).
 * All create*Action calls are wrapped in project.lockedAccess (required since 26.3).
 */
"use strict";

const ppro = require("premierepro");
const uxp = require("uxp");
const fs = require("fs");

const DEFAULT_PRESET_MAC =
  "/Applications/Adobe Premiere Pro (Beta)/Adobe Premiere Pro (Beta).app/Contents/MediaIO/systempresets/" +
  "4E49434B_48323634/01 - Match Source - High bitrate.epr";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function dirname(p) {
  return p.replace(/[\\/][^\\/]*$/, "");
}

function basename(p) {
  return p.replace(/^.*[\\/]/, "");
}

function safeName(s) {
  return String(s).replace(/[^\w.\- ]+/g, "_").trim() || "untitled";
}

async function ensureDir(path) {
  try {
    await fs.mkdir(path, { recursive: true });
  } catch (e) {
    // Fallback via the storage API if fs.mkdir isn't available / recursive unsupported.
    const lfs = uxp.storage.localFileSystem;
    const parts = path.split("/").filter(Boolean);
    let cur = "";
    let entry = null;
    for (const part of parts) {
      cur += "/" + part;
      try {
        entry = await lfs.getEntryWithUrl("file:" + cur);
      } catch (_) {
        entry = await entry.createFolder(part);
      }
    }
  }
}

async function readFile(path) {
  return fs.readFile(path); // ArrayBuffer when no encoding given
}

async function writeFile(path, data) {
  // UXP's fs.writeFile reads options.flag, so always pass an options object.
  if (typeof data === "string") {
    await fs.writeFile(path, data, { encoding: "utf-8", flag: "w" });
  } else {
    const bytes = data instanceof ArrayBuffer ? data : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    await fs.writeFile(path, bytes, { flag: "w" });
  }
}

async function fileSize(path) {
  try {
    const st = await fs.lstat(path);
    return st.size;
  } catch (_) {
    return -1;
  }
}

async function getContext() {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error("No active Premiere project");
  const sequence = await project.getActiveSequence();
  if (!sequence) throw new Error("No active sequence — open the sequence you want to localize");
  return { project, sequence };
}

/** Where results are written: <project folder>/Phrase Studio/<sequence name>/ */
async function outputDir(project, sequence) {
  const base = project.path ? dirname(project.path) : (await uxp.storage.localFileSystem.getDataFolder()).nativePath;
  const dir = `${base}/Phrase Studio/${safeName(sequence.name)}`;
  await ensureDir(dir);
  return dir;
}

/**
 * Render the whole active sequence to a file. Output starts at sequence time 0,
 * so anything Phrase returns lines up with the timeline when placed at 0.
 */
async function renderSequence(sequence, outPath, presetPath, log) {
  const em = ppro.EncoderManager.getManager();
  const preset = presetPath || DEFAULT_PRESET_MAC;
  let done = false;
  let failed = null;
  const onDone = () => (done = true);
  const onErr = (e) => (failed = e);
  try {
    ppro.EventManager.addEventListener(em, ppro.EncoderManager.EVENT_RENDER_COMPLETE, onDone);
    ppro.EventManager.addEventListener(em, ppro.EncoderManager.EVENT_RENDER_ERROR, onErr);
  } catch (_) {
    /* events are a nice-to-have; we also watch the file */
  }
  log(`Rendering sequence "${sequence.name}" with ${basename(preset)}…`);
  const ok = await em.exportSequence(sequence, ppro.Constants.ExportType.IMMEDIATELY, outPath, preset, true);
  if (!ok) throw new Error("Premiere refused the export (check the preset path in Settings)");

  // Wait for completion: event, or file size stable for 3 polls.
  let last = -1;
  let stable = 0;
  for (let i = 0; i < 3600 && !done; i++) {
    if (failed) throw new Error("Render failed: " + JSON.stringify(failed));
    const sz = await fileSize(outPath);
    if (sz > 0 && sz === last) stable++;
    else stable = 0;
    if (stable >= 3) break;
    last = sz;
    await sleep(1000);
  }
  try {
    ppro.EventManager.removeEventListener(em, ppro.EncoderManager.EVENT_RENDER_COMPLETE, onDone);
    ppro.EventManager.removeEventListener(em, ppro.EncoderManager.EVENT_RENDER_ERROR, onErr);
  } catch (_) {}
  if ((await fileSize(outPath)) <= 0) throw new Error("Render produced no file at " + outPath);
  return outPath;
}

/**
 * Use the selected timeline clip's original media. Returns the media path and the
 * sequence time at which media time 0 sits, so results can be placed in sync.
 */
async function selectedClipSource(sequence) {
  const sel = await sequence.getSelection();
  const items = sel ? await sel.getTrackItems() : [];
  if (!items || !items.length) throw new Error("Select a clip on the timeline first");
  const item = items[0];
  const pi = await item.getProjectItem();
  const clip = ppro.ClipProjectItem.cast(pi);
  const mediaPath = await clip.getMediaFilePath();
  const start = await item.getStartTime(); // sequence time where the clip begins
  const inPoint = await item.getInPoint(); // media time shown at that point
  const offsetSeconds = start.seconds - inPoint.seconds;
  return { mediaPath, offsetSeconds, clipName: pi.name };
}

function runLocked(project, undoLabel, buildActions) {
  let ok = false;
  project.lockedAccess(() => {
    const actions = buildActions();
    ok = project.executeTransaction((compound) => {
      for (const a of actions) compound.addAction(a);
    }, undoLabel);
  });
  return ok;
}

async function findChild(folder, name) {
  const items = await folder.getItems();
  return items.find((i) => i.name === name) || null;
}

async function getOrCreateBin(project, name) {
  const root = await project.getRootItem();
  let bin = await findChild(root, name);
  if (!bin) {
    runLocked(project, `Create bin ${name}`, () => [root.createBinAction(name, false)]);
    bin = await findChild(root, name);
  }
  if (!bin) throw new Error("Could not create bin " + name);
  return ppro.FolderItem.cast(bin);
}

/** Import files into a bin and return the matching ProjectItems (in the same order). */
async function importIntoBin(project, bin, filePaths) {
  const ok = await project.importFiles(filePaths, true, ppro.ProjectItem.cast(bin), false);
  if (!ok) throw new Error("Premiere import failed for: " + filePaths.map(basename).join(", "));
  const results = [];
  for (const p of filePaths) {
    const fname = basename(p);
    const stem = fname.replace(/\.[^.]+$/, "");
    let found = null;
    for (let i = 0; i < 20 && !found; i++) {
      const items = await bin.getItems();
      found = items.find((it) => it.name === fname || it.name === stem) || null;
      if (!found) await sleep(250);
    }
    results.push(found);
  }
  return results;
}

/** Place an audio item on a brand-new audio track at `seconds` (sequence time). */
async function placeAudioOnNewTrack(project, sequence, item, seconds) {
  const editor = ppro.SequenceEditor.getEditor(sequence);
  const audioIdx = await sequence.getAudioTrackCount(); // index past the end -> new track
  const videoIdx = await sequence.getVideoTrackCount();
  const t = seconds ? ppro.TickTime.createWithSeconds(seconds) : ppro.TickTime.TIME_ZERO;
  const ok = runLocked(project, `Phrase: add ${item.name}`, () => [
    editor.createInsertProjectItemAction(item, t, videoIdx, audioIdx, true),
  ]);
  return { ok, trackIndex: audioIdx };
}

/**
 * Place several audio items on ONE new audio track, each at its own sequence time (seconds).
 * The first is an insert past the last track (creates the track); the rest are overwrites on that track.
 * Returns {trackIndex, placed}.
 */
async function placeClipsOnNewTrack(project, sequence, clips) {
  const sorted = clips.filter((c) => c.item).sort((a, b) => a.seconds - b.seconds);
  if (!sorted.length) return { trackIndex: -1, placed: 0 };
  const editor = ppro.SequenceEditor.getEditor(sequence);
  const audioIdx = await sequence.getAudioTrackCount();
  const videoIdx = await sequence.getVideoTrackCount();
  const at = (s) => (s > 0 ? ppro.TickTime.createWithSeconds(s) : ppro.TickTime.TIME_ZERO);
  let placed = 0;
  const first = sorted[0];
  if (runLocked(project, `Phrase: add ${first.item.name}`, () => [
    editor.createInsertProjectItemAction(first.item, at(first.seconds), videoIdx, audioIdx, true),
  ])) placed++;
  for (const c of sorted.slice(1)) {
    const ok = runLocked(project, `Phrase: add ${c.item.name}`, () => [
      editor.createOverwriteItemAction(c.item, at(c.seconds), videoIdx, audioIdx),
    ]);
    if (ok) placed++;
  }
  return { trackIndex: audioIdx, placed };
}

/** Try to place an imported caption file on the timeline; returns false if the API refuses. */
async function placeCaptions(project, sequence, item, seconds) {
  try {
    const editor = ppro.SequenceEditor.getEditor(sequence);
    const videoIdx = await sequence.getVideoTrackCount();
    const audioIdx = await sequence.getAudioTrackCount();
    const t = seconds ? ppro.TickTime.createWithSeconds(seconds) : ppro.TickTime.TIME_ZERO;
    return runLocked(project, `Phrase: add captions ${item.name}`, () => [
      editor.createOverwriteItemAction(item, t, videoIdx, audioIdx),
    ]);
  } catch (e) {
    return false;
  }
}

/** Rename the audio track we just created, e.g. "DE-DE dub". */
async function nameAudioTrack(project, sequence, index, name) {
  try {
    const track = await sequence.getAudioTrack(index);
    if (track) runLocked(project, "Rename track", () => [track.createSetNameAction(name)]);
  } catch (_) {
    /* cosmetic */
  }
}

module.exports = {
  DEFAULT_PRESET_MAC,
  getContext,
  outputDir,
  renderSequence,
  selectedClipSource,
  getOrCreateBin,
  importIntoBin,
  placeAudioOnNewTrack,
  placeClipsOnNewTrack,
  ensureDir,
  placeCaptions,
  nameAudioTrack,
  readFile,
  writeFile,
  basename,
  safeName,
};
