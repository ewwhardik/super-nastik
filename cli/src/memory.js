// Project memory: the facts a session should still know tomorrow. Three layers of
// plain Markdown, read in priority order, so a user can keep a standing instruction
// in one file and let the agent add dated notes of its own beside it.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { estimateTokens } from "./context.js";

export const ROOT_FILE = "NASTIK.md";
export const STATE_DIR_NAME = ".super-nastik";
export const NOTES_DIR_NAME = "memory";
// Three levels of imports is deep enough for a brief that splits itself up and
// shallow enough that a mistake cannot pull a whole documentation tree into the prompt.
export const MAX_IMPORT_DEPTH = 3;
export const DEFAULT_BUDGET = 2000;
export const SCOPES = ["global", "root", "note"];

// A whole line of the form @docs/style.md, and nothing else on that line, so an email
// address or a decorator in a code fence is never mistaken for an import.
const IMPORT_LINE = /^\s*@([A-Za-z0-9_.\-/\\]+\.md)\s*$/;
const BULLET = /^\s*[-*]\s+(?:\d{4}-\d{2}-\d{2}\s+)?/;

const toPosix = (value) => String(value).split(path.sep).join("/");
const keyOf = (abs) => (process.platform === "win32" ? path.resolve(abs).toLowerCase() : path.resolve(abs));
const collapse = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const today = (at = new Date()) => at.toISOString().slice(0, 10);

// The home directory is read from the configuration, never from the environment at
// call time, so a test can point the global layer at a temporary folder.
export function globalDirOf(config) {
  const fromConfig = config?.paths?.globalDir;
  return fromConfig ? path.resolve(fromConfig) : path.join(os.homedir(), STATE_DIR_NAME);
}

export function projectDirOf(workspace, config) {
  const fromConfig = config?.paths?.projectDir;
  if (fromConfig) return path.resolve(fromConfig);
  if (workspace?.stateDir) return path.resolve(workspace.stateDir);
  return path.join(workspace?.primary || process.cwd(), STATE_DIR_NAME);
}

export function notesDirOf(workspace, config) {
  return path.join(projectDirOf(workspace, config), NOTES_DIR_NAME);
}

export function budgetOf(config) {
  const wanted = Number(config?.memoryBudget);
  return Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : DEFAULT_BUDGET;
}

// A short label for a memory file. Inside an attached folder the workspace already
// knows how to name it; the global layer is named after the home folder it lives in.
export function displayOf(workspace, config, abs) {
  if (workspace?.contains?.(abs)) return workspace.display(abs);
  const globalDir = globalDirOf(config);
  const inside = path.relative(globalDir, abs);
  if (inside && !inside.startsWith("..") && !path.isAbsolute(inside)) return `~/${STATE_DIR_NAME}/${toPosix(inside)}`;
  return toPosix(abs);
}

async function readText(workspace, abs) {
  try {
    if (workspace?.contains?.(abs)) return await workspace.readFile(abs);
    return await fs.readFile(abs, "utf8");
  } catch { return null; }
}

async function writeText(workspace, abs, text) {
  if (workspace?.contains?.(abs)) return workspace.writeFile(abs, text);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, text, "utf8");
  return { bytes: Buffer.byteLength(text, "utf8"), backup: null };
}

// Every memory file that could exist, lowest priority first: the global brief, then a
// brief in each attached folder, then the project's own dated notes.
export async function memorySources({ workspace, config } = {}) {
  const sources = [{ scope: "global", file: path.join(globalDirOf(config), ROOT_FILE) }];
  for (const root of workspace?.roots || []) sources.push({ scope: "root", file: path.join(root, ROOT_FILE) });
  const notesDir = notesDirOf(workspace, config);
  const names = (await fs.readdir(notesDir).catch(() => []))
    .filter((name) => name.toLowerCase().endsWith(".md"))
    .sort((a, b) => a.localeCompare(b));
  for (const name of names) sources.push({ scope: "note", file: path.join(notesDir, name) });
  return sources.map((source) => ({ ...source, rel: displayOf(workspace, config, source.file) }));
}

// Read one memory file and splice in whatever it imports. A file that is already on
// the path is reported instead of followed, which is what stops a cycle; the same goes
// for an import that sits deeper than the limit allows.
export async function expandFile(file, { workspace, config, seen = new Set([keyOf(file)]), depth = 0 } = {}) {
  const raw = await readText(workspace, file);
  if (raw === null) return null;
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  const imported = [];
  for (const line of lines) {
    const match = line.match(IMPORT_LINE);
    if (!match) { out.push(line); continue; }
    const wanted = match[1];
    const target = path.resolve(path.dirname(file), wanted);
    if (seen.has(keyOf(target))) {
      out.push(`[Memory import skipped: ${wanted} is already part of this file, so the loop stops here.]`);
      continue;
    }
    if (depth >= MAX_IMPORT_DEPTH) {
      out.push(`[Memory import skipped: ${wanted} is more than ${MAX_IMPORT_DEPTH} levels of imports away.]`);
      continue;
    }
    seen.add(keyOf(target));
    const child = await expandFile(target, { workspace, config, seen, depth: depth + 1 });
    if (!child) {
      out.push(`[Memory import missing: ${wanted} could not be read.]`);
      continue;
    }
    out.push(child.text.trimEnd());
    imported.push(target, ...child.imported);
  }
  return { text: out.join("\n"), imported };
}

// Every memory file that exists, imports included, so search and the status panel
// account for the same set of files the prompt was built from.
export async function memoryFiles({ workspace, config } = {}) {
  const rows = [];
  const seenAll = new Set();
  for (const source of await memorySources({ workspace, config })) {
    const expanded = await expandFile(source.file, { workspace, config });
    if (!expanded) continue;
    for (const file of [source.file, ...expanded.imported]) {
      if (seenAll.has(keyOf(file))) continue;
      seenAll.add(keyOf(file));
      rows.push({ scope: source.scope, file, rel: displayOf(workspace, config, file) });
    }
  }
  return rows;
}

function renderBlocks(blocks) {
  return blocks.map((block) => `## ${block.rel} (${block.scope})\n${block.text}`).join("\n\n");
}

function trimNote(dropped, ceiling) {
  const names = dropped.map((block) => block.rel).join(", ");
  return `[Memory was trimmed to fit a ${ceiling} token budget. Left out, lowest priority first: ${names}. Ask for a file by name if you need it.]`;
}

function clipBlock(block, ceiling) {
  const lines = block.text.split("\n");
  let kept = lines;
  while (kept.length > 1 && estimateTokens(renderBlocks([{ ...block, text: kept.join("\n") }])) > ceiling) {
    kept = kept.slice(0, Math.max(1, Math.floor(kept.length * 0.8)));
  }
  const removed = lines.length - kept.length;
  if (!removed) return { block, removed: 0 };
  const text = `${kept.join("\n")}\n[The last ${removed} lines of this file were left out to fit the token budget.]`;
  return { block: { ...block, text, tokens: estimateTokens(text) }, removed };
}

// The memory the model is told about, in one string, never larger than the budget.
// Priority runs global, then each attached folder's brief, then the project's notes,
// so the most specific memory is both last in the text and last to be dropped.
export async function loadMemory({ workspace, config, budget } = {}) {
  const ceiling = Number.isFinite(Number(budget)) && Number(budget) > 0 ? Math.floor(Number(budget)) : budgetOf(config);
  const blocks = [];
  const files = [];
  for (const source of await memorySources({ workspace, config })) {
    const expanded = await expandFile(source.file, { workspace, config });
    if (!expanded) continue;
    const text = expanded.text.trim();
    files.push(source.file, ...expanded.imported);
    if (!text) continue;
    blocks.push({ scope: source.scope, file: source.file, rel: source.rel, text, tokens: estimateTokens(text) });
  }

  const kept = blocks.slice();
  const dropped = [];
  while (kept.length > 1 && estimateTokens(renderBlocks(kept)) > ceiling) dropped.push(kept.shift());
  let clipped = 0;
  if (kept.length === 1 && estimateTokens(renderBlocks(kept)) > ceiling) {
    const result = clipBlock(kept[0], ceiling);
    kept[0] = result.block;
    clipped = result.removed;
  }

  const body = renderBlocks(kept);
  const truncated = dropped.length > 0 || clipped > 0;
  const note = dropped.length ? trimNote(dropped, ceiling) : "";
  const text = [body, note].filter(Boolean).join("\n\n");
  const unique = [];
  const seen = new Set();
  for (const file of files) {
    if (seen.has(keyOf(file))) continue;
    seen.add(keyOf(file));
    unique.push(file);
  }
  return { blocks: kept, dropped, text, files: unique, tokens: estimateTokens(text), truncated, budget: ceiling, clipped };
}

export function slugify(value) {
  const slug = String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return slug || "notes";
}

// Where a new note belongs. A topic gets its own file so notes about the build never
// have to be read to answer a question about the API.
export function targetFor({ workspace, config, scope = "project", topic } = {}) {
  if (scope === "global") return { scope: "global", file: path.join(globalDirOf(config), ROOT_FILE) };
  if (scope === "root") return { scope: "root", file: path.join(workspace?.primary || process.cwd(), ROOT_FILE) };
  return { scope: "note", file: path.join(notesDirOf(workspace, config), `${slugify(topic)}.md`) };
}

const stripBullet = (line) => String(line).replace(BULLET, "").trim();
const normalizeLine = (line) => collapse(stripBullet(line)).toLowerCase();

// Append one dated bullet. Writing the same fact twice is the way a memory file turns
// into noise, so an existing line that says the same thing is reported instead.
export async function remember(text, { workspace, config, scope = "project", topic, at } = {}) {
  const body = collapse(text);
  const target = targetFor({ workspace, config, scope, topic });
  const rel = displayOf(workspace, config, target.file);
  if (!body) return { ok: false, error: "A memory note cannot be empty.", file: target.file, rel, line: "" };
  const existing = (await readText(workspace, target.file)) ?? "";
  const wanted = normalizeLine(body);
  const duplicate = existing.replace(/\r\n?/g, "\n").split("\n").find((line) => line.trim() && normalizeLine(line) === wanted);
  if (duplicate) {
    return { ok: true, file: target.file, rel, line: duplicate.trim(), scope: target.scope, added: false, duplicate: true };
  }
  const line = `- ${today(at instanceof Date ? at : new Date())} ${body}`;
  const heading = target.scope === "note" ? `# ${topic ? collapse(topic) : "Project notes"}\n\n` : `# Project memory\n\n`;
  const head = existing.trim() ? `${existing.replace(/\n+$/, "")}\n` : heading;
  await writeText(workspace, target.file, `${head}${line}\n`);
  return { ok: true, file: target.file, rel, line, scope: target.scope, added: true, duplicate: false };
}

// A pattern is treated as plain text unless it is a regular expression already, which
// keeps the common case ("forget the port number") free of escaping surprises.
export function toMatcher(pattern) {
  if (pattern instanceof RegExp) return (line) => pattern.test(line);
  const needle = collapse(pattern).toLowerCase();
  if (!needle) return null;
  return (line) => collapse(line).toLowerCase().includes(needle);
}

export async function forget(pattern, { workspace, config } = {}) {
  const matcher = toMatcher(pattern);
  if (!matcher) return { ok: false, error: "Say which text to forget.", removed: [], count: 0, files: [] };
  const removed = [];
  const touched = [];
  for (const source of await memoryFiles({ workspace, config })) {
    const raw = await readText(workspace, source.file);
    if (raw === null) continue;
    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    const kept = [];
    let hits = 0;
    lines.forEach((line, index) => {
      if (line.trim() && matcher(line)) {
        removed.push({ file: source.file, rel: source.rel, scope: source.scope, line: index + 1, text: line.trim() });
        hits += 1;
        return;
      }
      kept.push(line);
    });
    if (!hits) continue;
    const text = kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "\n");
    await writeText(workspace, source.file, text);
    touched.push(source.rel);
  }
  return { ok: true, removed, count: removed.length, files: touched };
}

// Words worth ranking on. Very short words and the handful of words that appear in
// every sentence would match everything, so they are dropped. Exported because recall
// ranks over the same language and two stop lists would drift apart.
export const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "was", "are", "our", "you", "your",
  "how", "what", "when", "which", "who", "why", "does", "did", "has", "have", "not", "but", "all",
  "any", "can", "use", "used", "using", "about", "there", "their", "them", "then", "than", "will",
]);

export function terms(text) {
  return [...new Set(String(text ?? "").toLowerCase().match(/[a-z0-9][a-z0-9_.-]*/g) || [])]
    .filter((word) => word.length >= 3 && !STOP_WORDS.has(word));
}

// Ranked lines, not ranked files: a memory file is a list of small facts and the caller
// wants the one fact. The score is the count of query words the line contains, plus one
// for containing the whole phrase, so a reader can always see why a line came back.
export async function searchMemory(query, { workspace, config, limit = 20 } = {}) {
  const words = terms(query);
  const phrase = collapse(query).toLowerCase();
  if (!words.length && !phrase) return [];
  const results = [];
  for (const source of await memoryFiles({ workspace, config })) {
    const raw = await readText(workspace, source.file);
    if (raw === null) continue;
    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    lines.forEach((line, index) => {
      const body = line.trim();
      if (!body) return;
      const haystack = body.toLowerCase();
      const matched = words.filter((word) => haystack.includes(word));
      const exact = phrase.length > 2 && haystack.includes(phrase) ? 1 : 0;
      const score = matched.length + exact;
      if (!score) return;
      results.push({
        rel: source.rel, file: source.file, scope: source.scope, line: index + 1, text: body, score, matched,
      });
    });
  }
  results.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel) || a.line - b.line);
  return results.slice(0, Math.max(1, Number(limit) || 20));
}

// What the status panel shows: which files memory is made of and what they cost.
export async function memoryReport({ workspace, config } = {}) {
  const budget = budgetOf(config);
  const files = [];
  let tokens = 0;
  for (const source of await memoryFiles({ workspace, config })) {
    const raw = await readText(workspace, source.file);
    if (raw === null) continue;
    const text = raw.replace(/\r\n?/g, "\n");
    const row = {
      rel: source.rel,
      file: source.file,
      scope: source.scope,
      bytes: Buffer.byteLength(text, "utf8"),
      lines: text.trim() ? text.replace(/\n$/, "").split("\n").length : 0,
      tokens: estimateTokens(text),
    };
    tokens += row.tokens;
    files.push(row);
  }
  return { files, tokens, budget, overBudget: tokens > budget };
}

export default {
  loadMemory, remember, forget, searchMemory, memoryReport, memoryFiles, memorySources,
  expandFile, targetFor, budgetOf, globalDirOf, notesDirOf, projectDirOf, displayOf, slugify, terms, toMatcher,
  ROOT_FILE, MAX_IMPORT_DEPTH, DEFAULT_BUDGET, SCOPES,
};
