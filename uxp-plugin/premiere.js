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

function sequenceGuid(sequence) {
  try {
    return sequence.guid.toString();
  } catch (_) {
    return "";
  }
}

/**
 * Find the sequence a job was sent from (by guid, then by name) and make it the active one,
 * so results land where the source came from even if another sequence is open now.
 */
async function findJobSequence(project, job) {
  const active = await project.getActiveSequence();
  let seqs = [];
  try {
    seqs = (await project.getSequences()) || [];
  } catch (_) {}
  let seq =
    (job.sequenceGuid && seqs.find((s) => sequenceGuid(s) === job.sequenceGuid)) ||
    (job.sequenceName && seqs.find((s) => s.name === job.sequenceName)) ||
    null;
  if (!seq) return { sequence: active, matched: false };
  if (!active || sequenceGuid(active) !== sequenceGuid(seq)) {
    try {
      await project.openSequence(seq);
    } catch (_) {}
    try {
      await project.setActiveSequence(seq);
    } catch (_) {}
  }
  return { sequence: seq, matched: true };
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

/** Find or create a bin by name, under `parent` (a FolderItem) or the project root. */
async function getOrCreateBin(project, name, parent) {
  const root = parent || (await project.getRootItem());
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

/**
 * Like importIntoBin, but a file that's already in the bin (same name) is reused and re-read
 * from disk instead of imported again, so re-fetching doesn't pile up duplicates.
 */
async function importOrReuse(project, bin, filePaths) {
  const existing = await bin.getItems();
  const byName = (fname) => existing.find((it) => it.name === fname || it.name === fname.replace(/\.[^.]+$/, ""));
  const missing = filePaths.filter((p) => !byName(basename(p)));
  const imported = missing.length ? await importIntoBin(project, bin, missing) : [];
  const out = [];
  for (const p of filePaths) {
    const old = byName(basename(p));
    if (old) {
      try {
        await ppro.ClipProjectItem.cast(old).refreshMedia();
      } catch (_) {}
      out.push({ item: old, reused: true });
    } else {
      out.push({ item: imported[missing.indexOf(p)] || null, reused: false });
    }
  }
  return out;
}

/** Index of the audio track with this name, or -1. */
async function findAudioTrack(sequence, name) {
  const n = await sequence.getAudioTrackCount();
  for (let i = 0; i < n; i++) {
    const t = await sequence.getAudioTrack(i);
    if (t && t.name === name) return i;
  }
  return -1;
}

/** Remove every clip on an audio track (no ripple). Returns how many were removed, or -1 on failure. */
async function clearAudioTrack(project, sequence, index) {
  const C = ppro.Constants;
  const track = await sequence.getAudioTrack(index);
  const items = (await track.getTrackItems(C.TrackItemType ? C.TrackItemType.CLIP : 1, false)) || [];
  if (!items.length) return 0;
  const editor = ppro.SequenceEditor.getEditor(sequence);
  const audio = C.MediaType && C.MediaType.AUDIO !== undefined ? C.MediaType.AUDIO : 3;
  let ok = false;
  try {
    ppro.TrackItemSelection.createEmptySelection((sel) => {
      for (const it of items) sel.addItem(it, true);
      ok = runLocked(project, "Phrase: clear track", () => [editor.createRemoveItemsAction(sel, false, audio, false)]);
    });
  } catch (_) {
    ok = false;
  }
  return ok ? items.length : -1;
}

/**
 * Put audio clips on the track called `trackName`, each at its own sequence time (seconds).
 * If that track exists (an earlier fetch), its clips are replaced; otherwise a new track is
 * created past the last one and named. Returns {trackIndex, placed, replaced}.
 */
async function placeClipsOnNamedTrack(project, sequence, clips, trackName) {
  const sorted = clips.filter((c) => c.item).sort((a, b) => a.seconds - b.seconds);
  if (!sorted.length) return { trackIndex: -1, placed: 0, replaced: false };
  const editor = ppro.SequenceEditor.getEditor(sequence);
  const videoIdx = await sequence.getVideoTrackCount();
  const at = (s) => (s > 0 ? ppro.TickTime.createWithSeconds(s) : ppro.TickTime.TIME_ZERO);
  const overwrite = (c, idx) =>
    runLocked(project, `Phrase: add ${c.item.name}`, () => [
      editor.createOverwriteItemAction(c.item, at(c.seconds), videoIdx, idx),
    ]);

  let idx = await findAudioTrack(sequence, trackName);
  let replaced = false;
  let rest = sorted;
  let placed = 0;
  if (idx >= 0 && (await clearAudioTrack(project, sequence, idx)) >= 0) {
    replaced = true;
  } else {
    // New track: an insert past the last track creates it.
    idx = await sequence.getAudioTrackCount();
    const first = sorted[0];
    if (runLocked(project, `Phrase: add ${first.item.name}`, () => [
      editor.createInsertProjectItemAction(first.item, at(first.seconds), videoIdx, idx, true),
    ])) placed++;
    rest = sorted.slice(1);
    await nameAudioTrack(project, sequence, idx, trackName);
  }
  for (const c of rest) if (overwrite(c, idx)) placed++;
  return { trackIndex: idx, placed, replaced };
}

/** Index of a caption track that already holds a clip from a project item with this name, or -1. */
async function findCaptionTrackWith(sequence, itemName) {
  try {
    const n = await sequence.getCaptionTrackCount();
    const clipType = ppro.Constants.TrackItemType ? ppro.Constants.TrackItemType.CLIP : 1;
    const stem = itemName.replace(/\.[^.]+$/, "");
    for (let i = 0; i < n; i++) {
      const t = await sequence.getCaptionTrack(i);
      const items = (await t.getTrackItems(clipType, false)) || [];
      for (const it of items) {
        const pi = await it.getProjectItem();
        if (pi && (pi.name === itemName || pi.name === stem)) return i;
      }
    }
  } catch (_) {}
  return -1;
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

async function captionTrackCount(sequence) {
  try {
    return await sequence.getCaptionTrackCount();
  } catch (_) {
    return -1;
  }
}

/**
 * Try to put an imported caption file on a new caption track. There's no "create caption track"
 * call in the UXP API, so we make an edit with the caption item and then check that a caption
 * track actually appeared (Premiere can report success for an edit that does nothing).
 * Returns {ok, method, before, after, tried}.
 */
async function placeCaptions(project, sequence, item, seconds) {
  const editor = ppro.SequenceEditor.getEditor(sequence);
  const t = seconds ? ppro.TickTime.createWithSeconds(seconds) : ppro.TickTime.TIME_ZERO;
  const before = await captionTrackCount(sequence);
  const tried = [];
  // Premiere 27.1 Beta accepts this edit but creates no caption track (an insert edit behaves the
  // same and could shift clips, so it isn't tried). Kept, with the check, in case a later build allows it.
  const attempts = [["overwrite", (v, a) => editor.createOverwriteItemAction(item, t, v, a)]];
  for (const [method, make] of attempts) {
    let accepted = false;
    try {
      const videoIdx = await sequence.getVideoTrackCount();
      const audioIdx = await sequence.getAudioTrackCount();
      accepted = runLocked(project, `Phrase: add captions ${item.name}`, () => [make(videoIdx, audioIdx)]);
    } catch (e) {
      tried.push(`${method}: ${e.message || e}`);
      continue;
    }
    await sleep(300);
    const after = await captionTrackCount(sequence);
    tried.push(`${method}: ${accepted ? "accepted" : "refused"}, caption tracks ${before}→${after}`);
    if (after > before) return { ok: true, method, before, after, tried };
  }
  return { ok: false, before, after: await captionTrackCount(sequence), tried };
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
  sequenceGuid,
  findJobSequence,
  importOrReuse,
  placeClipsOnNamedTrack,
  findCaptionTrackWith,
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
