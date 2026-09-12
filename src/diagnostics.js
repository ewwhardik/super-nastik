// The post-edit gate: what is wrong with the file that was just written, said in the same
// tool result that reported the write.
//
// A syntax check answers one question — does this parse — and a great many broken edits
// parse perfectly. The import whose file was renamed away, the name imported from a module
// that no longer exports it, the call left behind when its import was deleted, the export
// removed while four other files still ask for it by name: every one of those is a file
// that parses and a program that does not run. They are found here, from the binding index,
// while the model is still holding the change and can fix it in the same turn.
//
// Two rules hold this module together. Nothing is reported that cannot be pointed at with a
// line, and anything the index is unsure of is not reported at all: a gate that cries wolf
// is turned off within a day, and then it is worth less than nothing, because the one real
// fault it finds will be read as more noise.
import path from "node:path";
import { analyzeSource, isIndexable, languageOf, NOT_INDEXED } from "./language.js";
import { indexFor } from "./codeindex.js";

// Names a project supplies rather than the language. `symbols.js` knows the globals the
// language guarantees; these come from a test runner, a bundler or an older browser, and
// calling them undeclared would bury one real fault in a page of noise.
const AMBIENT = new Set([
  "describe", "it", "test", "expect", "suite", "before", "after", "beforeAll", "beforeEach",
  "afterAll", "afterEach", "jest", "vi", "vitest", "jasmine", "cy", "Cypress", "chai",
  "define", "__webpack_require__", "__non_webpack_require__", "Deno", "Bun", "chrome",
  "browser", "importScripts", "postMessage", "onmessage", "addEventListener", "crypto",
  "removeEventListener", "dispatchEvent", "performance", "screen", "frames", "parent",
  "opener", "matchMedia", "IntersectionObserver", "ResizeObserver", "MutationObserver",
  "PerformanceObserver", "CustomEvent", "DOMParser", "XMLHttpRequest", "Image", "Audio",
  "Option", "FileReader", "File", "FileList", "Notification", "SVGElement", "CSS", "Element",
  "OffscreenCanvas", "AudioContext", "webkitAudioContext", "requestIdleCallback", "Storage",
  "cancelIdleCallback", "reportError", "trustedTypes", "visualViewport", "speechSynthesis",
]);

// A duplicate binding is only reported for kinds where a second declaration is always
// wrong. `interface` and `enum` merge by design in TypeScript, a `function` may be an
// overload signature, and `var` may legally be written twice, so none of them qualifies.
const ONCE_ONLY = new Set(["const", "let", "class", "import"]);

// How many of each kind of finding one file may report. A file with forty undeclared names
// has one cause, and printing forty lines hides it.
const CAPS = { structure: 4, duplicate: 4, missing: 8, export: 8, callers: 6, undeclared: 6, unused: 6 };

const TS_EXT = new Set([".ts", ".tsx", ".mts", ".cts"]);

// The two Python files whose name makes them a package's front door. An import written in one
// of these is how a package's surface is assembled, so nothing imported here is unused.
const PY_INIT = new Set(["__init__.py", "__init__.pyi"]);

const finding = (kind, severity, line, message) => ({ kind, severity, line: Number(line) || 0, message });

// A module whose surface this index cannot enumerate, so a name imported from it must not
// be called missing. `export * from` widens the surface without naming what it adds;
// `export =` and `module.exports` are surfaces this index does not model at all. Python has
// two of its own: `from x import *` (recorded as a `*` re-export, so it is already caught
// here) and a module-level `__getattr__`, which PEP 562 lets answer for any name at all.
function surfaceIsOpen(entry) {
  if (!entry?.out) return true;
  if (entry.out.problems.length) return true;
  for (const record of entry.out.exports) {
    if (record.kind === "re-export" && record.name === "*") return true;
  }
  if (!entry.out.exports.length) return true;
  if (entry.out.language === "python") {
    return entry.out.declarations.some((record) => record.name === "__getattr__" && record.scope === 0);
  }
  return /\bmodule\.exports\b|\bexports\.\w|\bexport\s*=/.test(entry.text || "");
}

const exportNames = (entry) => new Set(entry.out.exports.map((record) => record.name));

// Every declaration a second one of would be an error, and the line the second one is on.
// Not asked of Python at all: `try: import ujson as json / except ImportError: import json`
// is how a Python file writes a fallback, a name is routinely rebound under `if` and `else`,
// and a second `class` merely replaces the first. There is no kind left whose second
// declaration is always wrong, so the check is skipped rather than made to guess.
function duplicateBindings(out, ext) {
  if (out.language === "python") return [];
  const seen = new Map();
  const found = [];
  for (const record of out.declarations) {
    if (!ONCE_ONLY.has(record.kind)) continue;
    // A type-only import and a value import of the same name are one binding in
    // TypeScript's eyes and two in ours; the ambiguity is not worth a false positive.
    if (record.kind === "import" && TS_EXT.has(ext)) continue;
    const key = `${record.scope}:${record.name}`;
    const first = seen.get(key);
    if (first === undefined) { seen.set(key, record.line); continue; }
    if (first === record.line) continue;
    found.push(finding("duplicate", "error", record.line,
      `${record.name} is declared twice in the same scope, at line ${first} and here`));
    if (found.length >= CAPS.duplicate) break;
  }
  return found;
}

// Imports that point at nothing, and names that the module they point at does not have.
//
// A Python `from <package> import name` is the reason this asks the index for the whole
// import rather than just the specifier: `name` may be a submodule beside the `__init__.py`
// the specifier resolves to, and nothing in that file need mention it. Checking such a name
// against the package's exports would call the most ordinary import in Python broken.
async function importFindings(index, abs, out, { signal } = {}) {
  const missing = [];
  const absent = [];
  const cache = new Map();
  for (const record of out.imports) {
    if (signal?.aborted) break;
    if (missing.length >= CAPS.missing && absent.length >= CAPS.export) break;
    const { target, submodules } = await index.resolveImport(abs, record, cache);
    if (target.kind === "missing") {
      if (missing.length < CAPS.missing) {
        missing.push(finding("missing", "error", record.line,
          `"${record.spec}" resolves to no file on disk — check the path and the extension`));
      }
      continue;
    }
    if (target.kind !== "file" || !isIndexable(target.abs)) continue;
    if (!record.names.length) continue;
    const entry = await index.entry(target.abs);
    if (!entry.out || surfaceIsOpen(entry)) continue;
    const has = exportNames(entry);
    for (const one of submodules) has.add(one.name);
    for (const one of record.names) {
      if (one.namespace) continue;
      if (has.has(one.imported)) continue;
      if (absent.length >= CAPS.export) break;
      const near = [...has].find((name) => name.toLowerCase() === String(one.imported).toLowerCase());
      const hint = near ? ` — it exports ${near}` : ` — it exports ${[...has].slice(0, 6).join(", ") || "nothing"}`;
      absent.push(finding("export", "error", record.line,
        `${one.imported === "default" ? "a default import" : one.imported} is taken from "${record.spec}", which has no such export${hint}`));
    }
  }
  return [...missing, ...absent];
}

// Names used here and declared nowhere this index can see, and imports nothing here uses.
// Both are warnings: the first is a global on a good day and a deleted import on a bad one,
// and only the author can tell which.
function looseNames(out) {
  const found = [];
  for (const one of out.unresolved) {
    if (AMBIENT.has(one.name)) continue;
    if (found.length >= CAPS.undeclared) break;
    found.push(finding("undeclared", "warning", one.line,
      `${one.name} is used here but declared nowhere in this file`));
  }
  return found;
}

// An import nothing here uses. Python needs a narrower question than JavaScript, because a
// top-level import in Python is also an attribute of the module, so `from .core import Store`
// in a package's `__init__.py` is not dead code — it is how the package's surface is written.
// Two files are therefore left alone: an `__init__.py`, and a module that lists the name in
// its own `__all__`. Everything else is asked the ordinary question, so an unused `import os`
// in the middle of a project is still reported.
function unusedImports(out, abs) {
  const found = [];
  const python = out.language === "python";
  const front = python && PY_INIT.has(path.basename(abs).toLowerCase());
  // Whether the module writes its surface down. Without an `__all__` every public top-level
  // name is on the surface, this one included, so `exported` would be true of every import in
  // the file and the check would never fire at all.
  const listed = python && out.declarations.some((record) => record.name === "__all__" && record.scope === 0);
  for (const record of out.declarations) {
    if (record.kind !== "import" || record.references > 0) continue;
    if (python && (front || (listed && record.exported))) continue;
    if (found.length >= CAPS.unused) break;
    found.push(finding("unused", "warning", record.line, `${record.name} is imported and never used`));
  }
  return found;
}

// Which files ask this one for a name it no longer exports. Only asked when an export has
// actually gone, because the answer costs a walk of the tree: the export set before the
// write is compared with the one after it, and nothing else in this module needs `before`.
async function brokenCallers(index, abs, gone, { signal, maxFiles = 6000 } = {}) {
  const target = path.resolve(abs);
  const cache = new Map();
  const found = [];
  for await (const file of index.sources({ maxFiles, signal })) {
    if (signal?.aborted || found.length >= CAPS.callers) break;
    if (path.resolve(file.abs) === target) continue;
    const entry = await index.entry(file.abs);
    if (!entry.out) continue;
    for (const record of entry.out.imports) {
      const wanted = record.names.filter((one) => !one.namespace && gone.has(one.imported));
      if (!wanted.length) continue;
      const resolved = await index.resolveSpec(entry.abs, record.spec, cache);
      if (resolved.abs !== target) continue;
      found.push(finding("callers", "error", record.line,
        `${entry.rel}:${record.line} imports ${wanted.map((one) => one.imported).join(", ")} from this file, which no longer exports ${wanted.length === 1 ? "it" : "them"}`));
      if (found.length >= CAPS.callers) break;
    }
  }
  return found;
}

// Everything wrong with one file, from its text. The content is passed in rather than read
// back, so the answer is about the bytes that were just written even if the disk is slow or
// two writes shared a millisecond.
export async function diagnose({ abs, rel, content, before = null, ws, signal, callers = true } = {}) {
  const name = String(rel || abs || "");
  if (!abs || !isIndexable(abs)) return { rel: name, indexed: false, findings: [], why: NOT_INDEXED };
  const text = typeof content === "string" ? content : null;
  if (text === null) return { rel: name, indexed: false, findings: [], why: "no content to read" };
  if (text.includes("\u0000")) return { rel: name, indexed: false, findings: [], why: "contains binary bytes" };

  const language = languageOf(abs);
  const out = analyzeSource(text, { file: abs });
  const ext = path.extname(abs).toLowerCase();
  const findings = out.problems.slice(0, CAPS.structure)
    .map((problem) => finding("structure", "error", problem.line, problem.message));

  // A file that does not tokenize cleanly cannot be reasoned about further: every binding
  // after the unterminated string is a guess, and guesses are what this module refuses.
  if (findings.length) {
    return { rel: name, language, indexed: true, findings, partial: true, exports: null };
  }

  findings.push(...duplicateBindings(out, ext));

  const index = ws ? indexFor(ws) : null;
  if (index) {
    // The file on disk is the file just written, but the index may still hold the copy from
    // before it. Drop that first, or a neighbour asking about this file gets a stale answer.
    index.invalidate(abs);
    findings.push(...await importFindings(index, abs, out, { signal }));
  }

  const exports = new Set(out.exports.map((record) => record.name).filter((one) => one && one !== "?"));
  if (index && callers && typeof before === "string" && before !== text) {
    const was = analyzeSource(before, { file: abs });
    const gone = new Set();
    if (!was.problems.length) {
      for (const record of was.exports) {
        if (!record.name || record.name === "?" || record.name === "*") continue;
        if (!exports.has(record.name)) gone.add(record.name);
      }
    }
    if (gone.size) findings.push(...await brokenCallers(index, abs, gone, { signal }));
  }

  findings.push(...looseNames(out), ...unusedImports(out, abs));
  findings.sort((a, b) => (a.severity === b.severity ? a.line - b.line : a.severity === "error" ? -1 : 1));
  return { rel: name, language, indexed: true, findings, partial: false, exports: [...exports] };
}

// What a gate built on a per-file binding index cannot promise. Printed with the findings,
// because a report that reads as complete will be trusted as complete.
export const GATE_LIMITS = "This gate reads bindings, not text: it cannot see a name reached"
  + " dynamically, a global a runtime injects, or anything in a language it does not index.";

// Who imports a file that is about to move or disappear. It has to be asked before the
// change, not after: the answer is found by resolving each candidate's specifiers against
// the disk, and once the file has gone those specifiers resolve to nothing at all.
export async function importersOfFile({ abs, ws, signal, limit = 12 } = {}) {
  if (!abs || !ws || !isIndexable(abs)) return null;
  try { return await indexFor(ws).importersOf(abs, { limit, signal }); } catch { return null; }
}

export function formatImporters(rows, { rel, gone = false } = {}) {
  if (rows === null) return "";
  if (!rows.length) {
    return `\nNothing in the attached folders imports ${rel} by a resolved path, so nothing here needs updating.`
      + " A dynamic import, or a specifier built from a string at runtime, would not appear in that answer.";
  }
  const lines = rows.map((row) => `  ${row.rel}:${row.line}  ${row.spec}`
    + (row.names?.length ? `  (${row.names.slice(0, 6).join(", ")})` : ""));
  const one = rows.length === 1;
  const s = one ? "s" : "";
  const head = `\n${rows.length} file${one ? "" : "s"} import${s} ${rel}, and `
    + (gone ? `now import${s} a file that is not there:` : `still point${s} at the old path:`);
  return [head, ...lines, "Fix every one of them in this turn, before you report the work done."].join("\n");
}

const LABEL = { error: "error", warning: "warn " };

// The findings as the model reads them, or an empty string when there is nothing to say.
// Silence is the common case and has to stay cheap, or the gate becomes a tax on every edit.
export function formatDiagnostics(report, { limits = true } = {}) {
  if (!report?.findings?.length) return "";
  const errors = report.findings.filter((one) => one.severity === "error").length;
  const warnings = report.findings.length - errors;
  const counted = [
    errors ? `${errors} problem${errors === 1 ? "" : "s"}` : "",
    warnings ? `${warnings} thing${warnings === 1 ? "" : "s"} worth a look` : "",
  ].filter(Boolean).join(" and ");
  const rows = report.findings.map((one) => `  ${LABEL[one.severity]}  line ${String(one.line).padEnd(5)} ${one.message}`);
  const tail = errors
    ? "Fix the errors above before you go on, and do not tell the user the work is done until they are gone."
    : "";
  return ["", `Post-edit check on ${report.rel}: ${counted}.`, ...rows, tail, limits ? GATE_LIMITS : ""]
    .filter(Boolean).join("\n");
}

export default { diagnose, formatDiagnostics, importersOfFile, formatImporters, GATE_LIMITS, AMBIENT };
