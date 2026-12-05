/**
 * check-frontend.mjs
 * ------------------------------------------------------------------
 * A no-browser sanity harness for the Nastik AI web client.
 *
 *   node tools/check-frontend.mjs
 *
 * It answers the questions a browser would answer, without one:
 *   - does every script still parse?
 *   - did a raw control byte get written into a source file?
 *   - does every getElementById target actually exist in the markup?
 *   - is every CSS custom property that gets read also defined?
 *   - does every local asset the page asks for exist on disk?
 *   - does every theme, mode and accent the settings panel can set
 *     have styling behind it?
 *   - are the braces in the stylesheet balanced?
 *
 * Exit code is 0 when everything passes and 1 when anything fails, so
 * it can be wired into a commit hook or a CI step unchanged.
 * ------------------------------------------------------------------ */
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(root, "public");
const read = (file) => readFileSync(path.join(publicDir, file), "utf8");

const html = read("index.html");
const appJs = read("app.js");
const logoJs = read("nastik-logo.js");
const css = read("style.css");

let checks = 0;
let failures = 0;
const results = [];
const notes = [];

function ok(label, detail = "") {
  checks += 1;
  results.push(`  pass  ${label}${detail ? ` — ${detail}` : ""}`);
}

function fail(label, detail) {
  checks += 1;
  failures += 1;
  results.push(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
}

function assert(condition, label, detail) {
  if (condition) ok(label);
  else fail(label, detail);
}

function note(text) {
  notes.push(`  note  ${text}`);
}

/* 1 — every script parses ---------------------------------------- */
for (const file of ["app.js", "nastik-logo.js"]) {
  try {
    execFileSync(process.execPath, ["--check", path.join(publicDir, file)], { stdio: "pipe" });
    ok(`${file} parses`);
  } catch (error) {
    fail(`${file} parses`, String(error.stderr || error.message).split("\n").slice(0, 3).join(" "));
  }
}

/* 2 — no raw control bytes in source ----------------------------- */
for (const [name, source] of [["index.html", html], ["app.js", appJs], ["nastik-logo.js", logoJs], ["style.css", css]]) {
  const offenders = [];
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    const isAllowed = code === 9 || code === 10 || code === 13;
    if ((code < 32 && !isAllowed) || code === 127) {
      offenders.push(`0x${code.toString(16)} at offset ${index}`);
      if (offenders.length > 3) break;
    }
  }
  assert(offenders.length === 0, `${name} is free of raw control bytes`, offenders.join(", "));
}

/* 3 — getElementById targets exist ------------------------------- */
const markupIds = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
const wantedIds = new Set([...appJs.matchAll(/getElementById\("([^"]+)"\)/g)].map((match) => match[1]));
const unguarded = [];
for (const id of wantedIds) {
  if (markupIds.has(id)) continue;
  // A handful of ids belong to features that are deliberately dormant. That is
  // fine as long as every use of them is guarded, so only unguarded uses fail.
  const earlyReturn = new RegExp(`if \\(!els\\.${id}\\)`).test(appJs);
  const uses = appJs.split("\n").filter((line) => line.includes(`els.${id}`));
  const risky = uses.filter((line) => {
    if (line.includes(`els.${id}?.`)) return false;
    if (line.includes(`if (els.${id})`) || line.includes(`if (!els.${id})`)) return false;
    if (!new RegExp(`els\\.${id}\\s*[.[]`).test(line)) return false;
    return !earlyReturn;
  });
  if (risky.length) unguarded.push(`${id} (${risky.length} unguarded use${risky.length === 1 ? "" : "s"})`);
  else note(`#${id} is read by app.js but absent from the markup; every use is guarded`);
}
assert(unguarded.length === 0, `all ${wantedIds.size} getElementById targets are present or safely guarded`, unguarded.join(", "));

/* 4 — CSS custom properties are defined -------------------------- */
const defined = new Set();
for (const source of [css, html, appJs, logoJs]) {
  for (const match of source.matchAll(/(--[a-z0-9-]+)\s*:/gi)) defined.add(match[1]);
  for (const match of source.matchAll(/setProperty\(\s*['"](--[a-z0-9-]+)['"]/gi)) defined.add(match[1]);
}
const undefinedVars = new Set();
for (const source of [css, html, appJs, logoJs]) {
  for (const match of source.matchAll(/var\((--[a-z0-9-]+)\s*([,)])/gi)) {
    const hasFallback = match[2] === ",";
    if (!hasFallback && !defined.has(match[1])) undefinedVars.add(match[1]);
  }
}
assert(undefinedVars.size === 0, `every custom property read without a fallback is defined (${defined.size} defined)`, [...undefinedVars].join(", "));

/* 5 — local assets exist ---------------------------------------- */
const assetRefs = new Set();
for (const match of html.matchAll(/(?:src|href)="([^"#?]+)(?:\?[^"]*)?"/g)) {
  const ref = match[1];
  if (/^(https?:|data:|mailto:|\/\/)/.test(ref)) continue;
  assetRefs.add(ref);
}
for (const match of [...appJs.matchAll(/["'](logo-[a-z0-9.-]+)["']/gi), ...logoJs.matchAll(/'(logo-[a-z0-9.-]+)'/gi)]) {
  assetRefs.add(match[1]);
}
const missingAssets = [...assetRefs].filter((ref) => !existsSync(path.join(publicDir, ref)));
assert(missingAssets.length === 0, `all ${assetRefs.size} local assets exist`, missingAssets.join(", "));

/* 6 — every settable design value has styling ------------------- */
for (const axis of ["mode", "theme", "accent", "motion", "layout", "thread"]) {
  const values = new Set([...html.matchAll(new RegExp(`data-${axis}="([a-z0-9-]+)"`, "gi"))].map((match) => match[1]));
  if (!values.size) {
    note(`no data-${axis} options declared in the markup`);
    continue;
  }
  const styled = [...values].filter((value) => css.includes(`[data-${axis}="${value}"]`));
  assert(styled.length > 0, `the data-${axis} axis is wired into the stylesheet`, "no value has any rule behind it");
  for (const value of values) {
    if (!styled.includes(value)) note(`data-${axis}="${value}" has no dedicated rule; it relies on the defaults`);
  }
}

/* 7 — stylesheet braces balance --------------------------------- */
const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
const opens = (withoutComments.match(/\{/g) || []).length;
const closes = (withoutComments.match(/\}/g) || []).length;
assert(opens === closes, "stylesheet braces balance", `${opens} open vs ${closes} close`);

let depth = 0;
let wentNegative = false;
for (const character of withoutComments) {
  if (character === "{") depth += 1;
  else if (character === "}") {
    depth -= 1;
    if (depth < 0) wentNegative = true;
  }
}
assert(!wentNegative, "stylesheet never closes a block it did not open");

/* 8 — the critical path stays small ----------------------------- */
const eagerScripts = [...html.matchAll(/<script[^>]*src="([^"]+)"/g)].map((match) => match[1]);
const heavyEager = eagerScripts.filter((src) => /pdf\.js|mammoth|highlight\.js|mermaid/i.test(src));
assert(heavyEager.length === 0, "no heavy library is loaded up front", heavyEager.join(", "));
for (const library of ["hljs", "mermaid", "pdfjs", "mammoth"]) {
  assert(appJs.includes(`loadLibrary("${library}")`), `${library} is fetched on demand`);
}

/* 9 — answering never restyles the app -------------------------- */
// Hardik's standing rule: the base theme and the base artwork must look exactly
// the same mid-answer as they do at rest. Only the reply itself may move.
const BASE_TOKENS = [
  "--bg", "--surface", "--surface-2", "--surface-3", "--border",
  "--text", "--text-muted", "--text-faint",
  "--accent", "--accent-2", "--accent-soft",
  "--panel-bg", "--panel-border", "--shadow-soft",
  "--font-display", "--font-body", "--font-mono",
  "--radius", "--radius-sm", "--blur", "--ui-scale",
];
const STREAM_STATE = /\.is-generating|\.is-streaming|\[data-state="active"\]/;
const BRAND_ARTWORK = /\.logo-image|#brandLogo|\bnastik-logo\b/;

const rules = [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
const tokenOverrides = [];
const artworkOverrides = [];
for (const [, selector, body] of rules) {
  if (!STREAM_STATE.test(selector)) continue;
  for (const token of BASE_TOKENS) {
    if (new RegExp(`(^|[;\\s])${token}\\s*:`).test(body)) {
      tokenOverrides.push(`${selector.trim().split("\n")[0]} sets ${token}`);
    }
  }
  // A dedicated in-bubble instance is fine; the sidebar and hero marks are not.
  if (BRAND_ARTWORK.test(selector) && !/\.streaming-logo/.test(selector)) {
    artworkOverrides.push(selector.trim().split("\n")[0]);
  }
}
assert(tokenOverrides.length === 0, "no theme token is redefined while a reply streams", tokenOverrides.join("; "));
assert(artworkOverrides.length === 0, "the brand and hero artwork are untouched while a reply streams", artworkOverrides.join("; "));

const streamStart = appJs.indexOf("async function streamAssistantReply");
const streamEnd = appJs.indexOf("\n}\n", streamStart);
const streamBody = streamStart === -1 ? "" : appJs.slice(streamStart, streamEnd);
assert(streamStart !== -1, "streamAssistantReply is present");
const designWrites = [
  "applyDesignSettings(",
  "documentElement",
  "dataset.theme",
  "dataset.mode",
  "dataset.accent",
  "dataset.motion",
  "dataset.layout",
  "dataset.cat",
  '"--ui-scale"',
].filter((needle) => streamBody.includes(needle));
assert(designWrites.length === 0, "the streaming path writes no document-level design state", designWrites.join(", "));

/* 10 — declarations are well formed ----------------------------- */
// There is no CSS parser in this repo and no network to fetch one, so the
// stylesheet's syntax is only ever validated by the browser — silently, by
// dropping whatever it could not read. An unbalanced paren inside a
// color-mix() or a missing semicolon costs you the declaration *and* often
// the one after it, with no warning anywhere. This walks every innermost
// block and checks the shape of each declaration in it.
function splitDeclarations(body) {
  const parts = [];
  let depth = 0;
  let buffer = "";
  for (const character of body) {
    if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    if (character === ";" && depth === 0) {
      parts.push(buffer);
      buffer = "";
      continue;
    }
    buffer += character;
  }
  parts.push(buffer);
  return parts.map((part) => part.trim()).filter(Boolean);
}

const malformed = [];
for (const [, selector, body] of rules) {
  const label = selector.trim().split("\n").pop().slice(0, 48);
  for (const declaration of splitDeclarations(body)) {
    let depth = 0;
    for (const character of declaration) {
      if (character === "(") depth += 1;
      else if (character === ")") depth -= 1;
      if (depth < 0) break;
    }
    if (depth !== 0) {
      malformed.push(`${label}: unbalanced parentheses in "${declaration.slice(0, 44)}"`);
      continue;
    }
    const colon = declaration.indexOf(":");
    if (colon < 1) {
      malformed.push(`${label}: "${declaration.slice(0, 44)}" is not a property/value pair`);
      continue;
    }
    const property = declaration.slice(0, colon).trim();
    const value = declaration.slice(colon + 1).trim();
    if (!/^(--[\w-]+|[a-z-]+)$/i.test(property)) {
      malformed.push(`${label}: "${property}" is not a property name`);
    } else if (!value) {
      malformed.push(`${label}: "${property}" has no value`);
    }
  }
}
assert(malformed.length === 0, `all ${rules.length} style blocks parse as declarations`, malformed.slice(0, 4).join(" | "));

/* 11 — the glass treatment stays inside its own theme ------------ */
// The shipped default is retro. Everything in the liquid-glass section has to
// be unreachable from it, which means every selector in that section must
// either be scoped to html[data-theme="glass"] or be an inert base rule that
// paints nothing until glass turns it on.
const glassMarker = css.indexOf(" * Liquid glass");
// Back up to the comment's opening delimiter, otherwise slicing into the middle
// of the header leaves an unpaired "*/" and the comment stripper below hands
// prose to the selector scanner.
const glassStart = glassMarker === -1 ? -1 : css.lastIndexOf("/*", glassMarker);
if (glassStart === -1) {
  note("no liquid-glass section found in the stylesheet");
} else {
  const glassEnd = css.indexOf("/* Responsive */", glassStart);
  const glassSection = css.slice(glassStart, glassEnd === -1 ? css.length : glassEnd).replace(/\/\*[\s\S]*?\*\//g, "");
  const INERT_BASE = /^\.glass-specular$/;
  const leaks = [];
  let glassRules = 0;
  for (const [, selector] of glassSection.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    glassRules += 1;
    for (const part of selector.split(",").map((piece) => piece.trim()).filter(Boolean)) {
      if (/^@(supports|media)/.test(part)) continue;
      if (part.includes('[data-theme="glass"]')) continue;
      if (INERT_BASE.test(part)) continue;
      leaks.push(part);
    }
  }
  assert(leaks.length === 0, `all ${glassRules} liquid-glass rules are unreachable from the default theme`, leaks.join(", "));
  const inert = glassSection.match(/\.glass-specular\s*\{([^}]*)\}/);
  assert(
    !!inert && /display:\s*none/.test(inert[1]) && /opacity:\s*0/.test(inert[1]),
    "the specular layer paints nothing until the glass theme enables it",
    inert ? "base rule is missing display:none or opacity:0" : "no base .glass-specular rule",
  );
}

/* 12 — the Thread's geometry actually holds up ------------------- */
// The Thread is the one piece of this front end that is real arithmetic, and
// arithmetic is the one thing a browser will happily render as nothing at all
// rather than complain about: a single NaN in a path's d attribute and the
// whole line silently disappears. The pure functions are lifted straight out
// of app.js — same source, no copy to drift — and exercised here.
function liftFunction(name) {
  const start = appJs.indexOf(`function ${name}(`);
  if (start === -1) return null;
  let depth = 0;
  let seenBrace = false;
  for (let i = appJs.indexOf("{", start); i < appJs.length; i += 1) {
    if (appJs[i] === "{") { depth += 1; seenBrace = true; }
    else if (appJs[i] === "}") depth -= 1;
    if (seenBrace && depth === 0) return appJs.slice(start, i + 1);
  }
  return null;
}

const wobbleConstant = appJs.match(/const THREAD_WOBBLE = ([\d.]+)/);
const lifted = ["threadNoise", "threadSmoothPath", "threadPoints"].map((name) => [name, liftFunction(name)]);
const missing = lifted.filter(([, source]) => !source).map(([name]) => name);

if (missing.length || !wobbleConstant) {
  fail("the Thread's geometry functions are present", [...missing, wobbleConstant ? "" : "THREAD_WOBBLE"].filter(Boolean).join(", "));
} else {
  ok("the Thread's geometry functions are present");
  const round1Source = appJs.match(/const round1 = [^;]+;/);
  const sandbox = new Function(`
    const THREAD_WOBBLE = ${wobbleConstant[1]};
    ${round1Source ? round1Source[0] : "const round1 = (n) => Math.round(n * 10) / 10;"}
    ${lifted.map(([, source]) => source).join("\n")}
    return { threadNoise, threadSmoothPath, threadPoints };
  `)();

  // A plausible conversation: alternating sides, answers taller than questions.
  const anchors = [];
  let y = 40;
  for (let i = 0; i < 9; i += 1) {
    const isUser = i % 2 === 0;
    anchors.push({ isUser, x: isUser ? 889 : 11, y });
    y += isUser ? 74 : 320;
  }

  const first = sandbox.threadPoints(anchors);
  const second = sandbox.threadPoints(anchors);
  const d = sandbox.threadSmoothPath(first.points);

  assert(first.points.length > anchors.length, "the Thread samples intermediate points between turns", `${first.points.length} points for ${anchors.length} turns`);
  assert(
    first.points.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y)),
    "every point on the Thread is a finite number",
  );
  const descending = first.points.every((point, i) => i === 0 || point.y >= first.points[i - 1].y);
  assert(descending, "the Thread only ever travels downwards", "a sampled point moved back up the page");
  assert(
    JSON.stringify(first.points) === JSON.stringify(second.points),
    "redrawing the Thread produces the identical line",
    "the wobble is not deterministic, so it would writhe on every mid-answer redraw",
  );

  // anchorIndex is what the hover highlight slices on. If it is off by one the
  // wrong span lights up, which is the sort of bug that survives a long time.
  const mismatched = anchors
    .map((anchor, i) => {
      const point = first.points[first.anchorIndex[i]];
      return point && Math.abs(point.x - anchor.x) < 0.01 && Math.abs(point.y - anchor.y) < 0.01 ? null : i;
    })
    .filter((i) => i !== null);
  assert(mismatched.length === 0, `all ${anchors.length} turns map to their own point on the Thread`, `turns ${mismatched.join(", ")} do not`);

  assert(/^M [\d.-]+ [\d.-]+( C [\d.,\s-]+)+$/.test(d) && !/NaN|Infinity|undefined/.test(d), "the Thread's path data is a well formed curve", d.slice(0, 60));

  // The hover highlight reuses the same smoothing over a slice.
  const span = sandbox.threadSmoothPath(first.points.slice(first.anchorIndex[0], first.anchorIndex[1] + 1));
  assert(span.startsWith(`M ${Math.round(anchors[0].x * 10) / 10} `), "a highlighted span starts on the turn it belongs to", span.slice(0, 40));
}

// The injected markup is written as a string, so nothing checks its shape.
const svgMarkup = appJs.slice(appJs.indexOf("function buildThreadSvg"), appJs.indexOf("function measureThreadAnchors"));
const openTags = [...svgMarkup.matchAll(/<([a-zA-Z]+)(?=[\s>])/g)].map((match) => match[1]);
const selfClosed = (svgMarkup.match(/\/>/g) || []).length;
const closeTags = [...svgMarkup.matchAll(/<\/([a-zA-Z]+)>/g)].map((match) => match[1]);
assert(
  openTags.length === selfClosed + closeTags.length,
  "the Thread's injected SVG markup closes every element it opens",
  `${openTags.length} opened, ${selfClosed} self-closed, ${closeTags.length} closed`,
);
assert(css.includes("url(#threadInk)") && svgMarkup.includes('id="threadInk"'), "the Thread's gradient is defined where the stylesheet looks for it");

/* 13 — every settings axis reaches something real ---------------- */
// This one exists because three separate controls in the settings panel were
// found wired to nothing: "Background orbs" and "Show avatars" both wrote an
// html[data-*] attribute that no rule or element answered, and .msg-name had
// thirteen lines of styling behind an element that was never rendered. From
// the outside all three looked like working features. A class named in a
// data-* scoped rule is a promise that such an element exists somewhere.
const axisClasses = new Map();
for (const [, selector] of rules) {
  for (const part of selector.split(",")) {
    if (!part.includes("html[data-")) continue;
    for (const match of part.matchAll(/\.([A-Za-z][A-Za-z0-9_-]*)/g)) {
      if (!axisClasses.has(match[1])) axisClasses.set(match[1], part.trim().slice(0, 56));
    }
  }
}
const orphanClasses = [...axisClasses]
  .filter(([name]) => !html.includes(name) && !appJs.includes(name) && !logoJs.includes(name))
  .map(([name, where]) => `.${name} (${where})`);
assert(
  orphanClasses.length === 0,
  `all ${axisClasses.size} classes targeted by a design axis exist in the app`,
  orphanClasses.join("; "),
);

// The other half of the same promise, from the other direction: an axis that
// app.js writes onto <html> but that nothing in the stylesheet ever reads is a
// dead toggle, which is exactly how the orbs sat inert.
const writtenAxes = new Set(
  [...appJs.matchAll(/root\.dataset\.([a-zA-Z]+)\s*=/g)].map((match) => match[1].toLowerCase()),
);
const unreadAxes = [...writtenAxes].filter((axis) => !css.includes(`[data-${axis}`));
assert(
  unreadAxes.length === 0,
  `all ${writtenAxes.size} axes app.js sets on <html> are read by the stylesheet`,
  unreadAxes.map((axis) => `data-${axis}`).join(", "),
);

/* 14 — the continuous animations stay compositor friendly -------- */
// "Rich, not cheap" is the standing brief, so the cost has to come out of how
// things animate rather than out of deleting them. An infinite animation that
// touches a layout or paint property pays for itself every frame the tab is in
// front; the four that do are known and named here, so a fifth has to be a
// deliberate decision rather than an accident.
const COMPOSITOR_SAFE = new Set(["transform", "opacity", "offset-distance", "offset-path", "filter"]);
const KNOWN_REPAINTERS = new Set([
  "panelBorderShimmer", // a 1px masked rim; the sweep is the house style
  "edgeShimmer",        // same idiom, on the composer
  "brandLetterShine",   // the wordmark, which is not mine to re-cut
  "routing-infinity",   // a stroke dash on a 20px glyph, only while routing
]);
const keyframeCosts = new Map();
for (const match of withoutComments.matchAll(/@keyframes\s+([A-Za-z0-9_-]+)\s*\{/g)) {
  let index = match.index + match[0].length;
  let depth = 1;
  while (index < withoutComments.length && depth > 0) {
    if (withoutComments[index] === "{") depth += 1;
    else if (withoutComments[index] === "}") depth -= 1;
    index += 1;
  }
  const body = withoutComments.slice(match.index + match[0].length, index - 1);
  const pricey = [...new Set([...body.matchAll(/([a-z-]+)\s*:/g)].map((hit) => hit[1]))]
    .filter((property) => !COMPOSITOR_SAFE.has(property));
  if (pricey.length) keyframeCosts.set(match[1], pricey);
}
const newRepainters = [...keyframeCosts]
  .filter(([name]) => !KNOWN_REPAINTERS.has(name))
  .map(([name, pricey]) => `${name} animates ${pricey.join(", ")}`);
assert(
  newRepainters.length === 0,
  `every keyframe outside the ${KNOWN_REPAINTERS.size} known exceptions is transform/opacity only`,
  newRepainters.join("; "),
);
for (const name of KNOWN_REPAINTERS) {
  if (!keyframeCosts.has(name) && !withoutComments.includes(`@keyframes ${name}`)) {
    note(`${name} is listed as a known repainter but no longer exists; the exception can be dropped`);
  }
}

// A backgrounded tab and a reduced-motion request should both cost nothing.
// The 0.001ms trick alone does not stop an infinite animation — it just runs it
// at a clamped rate forever — so the iteration cap has to be there too.
assert(
  /html\[data-tab-hidden\][\s\S]{0,160}animation-play-state:\s*paused/.test(css),
  "a hidden tab pauses every animation on the page",
);
const reduced = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
assert(
  !!reduced && /animation-iteration-count:\s*1/.test(reduced[1]),
  "reduced motion actually settles the infinite animations",
  reduced ? "the block caps duration but not iteration count" : "no reduced-motion block",
);

// The streaming path does not query for the nodes it writes into — it reads two
// expando properties off the message wrapper. Nothing else in the codebase
// references them, so renaming or dropping either one would break answering
// itself while every other check still passed.
for (const handle of ["_contentEl", "_thinkingEl"]) {
  const assigned = new RegExp(`wrap\\.${handle}\\s*=`).test(appJs);
  const consumed = new RegExp(`lastEl\\.${handle}`).test(appJs);
  assert(assigned && consumed, `the streaming path's ${handle} handle is both set and read`, assigned ? "set but never read" : "read but never set");
}

/* 16 — every animation actually resolves ------------------------- */
// A misspelt animation name is the quietest failure in CSS: the declaration is
// valid, the browser keeps it, and nothing moves. Nothing warns, because as far
// as the parser is concerned `animation: ambeintDrift 74s` is a perfectly good
// custom-ident. So every animation declaration has to name a keyframe that
// exists, and every keyframe that exists has to be reachable from something.
const definedKeyframes = new Set(
  [...withoutComments.matchAll(/@keyframes\s+([A-Za-z0-9_-]+)\s*\{/g)].map((match) => match[1]),
);
const ANIMATION_KEYWORDS = new Set([
  "ease", "ease-in", "ease-out", "ease-in-out", "linear", "step-start", "step-end",
  "infinite", "alternate", "alternate-reverse", "reverse", "normal",
  "forwards", "backwards", "both", "none", "paused", "running",
  "initial", "inherit", "unset", "revert",
]);
const usedKeyframes = new Set();
const unresolvedAnimations = [];
for (const match of withoutComments.matchAll(/\banimation(?:-name)?\s*:\s*([^;}]+)/g)) {
  const value = match[1].replace(/!important/g, "").trim();
  // `animation: none` is a reset, and a var() is resolved at use time by a rule
  // this file cannot see from here.
  if (!value || value === "none" || value.includes("var(")) continue;
  const candidates = value
    .split(/[\s,]+/)
    .filter(Boolean)
    .filter((token) => !ANIMATION_KEYWORDS.has(token) && !/^-?[\d.]/.test(token) && !token.includes("("));
  const resolved = candidates.filter((token) => definedKeyframes.has(token));
  resolved.forEach((name) => usedKeyframes.add(name));
  if (!resolved.length) unresolvedAnimations.push(`${value.slice(0, 52)} (tried ${candidates.join(", ") || "nothing"})`);
}
assert(
  unresolvedAnimations.length === 0,
  `all ${usedKeyframes.size} animations name a @keyframes that exists`,
  unresolvedAnimations.slice(0, 4).join(" | "),
);
const orphanKeyframes = [...definedKeyframes].filter((name) => !usedKeyframes.has(name) && !appJs.includes(name));
assert(
  orphanKeyframes.length === 0,
  `all ${definedKeyframes.size} keyframes are reached by something`,
  orphanKeyframes.join(", "),
);

// The calm setting slows the page down with `!important` on class selectors —
// and `!important` on a class does not reach that element's ::before or
// ::after. The ambience orbs carry their lighting on both pseudo-elements, so
// slowing only the body would leave the highlights sliding at full speed across
// spheres that had almost stopped. Any future rule with the same shape has the
// same hole, so it is checked structurally rather than by name.
const subtleSlowed = new Set();
for (const [, selector, body] of rules) {
  if (!selector.includes('data-motion="subtle"') || !/animation-duration/.test(body)) continue;
  for (const part of selector.split(",")) subtleSlowed.add(part.trim());
}
const slowedClasses = new Set();
for (const selector of subtleSlowed) {
  if (/::?(before|after)\b/.test(selector)) continue;
  const classes = [...selector.matchAll(/\.([A-Za-z][A-Za-z0-9_-]*)/g)].map((match) => match[1]);
  if (classes.length) slowedClasses.add(classes[classes.length - 1]);
}
const pseudoGaps = [];
for (const className of slowedClasses) {
  for (const pseudo of ["before", "after"]) {
    const carriesLoop = rules.some(([, selector, body]) =>
      new RegExp(`\\.${className}::?${pseudo}(\\s|,|$)`).test(selector) && /animation\s*:[^;]*infinite/.test(body),
    );
    if (!carriesLoop) continue;
    const covered = [...subtleSlowed].some((selector) => selector.includes(`.${className}`) && selector.includes(pseudo));
    if (!covered) pseudoGaps.push(`.${className}::${pseudo}`);
  }
}
assert(
  pseudoGaps.length === 0,
  `the calm motion setting reaches the pseudo-elements of all ${slowedClasses.size} classes it slows`,
  pseudoGaps.join(", "),
);

/* 17 — Beautify off is the plain terminal ------------------------ */
// One switch has to take the whole decorative layer with it: the drawn line, its
// glow, and the drifting orbs. The orbs are put away from the thread axis rather
// than by writing data-ambience="off" as well, which means the rule doing it
// sits next to a near-identical one and looks like a duplicate worth tidying.
// It is not a duplicate — it is the product rule.
assert(
  rules.some(([, selector, body]) =>
    /html\[data-thread="off"\][^,{]*\.ambient\b/.test(selector) && /display\s*:\s*none/.test(body)),
  "turning Beautify off also puts the background orbs away",
);
assert(
  /dataset\.thread === "off"/.test(appJs),
  "the Thread stops drawing when its axis is off",
);
// The other half of that decision: Beautify must never write the orb setting,
// only override its effect, so the preference is still there when Beautify comes
// back on. One writer means no second place can quietly clobber it.
const ambienceWrites = [...appJs.matchAll(/state\.settings\.ambience\s*=/g)].length;
assert(
  ambienceWrites === 1,
  "the orb preference has exactly one writer, so Beautify cannot clobber it",
  `${ambienceWrites} assignments to state.settings.ambience`,
);

/* report --------------------------------------------------------- */
console.log(results.join("\n"));
if (notes.length) console.log(`\n${notes.join("\n")}`);
console.log(`\n${checks - failures}/${checks} checks passed.`);
process.exit(failures ? 1 : 0);
