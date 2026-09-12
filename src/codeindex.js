// The code index: one analysed copy of every source file in the attached folders, and the
// questions that can only be answered by holding them all at once — where a name is
// declared, everywhere it is used, and which file imports which.
//
// `symbols.js` answers about a single file of JavaScript or TypeScript and `python.js` about
// a file of Python; neither keeps state. This file is the state: a cache keyed by path, size
// and modification time, so a second question about an unchanged file costs nothing and an
// edited file is re-read the moment it is asked about again.
//
// Resolution is deliberately conservative. A specifier that cannot be traced to a real path
// is reported as missing rather than guessed at, because a dependency graph with invented
// edges is worse than one with holes: the holes can be seen. It is also the one part of this
// file that has to know which language it is reading, because `./log.js` and `.log` are
// different questions to ask of a directory.
import path from "node:path";
import { builtinModules } from "node:module";
import { analyzeSource, isIndexable, languageOf, NOT_INDEXED } from "./language.js";
import { LIMITS } from "./symbols.js";
import { PY_LIMITS } from "./python.js";

export { LIMITS, PY_LIMITS };

// The extensions a relative specifier may have left off, in the order Node and TypeScript
// try them.
export const EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts"];

// What a dotted Python module name may be on disk. A directory answers only through its
// `__init__.py`: a folder without one is a namespace package, which can be imported but has
// no file to point at, and pointing at the folder would make every tool that opens the target
// fail on it.
const PY_FILES = [".py", ".pyi"];
const PY_PACKAGE = ["__init__.py", "__init__.pyi"];

// A file larger than this was written by a machine — a bundle, a minified copy, a generated
// client — and indexing it would spend the whole cache on one entry that answers nothing.
export const MAX_BYTES = 1_500_000;

const CACHE_FILES = 900;
const CACHE_BYTES = 32_000_000;
const BUILTIN = new Set(builtinModules);

// CPython's own `sys.stdlib_module_names`, so that `import os` is not counted as a dependency
// in the package census. It is a list and not a lookup because there is no interpreter to ask
// — and asking one would tie the answer to whichever Python happens to be on PATH. Names
// removed in 3.12 and 3.13 are kept: calling a module standard when the interpreter no longer
// ships it is a far smaller error than calling the standard library a third-party package.
const PY_STDLIB = new Set(`__future__ _thread abc aifc antigravity argparse array ast asynchat
asyncio asyncore atexit audioop base64 bdb binascii binhex bisect builtins bz2 cProfile calendar
cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall concurrent
configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm
decimal difflib dis distutils doctest email encodings ensurepip enum errno faulthandler fcntl
filecmp fileinput fnmatch fractions ftplib functools gc genericpath getopt getpass gettext glob
graphlib grp gzip hashlib heapq hmac html http idlelib imaplib imghdr imp importlib inspect io
ipaddress itertools json keyword lib2to3 linecache locale logging lzma mailbox mailcap marshal
math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib nt ntpath
nturl2path numbers opcode operator optparse os ossaudiodev pathlib pdb pickle pickletools pipes
pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr
pydoc pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched secrets
select selectors shelve shlex shutil signal site smtpd smtplib sndhdr socket socketserver sqlite3
ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog
tabnanny tarfile telnetlib tempfile termios textwrap this threading time timeit tkinter token
tokenize tomllib trace traceback tracemalloc tty turtle types typing unicodedata unittest urllib
uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp
zipfile zipimport zlib zoneinfo`.split(/\s+/).filter(Boolean));

// What a caller may ask `find_symbol` for, and which written kinds each word covers. A
// person looking for a function does not care whether it was written as a declaration, a
// method or a `const` holding an arrow.
export const KIND_FAMILIES = new Map([
  ["function", new Set(["function", "method", "constructor"])],
  ["method", new Set(["method", "constructor"])],
  ["class", new Set(["class"])],
  ["type", new Set(["type", "interface", "enum", "typeparam"])],
  ["variable", new Set(["const", "let", "var", "variable"])],
  ["field", new Set(["field"])],
  ["import", new Set(["import"])],
]);

// `any` is every declaration a reader would call a definition. Parameters, catch bindings
// and type parameters are declarations too, but a search for a common word like `options`
// would return hundreds of them and bury the answer, so they are asked for by name.
const LOCAL_KINDS = new Set(["param", "catch", "typeparam"]);

const isBuiltinSpec = (spec) => spec.startsWith("node:") || BUILTIN.has(spec);
const isRelativeSpec = (spec) => spec === "." || spec === ".."
  || spec.startsWith("./") || spec.startsWith("../");

// The package a bare specifier belongs to: `lodash/fp/get` is lodash, `@scope/pkg/x` is
// `@scope/pkg`. Anything a lock file would treat as one dependency counts as one here.
const packageOf = (spec) => {
  const parts = spec.split("/");
  return spec.startsWith("@") && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0];
};

// A Python specifier as a path and a starting point. `from . import x` means the package the
// file is already in, `from ..pkg.deep import y` means two levels up and then down again, and
// the dots are how Python spells that — one for the current package and one more for each
// level above it. `import a.b.c` has no dots and is looked for from the root of the source
// tree instead.
const pythonSpec = (spec) => {
  let dots = 0;
  while (dots < spec.length && spec[dots] === ".") dots += 1;
  const tail = spec.slice(dots).split(".").filter(Boolean);
  return { dots, parts: tail, name: tail.join("."), package: tail[0] ?? "" };
};

const countLines = (text) => {
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) lines += 1;
  return lines;
};

export class CodeIndex {
  constructor(ws, options = {}) {
    this.ws = ws;
    this.cache = new Map();
    this.bytes = 0;
    this.maxFiles = Number(options.maxFiles) > 0 ? Number(options.maxFiles) : CACHE_FILES;
    this.maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : CACHE_BYTES;
    this.hits = 0;
    this.misses = 0;
    // Where absolute Python imports are looked for, by directory. Unlike the resolution cache
    // this one lives as long as the index, because the walk that fills it costs a stat for
    // every level and a whole-tree question would repeat it for every file in every folder.
    // Only an `__init__.py` appearing or vanishing can change the answer, and `invalidate`
    // watches for exactly that.
    this.pyRoots = new Map();
    this.pySubmodules = new Map();
  }

  display(abs) {
    try { return this.ws.display(abs); } catch { return abs; }
  }

  async isFile(abs) {
    try { return Boolean((await this.ws.stat(abs))?.isFile()); } catch { return false; }
  }

  // One analysed file, from the cache when nothing about it has changed. A file that cannot
  // be indexed comes back with `skipped` saying why, never as a silent absence: a tool that
  // does not know a file was skipped will report "no references" and be believed.
  async entry(abs) {
    const rel = this.display(abs);
    if (!isIndexable(abs)) return { abs, rel, out: null, skipped: NOT_INDEXED };
    let stat = null;
    try { stat = await this.ws.stat(abs); } catch { stat = null; }
    if (!stat?.isFile()) return { abs, rel, out: null, skipped: "not a readable file" };
    if (stat.size > MAX_BYTES) {
      return { abs, rel, out: null, size: stat.size, skipped: `larger than ${Math.round(MAX_BYTES / 1000)} kB` };
    }
    const key = `${stat.mtimeMs}:${stat.size}`;
    const cached = this.cache.get(abs);
    if (cached && cached.key === key) {
      this.hits += 1;
      // Youngest last: eviction takes the front of the map, so a re-read moves the entry.
      this.cache.delete(abs);
      this.cache.set(abs, cached);
      return cached.entry;
    }
    this.misses += 1;
    let text = null;
    try { text = await this.ws.readFile(abs); } catch { text = null; }
    if (text === null) return { abs, rel, out: null, skipped: "could not be read" };
    if (text.includes("\u0000")) return { abs, rel, out: null, skipped: "contains binary bytes" };
    const entry = {
      abs, rel, size: stat.size, mtimeMs: stat.mtimeMs, skipped: null,
      lines: countLines(text), text, out: analyzeSource(text, { file: abs }),
    };
    if (cached) this.bytes -= cached.bytes;
    this.cache.delete(abs);
    this.cache.set(abs, { key, entry, bytes: text.length });
    this.bytes += text.length;
    this.trim();
    return entry;
  }

  // The cache is bounded twice over, by files and by the bytes they hold, because either
  // one alone can be the limit: a thousand tiny modules, or three generated ones.
  trim() {
    while (this.cache.size > this.maxFiles || this.bytes > this.maxBytes) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      const record = this.cache.get(oldest.value);
      this.cache.delete(oldest.value);
      this.bytes -= record ? record.bytes : 0;
    }
    if (this.cache.size === 0) this.bytes = 0;
  }

  // A file written through a tool that does not go past `stat` — or twice inside the same
  // millisecond — is dropped by hand rather than trusted to the modification time.
  invalidate(abs) {
    // A Python file appearing or vanishing can change where an import resolves, and an
    // `__init__.py` can change where a whole subtree is rooted, so both maps are dropped
    // rather than picked at.
    if (abs === undefined || String(abs).endsWith(".py") || String(abs).endsWith(".pyi")) {
      this.pyRoots.clear();
      this.pySubmodules.clear();
    }
    const record = abs === undefined ? null : this.cache.get(abs);
    if (record) { this.cache.delete(abs); this.bytes -= record.bytes; return true; }
    if (abs === undefined) { this.cache.clear(); this.bytes = 0; return true; }
    return false;
  }

  stats() {
    return { files: this.cache.size, bytes: this.bytes, hits: this.hits, misses: this.misses };
  }

  // The line a token sits on, as written, for a result a person has to read.
  lineText(entry, line) {
    if (!entry?.text) return "";
    const starts = entry.starts || (entry.starts = lineStarts(entry.text));
    const from = starts[line - 1];
    if (from === undefined) return "";
    const to = starts[line] === undefined ? entry.text.length : starts[line] - 1;
    return entry.text.slice(from, to).replace(/\r$/, "").trim();
  }

  // Every source file the question covers. `root` may name one file, in which case that is
  // the whole of it; otherwise the attached folders are walked.
  async *sources({ root, maxFiles = 20_000, signal } = {}) {
    if (root && await this.isFile(root)) {
      if (isIndexable(root)) yield { abs: root, rel: this.display(root) };
      return;
    }
    for await (const file of this.ws.walk({ root, maxFiles })) {
      if (signal?.aborted) return;
      if (!isIndexable(file.abs)) continue;
      yield file;
    }
  }

  // Where a name is declared, across everything the question covers. The match is on a
  // declaration record, so a mention in a comment, a string or a line of JSX prose cannot
  // appear here at all — which is the difference between this and a text search.
  async findDeclarations({ name, kind = "any", root, limit = 60, signal } = {}) {
    const wanted = String(name ?? "").trim();
    const family = KIND_FAMILIES.get(String(kind || "any").toLowerCase()) || null;
    const matches = [];
    const skipped = [];
    let scanned = 0;
    let locals = 0;
    let truncated = false;
    for await (const file of this.sources({ root, signal })) {
      if (matches.length >= limit) { truncated = true; break; }
      const entry = await this.entry(file.abs);
      if (!entry.out) { skipped.push({ rel: entry.rel, why: entry.skipped }); continue; }
      scanned += 1;
      for (const record of entry.out.declarations) {
        if (record.name !== wanted) continue;
        if (family ? !family.has(record.kind) : LOCAL_KINDS.has(record.kind)) {
          if (!family && LOCAL_KINDS.has(record.kind)) locals += 1;
          continue;
        }
        matches.push({
          rel: entry.rel, abs: entry.abs, line: record.line, column: record.column,
          kind: record.kind, name: record.name, exported: Boolean(record.exported),
          isDefault: Boolean(record.isDefault), params: record.params ?? null,
          references: record.references ?? 0, scope: entry.out.scopes[record.scope]?.kind ?? "",
          text: this.lineText(entry, record.line),
        });
        if (matches.length >= limit) { truncated = true; break; }
      }
    }
    return { name: wanted, matches, scanned, skipped, locals, truncated };
  }

  // Every use of a name, grouped by file. A member access — `list.add` for a name that is
  // also a local `add` — is a different thing from a use of the binding, so the two are
  // counted apart rather than run together: the first is what a rename must not touch.
  async findReferences({ name, root, limit = 200, perFile = 20, members = false, signal } = {}) {
    const wanted = String(name ?? "").trim();
    const groups = [];
    const skipped = [];
    let total = 0;
    let memberHits = 0;
    let declarations = 0;
    let truncated = false;
    for await (const file of this.sources({ root, signal })) {
      if (total >= limit) { truncated = true; break; }
      const entry = await this.entry(file.abs);
      if (!entry.out) { skipped.push({ rel: entry.rel, why: entry.skipped }); continue; }
      const declaredAt = new Map();
      for (const record of entry.out.declarations) {
        if (record.name === wanted) { declaredAt.set(record.line, record.kind); declarations += 1; }
      }
      const hits = [];
      let inFile = 0;
      for (const ref of entry.out.references) {
        if (ref.name !== wanted) continue;
        const isMember = ref.role === "property" || ref.role === "key";
        if (isMember) { memberHits += 1; if (!members) continue; }
        if (total >= limit) { truncated = true; break; }
        total += 1;
        inFile += 1;
        if (hits.length >= perFile) continue;
        hits.push({
          line: ref.line, role: ref.role, resolved: ref.declaration !== null,
          global: Boolean(ref.global), text: this.lineText(entry, ref.line),
        });
      }
      for (const [line, kind] of declaredAt) {
        if (hits.some((hit) => hit.line === line)) continue;
        hits.push({ line, role: `declared (${kind})`, resolved: true, global: false, text: this.lineText(entry, line) });
      }
      if (!hits.length) continue;
      hits.sort((a, b) => a.line - b.line);
      groups.push({ rel: entry.rel, abs: entry.abs, hits, total: inFile, declarations: declaredAt.size });
    }
    return { name: wanted, groups, total, memberHits, declarations, skipped, truncated };
  }

  // The file a relative specifier means, tried the way Node and TypeScript try it: the path
  // as written, then the extensions it may have left off, then a directory's index. The
  // `./x.js` that means `x.ts` on disk is TypeScript's own convention and is tried too.
  async locate(base) {
    if (await this.isFile(base)) return base;
    const ext = path.extname(base);
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      const stem = base.slice(0, -ext.length);
      for (const swap of [".ts", ".tsx", ".mts", ".cts"]) {
        if (await this.isFile(stem + swap)) return stem + swap;
      }
    }
    for (const candidate of EXTENSIONS) {
      if (await this.isFile(base + candidate)) return base + candidate;
    }
    for (const candidate of EXTENSIONS) {
      const inside = path.join(base, `index${candidate}`);
      if (await this.isFile(inside)) return inside;
    }
    return null;
  }

  // The file a dotted Python module name means, under one directory: `a.b` is `a/b.py` or
  // `a/b/__init__.py`, and a stub beside either wins nothing — it is only tried when there is
  // no source, so a package that ships both is read rather than described.
  async locatePython(from, parts) {
    if (!parts.length) {
      for (const name of PY_PACKAGE) {
        const inside = path.join(from, name);
        if (await this.isFile(inside)) return inside;
      }
      return null;
    }
    const base = path.join(from, ...parts);
    for (const candidate of PY_FILES) {
      if (await this.isFile(base + candidate)) return base + candidate;
    }
    for (const name of PY_PACKAGE) {
      const inside = path.join(base, name);
      if (await this.isFile(inside)) return inside;
    }
    return null;
  }

  // Where an absolute Python import is looked for, in the order it is tried. A package is a
  // directory with an `__init__.py`, so the root of the source tree is the first directory
  // above the file that has none: from `pkg/sub/mod.py` inside a package, `import pkg.sub.other`
  // resolves from the directory holding `pkg`. Two more places are offered after it — the
  // file's own directory, because a flat script folder is a source root with no `__init__.py`
  // anywhere in it, and the top of the attached folder, because that is where a test runner
  // starts and it is what makes `from app.main import run` work from a `tests/` directory that
  // is not part of the package at all.
  async pythonRoots(fromAbs) {
    const own = path.dirname(fromAbs);
    const known = this.pyRoots.get(own);
    if (known) return known;
    let dir = own;
    const top = path.parse(dir).root;
    for (let depth = 0; depth < 40 && dir && dir !== top; depth += 1) {
      let marked = false;
      for (const name of PY_PACKAGE) {
        if (await this.isFile(path.join(dir, name))) { marked = true; break; }
      }
      if (!marked) break;
      dir = path.dirname(dir);
    }
    let attached = "";
    try { attached = this.ws.rootFor(fromAbs) || ""; } catch { attached = ""; }
    const roots = [];
    for (const one of [dir, own, attached]) {
      if (one && !roots.includes(one)) roots.push(one);
    }
    this.pyRoots.set(own, roots);
    return roots;
  }

  // Whether a package holds a submodule of a given name, and where. `from . import helpers` is
  // a legal import of `helpers.py` next to the `__init__.py` it resolves to, and nothing in
  // that `__init__.py` need mention it — so a check that only read the file's exports would
  // call a perfectly ordinary import broken, and a graph that only followed the specifier
  // would draw the edge to the wrong file. The answer is remembered because a whole-tree
  // question asks it once per name per import.
  async pythonSubmodule(initAbs, name) {
    if (!initAbs || !name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;
    if (!PY_PACKAGE.includes(path.basename(initAbs))) return null;
    const dir = path.dirname(initAbs);
    const key = `${dir}\u0000${name}`;
    if (this.pySubmodules.has(key)) return this.pySubmodules.get(key);
    const found = await this.locatePython(dir, [name]);
    this.pySubmodules.set(key, found);
    return found;
  }

  // The files one import record points at. Usually the one its specifier names, but a Python
  // `from <package> import a, b` reaches a file for every name that is a submodule, and those
  // are the edges a dependency graph and a rename both have to see.
  async resolveImport(fromAbs, record, cache = null) {
    const target = await this.resolveSpec(fromAbs, record?.spec ?? "", cache);
    const submodules = [];
    if (target.kind === "file" && PY_PACKAGE.includes(path.basename(target.abs))) {
      for (const one of record?.names ?? []) {
        if (one.namespace) continue;
        const found = await this.pythonSubmodule(target.abs, one.imported);
        if (found) submodules.push({ name: one.imported, abs: found, rel: this.display(found) });
      }
    }
    return { target, submodules };
  }

  // What a specifier points at, named honestly: a file in the workspace, a builtin, a
  // package, a subpath import this index does not read, or nothing that exists.
  //
  // A whole-tree question resolves the same specifier from the same folder many times, so a
  // caller may pass a map to remember the answers. It is deliberately per-call: a file
  // created between two questions must not be missed because the first one cached its
  // absence.
  async resolveSpec(fromAbs, spec, cache = null) {
    const text = String(spec ?? "");
    const language = languageOf(fromAbs);
    // The language is part of the key because the same text is a different question in each:
    // `.` is `./index.js` to a JavaScript file and `__init__.py` to a Python one.
    const key = cache ? `${language}|${path.dirname(fromAbs)}|${text}` : "";
    if (cache && cache.has(key)) return cache.get(key);
    const answer = language === "python"
      ? await this.tracePython(fromAbs, text)
      : await this.traceSpec(fromAbs, text);
    if (cache) cache.set(key, answer);
    return answer;
  }

  // What a Python import points at. A relative import is a path and is answered like one, so
  // `from .store import x` that names nothing on disk is reported missing. An absolute import
  // is not: `import requests` is a real import of a real module that simply is not in the
  // attached folders, and calling it missing would fill the report with faults that are not
  // faults. It is looked for in the source tree first, and named a standard-library module or
  // a third-party package only when nothing here answers to it.
  async tracePython(fromAbs, text) {
    if (!text) return { spec: text, kind: "unknown", abs: null };
    const { dots, parts, name } = pythonSpec(text);
    if (dots > 0) {
      let dir = path.dirname(fromAbs);
      for (let up = 1; up < dots; up += 1) dir = path.dirname(dir);
      const found = await this.locatePython(dir, parts);
      if (found) return { spec: text, kind: "file", abs: found, rel: this.display(found) };
      return { spec: text, kind: "missing", abs: null, tried: path.join(dir, ...parts) };
    }
    if (!name) return { spec: text, kind: "unknown", abs: null };
    for (const root of await this.pythonRoots(fromAbs)) {
      const found = await this.locatePython(root, parts);
      if (found) return { spec: text, kind: "file", abs: found, rel: this.display(found) };
    }
    if (PY_STDLIB.has(parts[0])) return { spec: text, kind: "builtin", abs: null };
    return { spec: text, kind: "package", abs: null, package: parts[0] };
  }

  async traceSpec(fromAbs, text) {
    if (!text) return { spec: text, kind: "unknown", abs: null };
    if (isBuiltinSpec(text)) return { spec: text, kind: "builtin", abs: null };
    if (text.startsWith("#")) return { spec: text, kind: "subpath", abs: null };
    if (text.startsWith("data:") || text.startsWith("http:") || text.startsWith("https:")) {
      return { spec: text, kind: "remote", abs: null };
    }
    if (!isRelativeSpec(text) && !path.isAbsolute(text)) {
      return { spec: text, kind: "package", abs: null, package: packageOf(text) };
    }
    const base = path.isAbsolute(text) ? text : path.resolve(path.dirname(fromAbs), text);
    const found = await this.locate(base);
    if (!found) return { spec: text, kind: "missing", abs: null, tried: base };
    return { spec: text, kind: "file", abs: found, rel: this.display(found) };
  }

  // What one file imports, with every specifier resolved.
  async importsOf(abs) {
    const entry = await this.entry(abs);
    if (!entry.out) return { entry, imports: [] };
    const imports = [];
    const cache = new Map();
    for (const record of entry.out.imports) {
      const { target, submodules } = await this.resolveImport(entry.abs, record, cache);
      imports.push({ ...record, target, submodules });
    }
    return { entry, imports };
  }

  // Which files import a given one. Every candidate's specifiers are resolved to a path and
  // compared, rather than its text searched for the file's name: `./log.js` and `../log.js`
  // are the same import from different folders, and `logger.js` is not that import at all.
  async importersOf(abs, { root, limit = 80, signal } = {}) {
    const target = path.resolve(abs);
    const cache = new Map();
    const found = [];
    for await (const file of this.sources({ root, signal })) {
      if (found.length >= limit) break;
      if (path.resolve(file.abs) === target) continue;
      const entry = await this.entry(file.abs);
      if (!entry.out) continue;
      for (const record of entry.out.imports) {
        const resolved = await this.resolveImport(entry.abs, record, cache);
        const hit = (resolved.target.abs && path.resolve(resolved.target.abs) === target)
          || resolved.submodules.some((one) => path.resolve(one.abs) === target);
        if (!hit) continue;
        found.push({
          rel: entry.rel, abs: entry.abs, line: record.line, spec: record.spec,
          names: record.names.map((one) => one.local), reExport: Boolean(record.reExport),
        });
        break;
      }
    }
    return found;
  }

  // The whole import graph of the attached folders: who depends on whom, which packages are
  // reached for, which specifiers point at nothing, and which files nothing points at.
  async graph({ root, maxFiles = 20_000, signal } = {}) {
    const files = new Map();
    const packages = new Map();
    const cache = new Map();
    const missing = [];
    const problems = [];
    for await (const file of this.sources({ root, maxFiles, signal })) {
      const entry = await this.entry(file.abs);
      if (!entry.out) continue;
      const record = {
        rel: entry.rel, abs: entry.abs, lines: entry.lines, imports: [], importedBy: [],
        exports: entry.out.exports.length, declarations: entry.out.declarations.length,
        problems: entry.out.problems.length,
      };
      files.set(path.resolve(entry.abs), record);
      if (entry.out.problems.length) {
        problems.push({ rel: entry.rel, message: entry.out.problems[0].message, line: entry.out.problems[0].line });
      }
    }
    for (const record of files.values()) {
      const entry = await this.entry(record.abs);
      if (!entry.out) continue;
      const draw = (abs) => {
        const key = path.resolve(abs);
        const other = files.get(key);
        if (!other || key === path.resolve(record.abs)) return;
        if (!record.imports.includes(key)) record.imports.push(key);
        other.importedBy.push(path.resolve(record.abs));
      };
      for (const one of entry.out.imports) {
        const { target: resolved, submodules } = await this.resolveImport(record.abs, one, cache);
        for (const sub of submodules) draw(sub.abs);
        if (resolved.kind === "package") {
          const name = resolved.package;
          packages.set(name, (packages.get(name) || 0) + 1);
          continue;
        }
        if (resolved.kind === "missing") { missing.push({ rel: record.rel, line: one.line, spec: one.spec }); continue; }
        if (resolved.kind !== "file") continue;
        draw(resolved.abs);
      }
    }
    return { files, packages, missing, problems, cycles: cyclesIn(files) };
  }
}

const lineStarts = (text) => {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
};

// Import cycles, as the shortest path back to the file that started each one. A cycle is not
// an error in JavaScript — modules are hoisted and it often works — but it is the reason a
// half-initialised import reads as `undefined`, and in Python the same ring is what raises
// ImportError on a name that is plainly there, so it is worth naming when it exists.
function cyclesIn(files, cap = 12) {
  const found = [];
  const state = new Map();
  const stack = [];
  const visit = (key) => {
    if (found.length >= cap) return;
    state.set(key, "open");
    stack.push(key);
    for (const next of files.get(key)?.imports || []) {
      if (!files.has(next)) continue;
      const mark = state.get(next);
      if (mark === "open") {
        const at = stack.indexOf(next);
        if (at > -1) found.push(stack.slice(at).map((one) => files.get(one).rel));
        if (found.length >= cap) break;
        continue;
      }
      if (mark === undefined) visit(next);
    }
    stack.pop();
    state.set(key, "done");
  };
  for (const key of files.keys()) if (state.get(key) === undefined) visit(key);
  // The same cycle is found once per file on it, so only the distinct rings are kept.
  const seen = new Set();
  return found.filter((ring) => {
    const signature = [...ring].sort().join(">");
    if (seen.has(signature)) return false;
    seen.add(signature);
    return true;
  });
}

// One index per workspace, for the life of the process: the cache is the point of the thing,
// and a fresh index per tool call would re-read the tree every time. The index also asks the
// workspace to tell it when a file is written, because a cache keyed on modification time
// cannot see two writes that share a millisecond.
const shared = new WeakMap();

export function indexFor(ws, options = {}) {
  if (!ws || typeof ws !== "object") return new CodeIndex(ws, options);
  const existing = shared.get(ws);
  if (existing) return existing;
  const made = new CodeIndex(ws, options);
  shared.set(ws, made);
  if (typeof ws.onChange === "function") ws.onChange((abs) => made.invalidate(abs));
  return made;
}

export default { CodeIndex, indexFor, EXTENSIONS, KIND_FAMILIES, MAX_BYTES, LIMITS, PY_LIMITS, PY_STDLIB };
