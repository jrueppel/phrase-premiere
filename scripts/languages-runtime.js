"use strict";
/*
 * Runtime half of shared/languages.js (appended after the generated data by build-languages.js).
 * Expects LANGUAGES, BASE_NAMES, DEFAULTS, ALIASES, DUBBING in scope. No Intl or TextEncoder needed (UXP-safe).
 */

const BY_CODE = {};
for (const [code, name] of LANGUAGES) BY_CODE[code] = name;

function norm(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[_]/g, "-")
    .replace(/[()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nameOf(code) {
  return BY_CODE[code] || code;
}

/** All codes for a base language, default first, then plain base, then the rest alphabetically by name. */
function variantsOf(base) {
  const def = DEFAULTS[base];
  return LANGUAGES.filter(([c]) => c === base || c.startsWith(base + "-"))
    .map(([c]) => c)
    .sort((a, b) => (a === def ? -1 : b === def ? 1 : a === base ? -1 : b === base ? 1 : nameOf(a).localeCompare(nameOf(b))));
}

function result(code, how, alternatives) {
  const base = code.split("-")[0];
  const alts = (alternatives || variantsOf(base)).filter((c) => c !== code).slice(0, 12);
  return { input: "", code, name: nameOf(code), how, alternatives: alts.map((c) => ({ code: c, name: nameOf(c) })) };
}

/**
 * Resolve one user entry ("French", "fr-CA", "brazil", "germ") to a Phrase code.
 * Returns {input, code, name, how: "code"|"name"|"language"|"alias"|"fuzzy", alternatives:[{code,name}]}
 * or {input, code: null, suggestions:[...]} when nothing fits.
 */
function resolveLanguage(input) {
  const raw = String(input || "").trim();
  const q = norm(raw);
  if (!q) return null;
  let r = null;

  // 1. exact code (fr-ca, FR_CA, zh-Hans)
  if (BY_CODE[q]) r = result(q, "code");
  // 2. base code ("fr") -> keep as typed but offer regional variants
  // 3. alias ("brazilian", "latam spanish")
  if (!r && ALIASES[q]) r = result(ALIASES[q], "alias");
  // 4. language name ("french") -> default regional code
  if (!r) {
    const base = Object.keys(BASE_NAMES).find((b) => norm(BASE_NAMES[b]) === q);
    if (base) r = result(DEFAULTS[base] || base, "language");
  }
  // 5. full display name ("canadian french", "french (canada)")
  if (!r) {
    const hit = LANGUAGES.find(([, n]) => norm(n) === q);
    if (hit) r = result(hit[0], "name");
  }
  // 6. fuzzy: every typed word is a prefix of a word in the name (or the code)
  if (!r) {
    const words = q.split(" ");
    const scored = [];
    for (const [code, name] of LANGUAGES) {
      const hay = norm(name).split(" ").concat(code.split("-"));
      if (!words.every((w) => hay.some((h) => h.startsWith(w)))) continue;
      const base = code.split("-")[0];
      let score = norm(name).length;
      if (DEFAULTS[base] === code) score -= 100; // prefer the main regional variant
      if (code === base) score -= 50;
      scored.push([score, code]);
    }
    scored.sort((a, b) => a[0] - b[0]);
    if (scored.length) r = result(scored[0][1], "fuzzy", scored.slice(1, 13).map((s) => s[1]));
  }
  if (!r) return { input: raw, code: null, name: null, how: "none", alternatives: [] };
  r.input = raw;
  return r;
}

/** Split "French, German; es-419\nbrazil" into entries and resolve each. */
function resolveLanguageList(text) {
  return String(text || "")
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(resolveLanguage);
}

/**
 * Can this TTS engine dub this code? true / false / null (unknown engine).
 * ElevenLabs works per base language; Azure needs a listed locale (a bare base matches any of its locales).
 */
function dubbingSupport(code, engine) {
  const d = DUBBING[engine];
  if (!d || !d.langs.length) return null;
  const c = code.toLowerCase();
  const base = c.split("-")[0];
  if (d.mode === "base") {
    const alias = { nb: "no", no: "nb", tl: "fil", fil: "tl", jv: "jw" }[base] || base;
    return d.langs.includes(base) || d.langs.includes(alias);
  }
  const azure = { "no-no": "nb-no", no: "nb", "tl-ph": "fil-ph", tl: "fil", "zh-hant": "zh-tw", "zh-hans": "zh-cn", "zh-hant-tw": "zh-tw", "zh-hans-cn": "zh-cn" }[c] || c;
  if (d.langs.includes(azure)) return true;
  const ab = azure.split("-")[0];
  if (azure === ab) return d.langs.some((l) => l.startsWith(ab + "-"));
  return false;
}

module.exports = { LANGUAGES, DEFAULTS, resolveLanguage, resolveLanguageList, dubbingSupport, languageName: nameOf, variantsOf };
