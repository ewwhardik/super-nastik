// Code intelligence: structure and symbols without reading whole files into context.
//
// There are two paths here, and which one answered is always said out loud. For the languages
// the index reads the answers come from `codeindex.js`, which tokenizes a file and resolves
// its bindings: a hit there is a declaration, or a use of one, so the word `render` in a
// comment, in a string, in a docstring or in JSX prose cannot be mistaken for a call to it.
// For every other language the line patterns below are all there is, and a tool that falls
// back to them says so — a pattern's guess must not be read as an index's answer.
import path from "node:path";
import { INDEXED_LANGUAGES, isIndexable, languageOf, limitAbout } from "../language.js";
import { indexFor, KIND_FAMILIES } from "../codeindex.js";

const KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "function", "else", "do", "try",
  "constructor", "with", "new", "delete", "typeof", "in", "of", "case", "await",
]);

const NAME = "[A-Za-z_$][\\w$]*";

const JS = [
  { kind: "class", re: new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:abstract\\s+)?class\\s+(${NAME})`) },
  { kind: "function", re: new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s*\\*?\\s*(${NAME})`) },
  { kind: "function", re: new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+(${NAME})\\s*=\\s*(?:async\\s*)?(?:function\\b|\\([^)]*\\)\\s*=>|${NAME}\\s*=>)`) },
  { kind: "type", re: new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:interface|type|enum)\\s+(${NAME})`) },
  { kind: "variable", re: new RegExp(`^\\s*export\\s+(?:const|let|var)\\s+(${NAME})\\s*=`) },
  { kind: "method", re: new RegExp(`^\\s\\s+(?:static\\s+)?(?:async\\s+)?(?:get\\s+|set\\s+)?(#?${NAME})\\s*\\([^;]*\\)\\s*\\{`) },
];

const PY = [
  { kind: "class", re: /^\s*class\s+([A-Za-z_]\w*)/ },
  { kind: "function", re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/ },
];

const GO = [
  { kind: "function", re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/ },
  { kind: "type", re: /^\s*type\s+([A-Za-z_]\w*)/ },
];

const RUST = [
  { kind: "function", re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:const\s+|unsafe\s+)?fn\s+([A-Za-z_]\w*)/ },
  { kind: "type", re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union)\s+([A-Za-z_]\w*)/ },
  { kind: "impl", re: /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([A-Za-z_]\w*)/ },
];

const JVM = [
  { kind: "class", re: /^\s*(?:public|private|protected|internal|sealed|static|final|abstract|partial|\s)*\b(?:class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/ },
  { kind: "method", re: /^\s\s+(?:public|private|protected|internal|static|final|abstract|virtual|override|async|synchronized|\s)*[\w<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\([^;)]*\)\s*(?:\{|throws)/ },
];

const RUBY = [
  { kind: "class", re: /^\s*(?:class|module)\s+([A-Za-z_][\w:]*)/ },
  { kind: "function", re: /^\s*def\s+(?:self\.)?([A-Za-z_][\w?!=]*)/ },
];

const PHP = [
  { kind: "class", re: /^\s*(?:abstract\s+|final\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/ },
  { kind: "function", re: /^\s*(?:public|private|protected|static|abstract|final|\s)*function\s+([A-Za-z_]\w*)/ },
];

const SHELL = [
  { kind: "function", re: /^\s*(?:function\s+)?([A-Za-z_]\w*)\s*\(\s*\)\s*\{/ },
  { kind: "variable", re: /^([A-Z_][A-Z0-9_]*)=/ },
];

const IMPORTS = [
  /^\s*import\s.+$/,
  /^\s*(?:const|let|var)\s+.+=\s*require\(.+\)/,
  /^\s*export\s+(?:\*|\{[^}]*\})\s+from\s.+$/,
  /^\s*from\s+[\w.]+\s+import\s.+$/,
  /^\s*#include\s+[<"].+[>"]/,
  /^\s*use\s+[\w:{}*,\s]+;/,
  /^\s*require(?:_relative)?\s+['"].+['"]/,
];

const BY_EXT = new Map([
  [".js", JS], [".mjs", JS], [".cjs", JS], [".jsx", JS], [".ts", JS], [".tsx", JS],
  [".mts", JS], [".cts", JS], [".vue", JS], [".svelte", JS],
  [".py", PY], [".pyi", PY],
  [".go", GO],
  [".rs", RUST],
  [".java", JVM], [".cs", JVM], [".kt", JVM], [".scala", JVM], [".swift", JVM],
  [".c", JVM], [".h", JVM], [".cc", JVM], [".cpp", JVM], [".hpp", JVM],
  [".rb", RUBY],
  [".php", PHP],
  [".sh", SHELL], [".bash", SHELL], [".zsh", SHELL],
]);

const MANIFESTS = [
  "package.json", "requirements.txt", "pyproject.toml", "go.mod",
  "Cargo.toml", "composer.json", "Gemfile", "pom.xml", "build.gradle",
];

function rulesFor(target) {
  return BY_EXT.get(path.extname(String(target)).toLowerCase()) || null;
}

function escapeRegExp(value) {
  return String(value ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function fail(message) {
  return { ok: false, summary: "failed", output: message, error: message };
}

function splitLines(content) {
  return String(content ?? "").replace(/\r\n?/g, "\n").split("\n");
}

function isImport(line) {
  return IMPORTS.some((pattern) => pattern.test(line));
}

// One pass over a file, returning every declaration the language rules recognise.
function symbolsOf(lines, rules) {
  const found = [];
  lines.forEach((line, index) => {
    if (!line.trim() || line.trim().startsWith("*")) return;
    for (const rule of rules) {
      const match = rule.re.exec(line);
      if (!match) continue;
      const name = match[1];
      if (!name || KEYWORDS.has(name)) continue;
      found.push({ line: index + 1, kind: rule.kind, name, text: line.trim() });
      break;
    }
  });
  return found;
}

async function readText(ctx, abs) {
  if (ctx.ws.isBinaryName?.(abs)) return null;
  const stat = await ctx.ws.stat(abs);
  if (!stat?.isFile() || stat.size > 2_000_000) return null;
  let content;
  try { content = await ctx.ws.readFile(abs); } catch { return null; }
  if (content.includes("\u0000")) return null;
  return content;
}

// What a search covers: one named file, one folder, or every attached folder.
async function scopeOf(args, ctx) {
  if (!args?.path) return { root: undefined, file: null, where: "" };
  const resolved = ctx.ws.resolve(args.path);
  if (!resolved.ok) throw new Error(resolved.error);
  const stat = await ctx.ws.stat(resolved.abs);
  if (!stat) throw new Error(`Not found: ${resolved.rel}`);
  if (stat.isFile()) return { root: resolved.abs, file: resolved.abs, where: ` in ${resolved.rel}` };
  return { root: resolved.abs, file: null, where: ` under ${resolved.rel}` };
}

// The files the index cannot speak for: everything it does not read. They are walked
// separately so that a project of mixed languages still gets one answer covering all of it.
async function* patternFiles(scope, ctx) {
  if (scope.file) {
    if (!isIndexable(scope.file)) yield { abs: scope.file, rel: ctx.ws.display(scope.file) };
    return;
  }
  for await (const file of ctx.ws.walk({ root: scope.root, maxFiles: 20_000 })) {
    if (ctx.signal?.aborted) return;
    if (isIndexable(file.abs)) continue;
    if (!rulesFor(file.abs)) continue;
    yield { abs: file.abs, rel: ctx.ws.display(file.abs) };
  }
}

// The sentence a caller needs in front of every indexed answer: that a hit is a resolved
// binding rather than a string. The resolver's own limits follow when they bear on the
// question asked, quoted rather than paraphrased, and for the languages actually in the
// answer rather than all of them — Python's caveat about `getattr` in a reply that holds only
// TypeScript would be one more line for the reader to work out is not about their file.
function indexNote(languages, keys = [], extra = null) {
  const seen = new Set();
  const lines = [];
  for (const language of languages.length ? languages : ["javascript"]) {
    for (const key of keys) {
      const line = limitAbout(language, key);
      if (!line || seen.has(line)) continue;
      seen.add(line);
      lines.push(`  ${line}`);
    }
  }
  if (extra) lines.push(`  ${extra}`);
  return ["", `Answered from the code index: ${INDEXED_LANGUAGES} files were tokenized and their`
    + " bindings resolved, so a match in a comment, a string, a docstring or JSX prose is not"
    + " counted as a use.", ...lines];
}

// Which of the indexed languages a set of answers is actually about, so the note quotes those
// and no others.
const languagesIn = (rows) => [...new Set(rows.map((one) => languageOf(one)).filter(Boolean))];

const specTarget = (target) => {
  if (!target) return "";
  if (target.kind === "file") return target.rel;
  if (target.kind === "package") return `package ${target.package}`;
  if (target.kind === "missing") return "no such file";
  return target.kind;
};

// One outline row: the line it starts on, its nesting, the signature as written, and the
// facts a reader wants next — whether it leaves the file, and how much of the file uses it.
function outlineRows(items, depth, rows, cap) {
  for (const item of items) {
    if (rows.length >= cap) return;
    const span = item.endLine > item.line ? `-${item.endLine}` : "";
    const flags = [];
    if (item.isDefault) flags.push("default export");
    else if (item.exported) flags.push("exported");
    if (item.static) flags.push("static");
    if (item.accessor) flags.push(item.accessor);
    if (item.references) flags.push(`${item.references} ${item.references === 1 ? "use" : "uses"}`);
    const name = `${item.name}${item.params ? item.params : ""}`;
    const kind = item.kind.padEnd(Math.max(1, 11 - Math.min(depth * 2, 8)));
    rows.push(`  ${(String(item.line) + span).padStart(9)}  ${"  ".repeat(depth)}${kind} `
      + `${name.slice(0, 120)}${flags.length ? `  [${flags.join(", ")}]` : ""}`);
    if (item.children.length) outlineRows(item.children, depth + 1, rows, cap);
  }
}

// The indexed outline. It returns null rather than an error when the file cannot be indexed,
// so the caller can fall back to line patterns and say that it did.
async function indexedOutline(abs, ctx) {
  const index = indexFor(ctx.ws);
  const entry = await index.entry(abs);
  if (!entry.out) return null;
  const out = entry.out;
  const rows = [];
  outlineRows(out.outline, 0, rows, 400);
  const counted = (function count(items) {
    return items.reduce((total, item) => total + 1 + count(item.children), 0);
  }(out.outline));

  const imports = [];
  for (const record of out.imports.slice(0, 60)) {
    const target = await index.resolveSpec(abs, record.spec);
    const names = record.sideEffect ? "(side effect only)" : record.names.map((one) => one.local).join(", ");
    imports.push(`  ${String(record.line).padStart(5)}  ${record.spec.slice(0, 60).padEnd(40)}`
      + `${specTarget(target).padEnd(28)}${names.slice(0, 60)}`);
  }
  const exported = out.exports.map((record) => (record.kind === "re-export"
    ? `${record.name} from ${record.from}` : record.name));
  const problems = out.problems.slice(0, 5)
    .map((problem) => `  line ${problem.line}: ${problem.message}`);

  const head = `${entry.rel} — ${entry.lines} lines, ${counted} declarations in the outline,`
    + ` ${out.declarations.length} bindings in all, ${out.exports.length} exports`;
  const loose = out.unresolved.length
    ? [`${out.unresolved.length} names are used here but declared nowhere this index can see`
      + ` (${out.unresolved.slice(0, 8).map((one) => one.name).join(", ")}): each is a global,`
      + " a missing import, or a typo."]
    : [];
  const body = rows.length ? rows : ["  nothing is declared at the top level of this file"];
  const output = [
    head, "", ...body,
    ...(counted > rows.length ? [`  … capped at 400 of ${counted} rows`] : []),
    ...(imports.length ? ["", `imports (${out.imports.length}):`, ...imports] : []),
    ...(exported.length ? ["", `exports: ${exported.join(", ").slice(0, 600)}`] : []),
    ...(problems.length ? ["", "the tokenizer could not read all of this file:", ...problems] : []),
    ...(loose.length ? ["", ...loose] : []),
    ...indexNote([out.language], out.problems.length ? [] : ["perFile"]),
  ].join("\n");

  return {
    ok: true,
    summary: `${counted} symbols${out.problems.length ? ", with problems" : ""}`,
    output,
    data: {
      symbols: counted, lines: entry.lines, indexed: true,
      exports: out.exports.length, imports: out.imports.length, problems: out.problems.length,
    },
  };
}

export const outlineTool = {
  name: "outline",
  title: "Outline",
  group: "code",
  risk: "safe",
  description: `Map the structure of a file — its classes, functions, methods, types, imports and exports with line numbers — without returning the body. Use this before read_file on anything long: it costs a fraction of the context and tells you which lines to read. ${INDEXED_LANGUAGES} are indexed, so the nesting and the signatures are the ones actually written; other languages fall back to line patterns.`,
  parameters: {
    type: "object",
    required: ["path"],
    properties: {
      path: { type: "string", description: "File to outline" },
    },
  },
  summarize: (args) => String(args?.path ?? ""),
  async preview() { return null; },
  async run(args, ctx) {
    const resolved = ctx.ws.resolve(args?.path);
    if (!resolved.ok) return fail(resolved.error);
    const stat = await ctx.ws.stat(resolved.abs);
    if (!stat) return fail(`File not found: ${resolved.rel}`);
    if (stat.isDirectory()) return fail(`${resolved.rel} is a folder. Use list_dir, or outline a file inside it.`);
    if (isIndexable(resolved.abs)) {
      const indexed = await indexedOutline(resolved.abs, ctx);
      if (indexed) return indexed;
    }
    const content = await readText(ctx, resolved.abs);
    if (content === null) return fail(`${resolved.rel} cannot be outlined: it is binary or too large.`);

    const lines = splitLines(content);
    const rules = rulesFor(resolved.abs);
    const imports = lines
      .map((line, index) => ({ line: index + 1, text: line.trim() }))
      .filter((entry) => isImport(entry.text))
      .slice(0, 40);
    const symbols = rules ? symbolsOf(lines, rules) : [];
    const shown = symbols.slice(0, 400);

    if (!rules) {
      return {
        ok: true,
        summary: `${lines.length} lines, no parser`,
        output: `${resolved.rel} (${lines.length} lines)\nNo outline rules for this file type. Use read_file, or grep for what you need.`,
      };
    }
    const body = shown.map((entry) => `  ${String(entry.line).padStart(5)}  ${entry.kind.padEnd(9)}${entry.name}`);
    const head = `${resolved.rel} (${lines.length} lines, ${symbols.length} symbols, by line pattern)`;
    const importBlock = imports.length
      ? ["", "imports:", ...imports.map((entry) => `  ${String(entry.line).padStart(5)}  ${entry.text.slice(0, 160)}`)]
      : [];
    const note = symbols.length > shown.length ? [`  … capped at 400 of ${symbols.length} symbols`] : [];
    const tail = ["", `Matched by line pattern: ${path.extname(resolved.abs) || "this file type"} is not`
      + " indexed, so a declaration written across two lines, or one inside a comment or a"
      + " string, may be missed or invented here. Read the lines to be sure."];
    const output = symbols.length
      ? [head, ...body, ...note, ...importBlock, ...tail].join("\n")
      : [head, "No declarations recognised. Use read_file for the body, or grep for a specific string.", ...importBlock, ...tail].join("\n");

    return { ok: true, summary: `${symbols.length} symbols`, output, data: { symbols: symbols.length, lines: lines.length } };
  },
};

const KINDS = ["any", ...KIND_FAMILIES.keys(), "impl"];

// A declaration, as one line: where it is, what it is, how it is written, and the two facts
// that decide whether it is the one you were looking for — does it leave the file, and does
// anything in the file use it.
function declarationRow(match) {
  const flags = [];
  if (match.isDefault) flags.push("default export");
  else if (match.exported) flags.push("exported");
  if (match.scope && match.scope !== "module") flags.push(`inside a ${match.scope}`);
  if (typeof match.references === "number") {
    flags.push(`${match.references} ${match.references === 1 ? "use" : "uses"} in this file`);
  }
  return `  ${match.rel}:${match.line}  ${match.kind.padEnd(9)} ${match.text.slice(0, 160)}`
    + `${flags.length ? `\n      [${flags.join(", ")}]` : ""}`;
}

export const findSymbolTool = {
  name: "find_symbol",
  title: "Find Symbol",
  group: "code",
  risk: "safe",
  description: `Find where a function, class, type or variable is declared across the attached folders. In ${INDEXED_LANGUAGES} this reads the code index, so it matches real declarations and never a mention in a comment, a string, a docstring or JSX prose — it answers "where does this come from" in one call. Other languages fall back to line patterns, and the answer says so.`,
  parameters: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", description: "Exact symbol name" },
      path: { type: "string", description: "Folder or file to narrow the search to" },
      kind: { type: "string", description: `Restrict to one of: ${KINDS.join(", ")} (default any)` },
    },
  },
  summarize: (args) => String(args?.name ?? ""),
  async preview() { return null; },
  async run(args, ctx) {
    const wanted = String(args?.name ?? "").trim();
    if (!wanted) return fail("name is required.");
    const kind = String(args?.kind || "any").toLowerCase();
    if (!KINDS.includes(kind)) return fail(`kind must be one of: ${KINDS.join(", ")}.`);

    let scope;
    try { scope = await scopeOf(args, ctx); } catch (error) { return fail(error.message); }
    const index = indexFor(ctx.ws);
    let indexed = { matches: [], scanned: 0, skipped: [], locals: 0, truncated: false };
    if (kind !== "impl") {
      try {
        indexed = await index.findDeclarations({
          name: wanted, kind, root: scope.root, limit: 60, signal: ctx.signal,
        });
      } catch (error) { return fail(error.message); }
    }

    // The rest of the tree, where a line pattern is the only reading available.
    const patterned = [];
    let scannedByPattern = 0;
    try {
      for await (const file of patternFiles(scope, ctx)) {
        if (indexed.matches.length + patterned.length >= 60) break;
        const content = await readText(ctx, file.abs);
        if (content === null) continue;
        scannedByPattern += 1;
        if (!content.includes(wanted)) continue;
        for (const symbol of symbolsOf(splitLines(content), rulesFor(file.abs))) {
          if (symbol.name !== wanted) continue;
          if (kind !== "any" && symbol.kind !== kind) continue;
          patterned.push(`  ${file.rel}:${symbol.line}  ${symbol.kind.padEnd(9)} ${symbol.text.slice(0, 160)}`);
          if (indexed.matches.length + patterned.length >= 60) break;
        }
      }
    } catch (error) { return fail(error.message); }

    const total = indexed.matches.length + patterned.length;
    const where = `${indexed.scanned} indexed file${indexed.scanned === 1 ? "" : "s"}`
      + `${scannedByPattern ? ` and ${scannedByPattern} matched by line pattern` : ""}`;
    if (!total) {
      const because = [
        `No declaration of "${wanted}" found${scope.where} in ${where}.`,
        "It may be imported from a dependency, be a built-in, be built at runtime from a"
        + " string, or be spelled differently. Try grep for a looser match, or deps to see"
        + " which package would bring it in.",
        ...(indexed.locals ? [`${indexed.locals} parameter or catch bindings are named "${wanted}";`
          + " ask for kind=any with a path inside one file to see them."] : []),
      ];
      return { ok: true, summary: "no declaration found", output: because.join("\n") };
    }

    const blocks = [`"${wanted}" — ${total} declaration${total === 1 ? "" : "s"} in ${where}`, ""];
    if (indexed.matches.length) blocks.push(...indexed.matches.map(declarationRow));
    if (patterned.length) {
      blocks.push("", "by line pattern, in languages this index does not read:", ...patterned);
    }
    const tail = [];
    if (indexed.truncated || patterned.length + indexed.matches.length >= 60) tail.push("[capped at 60 declarations]");
    if (indexed.locals) {
      tail.push(`${indexed.locals} parameter, catch or type-parameter bindings named "${wanted}"`
        + " are not listed: a common word would bury the answer in them.");
    }
    if (indexed.skipped.length) {
      const first = indexed.skipped.slice(0, 3).map((one) => `${one.rel} (${one.why})`).join("; ");
      tail.push(`${indexed.skipped.length} file${indexed.skipped.length === 1 ? " was" : "s were"} not indexed: ${first}.`);
    }
    return {
      ok: true,
      summary: `${total} declaration${total === 1 ? "" : "s"}`,
      output: [...blocks, ...(tail.length ? ["", ...tail] : []), ...indexNote(languagesIn(indexed.matches.map((one) => one.rel)), ["perFile"])].join("\n"),
      data: { count: total, indexed: indexed.matches.length, patterned: patterned.length },
    };
  },
};

export const findReferencesTool = {
  name: "find_references",
  title: "References",
  group: "code",
  risk: "safe",
  description: `Find every use of an identifier across the attached folders, grouped by file, with declarations marked. Use it before renaming or changing a signature so you can see everything that would break. In ${INDEXED_LANGUAGES} each hit is a resolved binding, so \`list.add\` is not counted as a use of a local \`add\`, and neither is the word inside a comment or a string; those member accesses are counted separately and can be asked for.`,
  parameters: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", description: "Identifier to look for" },
      path: { type: "string", description: "Folder or file to narrow the search to" },
      members: { type: "boolean", description: "Include member accesses — `x.name`, `{ name: … }` — which a rename of the binding would not touch (default false)" },
      max_results: { type: "integer", description: "Stop after this many references (default 80, maximum 300)" },
    },
  },
  summarize: (args) => String(args?.name ?? ""),
  async preview() { return null; },
  async run(args, ctx) {
    const wanted = String(args?.name ?? "").trim();
    if (!wanted) return fail("name is required.");
    const cap = Math.max(1, Math.min(300, Number(args?.max_results) || 80));
    const members = args?.members === true;
    let scope;
    try { scope = await scopeOf(args, ctx); } catch (error) { return fail(error.message); }

    const index = indexFor(ctx.ws);
    let found;
    try {
      found = await index.findReferences({
        name: wanted, root: scope.root, limit: cap, perFile: 20, members, signal: ctx.signal,
      });
    } catch (error) { return fail(error.message); }

    const blocks = found.groups.map((group) => {
      // Several uses often sit on one line — `entry.rel, entry.abs` — and printing that line
      // once per use fills the answer with copies. The count says how many are there.
      const byLine = new Map();
      for (const hit of group.hits) {
        const seen = byLine.get(hit.line) || { uses: 0, declared: false, loose: false, text: hit.text };
        if (hit.role.startsWith("declared")) seen.declared = true;
        else {
          seen.uses += 1;
          if (!hit.resolved && !hit.global) seen.loose = true;
        }
        byLine.set(hit.line, seen);
      }
      const rows = [...byLine.entries()].map(([line, hit]) => {
        // `*` is a declaration; `?` is a name that resolved to nothing at all, which is
        // either a global this index does not know or a bug waiting to be found.
        const marker = hit.declared ? "*" : (hit.loose ? "?" : " ");
        const many = hit.uses > 1 ? `  (${hit.uses} uses)` : "";
        return `  ${String(line).padStart(5)}:${marker} ${hit.text.slice(0, 200)}${many}`;
      });
      const shown = [...byLine.values()].reduce((sum, hit) => sum + hit.uses, 0);
      const more = group.total > shown ? ` of ${group.total}` : "";
      const declared = group.declarations
        ? `, ${group.declarations} declaration${group.declarations === 1 ? "" : "s"}` : "";
      return `${group.rel} (${shown}${more} use${shown === 1 ? "" : "s"}${declared},`
        + ` on ${rows.length} line${rows.length === 1 ? "" : "s"})\n${rows.join("\n")}`;
    });

    // The pattern half covers the languages the index does not read at all.
    const pattern = new RegExp(`\\b${escapeRegExp(wanted)}\\b`);
    let patternTotal = 0;
    try {
      for await (const file of patternFiles(scope, ctx)) {
        if (found.total + patternTotal >= cap) break;
        const content = await readText(ctx, file.abs);
        if (content === null || !content.includes(wanted)) continue;
        const lines = splitLines(content);
        const declared = new Set(symbolsOf(lines, rulesFor(file.abs))
          .filter((one) => one.name === wanted).map((one) => one.line));
        const rows = [];
        for (let n = 0; n < lines.length && found.total + patternTotal < cap; n += 1) {
          if (!pattern.test(lines[n])) continue;
          patternTotal += 1;
          if (rows.length >= 20) continue;
          rows.push(`  ${String(n + 1).padStart(5)}:${declared.has(n + 1) ? "*" : " "} ${lines[n].trim().slice(0, 200)}`);
        }
        if (rows.length) blocks.push(`${file.rel} (${rows.length}, by line pattern)\n${rows.join("\n")}`);
      }
    } catch (error) { return fail(error.message); }

    const total = found.total + patternTotal;
    if (!total) {
      const nothing = [`No references to "${wanted}" found${scope.where}.`];
      if (found.memberHits) {
        nothing.push(`${found.memberHits} member access${found.memberHits === 1 ? "" : "es"} named`
          + ` "${wanted}" exist — \`x.${wanted}\` or \`{ ${wanted}: … }\` — but none of them is a use`
          + " of a binding by that name. Pass members=true to list them.");
      }
      return { ok: true, summary: "no references", output: nothing.join("\n") };
    }

    const tail = [`${found.declarations} of these ${found.declarations === 1 ? "is a declaration" : "are declarations"}, marked with *.`];
    if (found.memberHits && !members) {
      tail.push(`${found.memberHits} member access${found.memberHits === 1 ? "" : "es"} named "${wanted}"`
        + " are left out: they are properties of some object, not uses of this binding, and"
        + " renaming the binding would not touch them. Pass members=true to see them.");
    }
    if (found.truncated || total >= cap) tail.push(`[capped at ${cap} references]`);
    if (patternTotal) tail.push(`${patternTotal} of them were matched by line pattern, in files this index does not read.`);
    return {
      ok: true,
      summary: `${total} references in ${blocks.length} file${blocks.length === 1 ? "" : "s"}`,
      output: [blocks.join("\n\n"), "", ...tail, ...indexNote(languagesIn(found.groups.map((one) => one.rel)), ["members", "dynamic"])].join("\n"),
      data: { total, files: blocks.length, members: found.memberHits, declarations: found.declarations },
    };
  },
};

function manifestSummary(name, content) {
  if (name === "package.json") {
    try {
      const parsed = JSON.parse(content);
      const runtime = Object.keys(parsed.dependencies || {});
      const dev = Object.keys(parsed.devDependencies || {});
      const scripts = Object.keys(parsed.scripts || {});
      return [
        `package.json — ${parsed.name || "(unnamed)"}@${parsed.version || "0.0.0"}`,
        `  dependencies (${runtime.length}): ${runtime.join(", ") || "none"}`,
        `  devDependencies (${dev.length}): ${dev.join(", ") || "none"}`,
        `  scripts: ${scripts.join(", ") || "none"}`,
      ].join("\n");
    } catch { return "package.json — could not be parsed"; }
  }
  const lines = splitLines(content).map((line) => line.trim()).filter(Boolean).slice(0, 25);
  return `${name} —\n${lines.map((line) => `  ${line.slice(0, 120)}`).join("\n")}`;
}

// What one indexed file depends on, and what depends on it. Both halves are resolved to
// real paths rather than matched by name, so `./log.js` and `../log.js` are recognised as
// the same import and `logger.js` is not mistaken for it.
async function indexedDeps(abs, ctx) {
  const index = indexFor(ctx.ws);
  const { entry, imports } = await index.importsOf(abs);
  if (!entry.out) return null;
  const mine = imports.map((record) => {
    const names = record.sideEffect ? "(side effect only)" : record.names.map((one) => one.local).join(", ");
    return `  ${String(record.line).padStart(5)}  ${record.spec.slice(0, 50).padEnd(38)}`
      + `${specTarget(record.target).padEnd(30)}${names.slice(0, 60)}`;
  });
  const importers = await index.importersOf(abs, { limit: 60, signal: ctx.signal });
  const used = importers.map((one) => `  ${one.rel}:${one.line}  ${one.reExport ? "re-exports" : "imports"} `
    + `${one.names.length ? one.names.join(", ").slice(0, 80) : "(side effect only)"}`);
  const missing = imports.filter((record) => record.target.kind === "missing");
  const packages = [...new Set(imports
    .filter((record) => record.target.kind === "package")
    .map((record) => record.target.package))];

  const output = [
    `${entry.rel} imports (${imports.length}):`,
    ...(mine.length ? mine : ["  nothing"]),
    "",
    `imported by (${importers.length}):`,
    ...(used.length ? used : ["  nothing in the attached folders imports this file"]),
    ...(packages.length ? ["", `outside packages: ${packages.join(", ")}`] : []),
    ...(missing.length ? ["", "these specifiers resolve to no file on disk:",
      ...missing.map((one) => `  line ${one.line}: ${one.spec}`)] : []),
    ...indexNote([entry.out.language], ["surface"]),
  ].join("\n");
  return {
    ok: true,
    summary: `${imports.length} imports, ${importers.length} importers`,
    output,
    data: { imports: imports.length, importers: importers.length, missing: missing.length },
  };
}

export const depsTool = {
  name: "deps",
  title: "Deps",
  group: "code",
  risk: "safe",
  description: `Report dependencies. Given a ${INDEXED_LANGUAGES} file, list what it imports — with every specifier resolved to a file, a builtin, a package or nothing at all — and which files import it. Given a folder or nothing, summarise the project's declared dependencies and scripts from whichever manifest it uses. Call this before adding a library, to see what is already available. For the shape of the whole tree at once, use project_map.`,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "A file to trace, or a folder to summarise (default the attached folder root)" },
    },
  },
  summarize: (args) => String(args?.path || "project"),
  async preview() { return null; },
  async run(args, ctx) {
    const resolved = ctx.ws.resolve(args?.path || ".");
    if (!resolved.ok) return fail(resolved.error);
    const stat = await ctx.ws.stat(resolved.abs);
    if (!stat) return fail(`Not found: ${resolved.rel}`);

    if (stat.isFile()) {
      if (isIndexable(resolved.abs)) {
        const indexed = await indexedDeps(resolved.abs, ctx);
        if (indexed) return indexed;
      }
      const content = await readText(ctx, resolved.abs);
      if (content === null) return fail(`${resolved.rel} cannot be read as text.`);
      const mine = splitLines(content).filter((line) => isImport(line.trim())).map((line) => `  ${line.trim().slice(0, 160)}`);
      const base = path.basename(resolved.abs, path.extname(resolved.abs));
      const needle = new RegExp(`['"\`][^'"\`]*${escapeRegExp(base)}(?:\\.\\w+)?['"\`]`);
      const importers = [];
      for await (const file of ctx.ws.walk({ maxFiles: 20_000 })) {
        if (ctx.signal?.aborted || importers.length >= 60) break;
        if (file.abs === resolved.abs) continue;
        const other = await readText(ctx, file.abs);
        if (other === null) continue;
        if (splitLines(other).some((line) => isImport(line.trim()) && needle.test(line))) importers.push(`  ${ctx.ws.display(file.abs)}`);
      }
      return {
        ok: true,
        summary: `${mine.length} imports, ${importers.length} importers`,
        output: [
          `${resolved.rel} imports (${mine.length}):`,
          ...(mine.length ? mine.slice(0, 60) : ["  none"]),
          "",
          `imported by (${importers.length}):`,
          ...(importers.length ? importers : ["  nothing in the attached folders"]),
          "",
          "Matched by line pattern on the file's name, not by resolving each specifier: a"
          + " file with a name ending the same way would be listed here too, and an import"
          + " written across two lines would be missed.",
        ].join("\n"),
      };
    }

    const blocks = [];
    for (const name of MANIFESTS) {
      const abs = path.join(resolved.abs, name);
      const info = await ctx.ws.stat(abs);
      if (!info?.isFile()) continue;
      try { blocks.push(manifestSummary(name, await ctx.ws.readFile(abs))); } catch { /* unreadable, skip */ }
    }
    let edges = 0;
    let files = 0;
    for await (const file of ctx.ws.walk({ root: resolved.abs, maxFiles: 20_000 })) {
      if (ctx.signal?.aborted) break;
      if (!rulesFor(file.abs)) continue;
      const content = await readText(ctx, file.abs);
      if (content === null) continue;
      files += 1;
      edges += splitLines(content).filter((line) => isImport(line.trim())).length;
    }
    blocks.push(`internal: ${files} source files, ${edges} import statements`);
    if (blocks.length === 1) blocks.unshift("No dependency manifest found in this folder.");
    return { ok: true, summary: `${files} source files`, output: blocks.join("\n\n"), data: { files, edges } };
  },
};

// The shape of a codebase in one answer: which files hold it together, which are entry
// points, which specifiers point at nothing, and which imports run in a ring. A model that
// asks this first knows where to start reading instead of guessing from file names.
export const projectMapTool = {
  name: "project_map",
  title: "Project Map",
  group: "code",
  risk: "safe",
  description: `Build the import graph of the attached folders in one pass, over every ${INDEXED_LANGUAGES} file in them: the files most depended on, the entry points nothing imports, the outside packages reached for, every specifier that resolves to no file, and any import cycles. Call this when you arrive in an unfamiliar codebase, or before a move or a rename, to see what the change would reach.`,
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Folder to map (default every attached folder)" },
      limit: { type: "integer", description: "How many files to list in each section (default 15, maximum 60)" },
    },
  },
  summarize: (args) => String(args?.path || "project"),
  async preview() { return null; },
  async run(args, ctx) {
    let root;
    if (args?.path) {
      const resolved = ctx.ws.resolve(args.path);
      if (!resolved.ok) return fail(resolved.error);
      const stat = await ctx.ws.stat(resolved.abs);
      if (!stat) return fail(`Not found: ${resolved.rel}`);
      if (stat.isFile()) return fail(`${resolved.rel} is a file. Use deps for one file, or map the folder it is in.`);
      root = resolved.abs;
    }
    const show = Math.max(1, Math.min(60, Number(args?.limit) || 15));
    const index = indexFor(ctx.ws);
    let graph;
    try { graph = await index.graph({ root, signal: ctx.signal }); } catch (error) { return fail(error.message); }

    const all = [...graph.files.values()];
    if (!all.length) {
      return {
        ok: true,
        summary: "nothing to map",
        output: `No ${INDEXED_LANGUAGES} files were found${args?.path ? ` under ${args.path}` : ""},`
          + " so there is no import graph to draw. Use list_dir or glob to see what is there.",
      };
    }
    const edges = all.reduce((total, file) => total + file.imports.length, 0);
    const busiest = [...all].sort((a, b) => b.importedBy.length - a.importedBy.length)
      .filter((file) => file.importedBy.length > 0).slice(0, show);
    const roots = all.filter((file) => file.importedBy.length === 0);
    const packages = [...graph.packages.entries()].sort((a, b) => b[1] - a[1]);
    const largest = [...all].sort((a, b) => b.lines - a.lines).slice(0, Math.min(show, 8));

    const output = [
      `${all.length} indexed files, ${edges} imports between them, ${graph.packages.size} outside packages`,
      "",
      `most depended on (${busiest.length ? `top ${busiest.length}` : "none"}):`,
      ...busiest.map((file) => `  ${String(file.importedBy.length).padStart(4)} importers  ${file.rel}`
        + `  (${file.lines} lines, ${file.exports} exports)`),
      "",
      `nothing imports these ${roots.length} files — entry points, scripts, tests, or dead code:`,
      ...roots.slice(0, show).map((file) => `  ${file.rel}  (${file.lines} lines)`),
      ...(roots.length > show ? [`  … and ${roots.length - show} more`] : []),
      "",
      `largest by line count:`,
      ...largest.map((file) => `  ${String(file.lines).padStart(5)}  ${file.rel}`),
      ...(packages.length ? ["", "outside packages, by how many files reach for them:",
        ...packages.slice(0, show).map(([name, count]) => `  ${String(count).padStart(4)}  ${name}`)] : []),
      ...(graph.missing.length ? ["", `${graph.missing.length} imports resolve to no file on disk:`,
        ...graph.missing.slice(0, show).map((one) => `  ${one.rel}:${one.line}  ${one.spec}`)] : []),
      ...(graph.cycles.length ? ["", `${graph.cycles.length} import cycles — legal, but the reason a`
        + " half-initialised import reads as undefined:",
      ...graph.cycles.slice(0, show).map((ring) => `  ${ring.join(" → ")} → ${ring[0]}`)] : []),
      ...(graph.problems.length ? ["", `${graph.problems.length} files the tokenizer could not read in full:`,
        ...graph.problems.slice(0, show).map((one) => `  ${one.rel}:${one.line}  ${one.message}`)] : []),
      ...indexNote(languagesIn(all.map((one) => one.rel)), ["surface"],
        "A file reached only by a dynamic import or a bare string is counted as an entry point."),
    ].join("\n");

    return {
      ok: true,
      summary: `${all.length} files, ${edges} imports`,
      output,
      data: {
        files: all.length, edges, packages: graph.packages.size,
        missing: graph.missing.length, cycles: graph.cycles.length, roots: roots.length,
      },
    };
  },
};

export const callTreeTool = {
  name: "call_tree",
  title: "Call tree",
  group: "code",
  risk: "safe",
  description: "Build a hierarchical call tree showing callers (who calls this function), callees (what this function calls), or both, up to a specified depth. Works across JavaScript, TypeScript, Python, Go and Rust. Use this to trace execution flow and understand call graphs without opening many files.",
  parameters: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", description: "Function, method, or entry-point name to trace" },
      direction: { type: "string", enum: ["callers", "callees", "both"], description: "Direction to trace (default: both)" },
      depth: { type: "integer", description: "Maximum recursion depth (1-5, default: 3)" },
      path: { type: "string", description: "Optional file or folder to limit the search scope" },
    },
  },
  summarize: (args) => `${args?.direction ?? "both"} tree of "${args?.name ?? ""}"`,
  async run(args, ctx) {
    const wanted = String(args?.name ?? "").trim();
    if (!wanted) return fail("A function or method name is required.");
    const direction = args?.direction || "both";
    const maxDepth = Math.max(1, Math.min(Number(args?.depth) || 3, 5));
    const index = indexFor(ctx.ws);

    const callersTree = [];
    const calleesTree = [];

    const decls = await index.findDeclarations({ name: wanted, limit: 10, signal: ctx.signal });
    const targetDecl = decls?.matches?.[0] || null;

    async function traceCallers(symName, curDepth, visited = new Set()) {
      if (curDepth > maxDepth || visited.has(symName)) return [];
      visited.add(symName);
      const refs = await index.findReferences({ name: symName, limit: 30, signal: ctx.signal });
      const nodes = [];
      const calls = (refs?.matches || []).filter((r) => r.role === "call" || r.role === "reference");
      for (const call of calls.slice(0, 8)) {
        const callerName = call.enclosing || call.scopeName || (call.rel ? `${call.rel}:${call.line}` : "anonymous");
        const children = await traceCallers(callerName, curDepth + 1, new Set(visited));
        nodes.push({ name: callerName, rel: call.rel, line: call.line, children });
      }
      return nodes;
    }

    async function traceCallees(decl, curDepth, visited = new Set()) {
      if (!decl || curDepth > maxDepth) return [];
      const entry = await index.entry(decl.abs);
      if (!entry?.out?.calls) return [];
      const nodes = [];
      const startLine = decl.line;
      const endLine = decl.endLine || (startLine + 60);
      const scopedCalls = entry.out.calls.filter((c) => c.line >= startLine && c.line <= endLine);
      for (const c of scopedCalls.slice(0, 10)) {
        const calleeName = c.target || c.callee;
        if (visited.has(calleeName)) continue;
        const nextVisited = new Set(visited);
        nextVisited.add(calleeName);
        const subDecls = await index.findDeclarations({ name: calleeName, limit: 1 });
        const subDecl = subDecls?.matches?.[0] || null;
        const children = subDecl ? await traceCallees(subDecl, curDepth + 1, nextVisited) : [];
        nodes.push({ name: c.callee, rel: entry.rel, line: c.line, children });
      }
      return nodes;
    }

    if (direction === "callers" || direction === "both") {
      const callers = await traceCallers(wanted, 1);
      callersTree.push(...callers);
    }

    if ((direction === "callees" || direction === "both") && targetDecl) {
      const callees = await traceCallees(targetDecl, 1);
      calleesTree.push(...callees);
    }

    function renderBranch(nodes, prefix = "", isCaller = true) {
      const lines = [];
      nodes.forEach((node, idx) => {
        const isLast = idx === nodes.length - 1;
        const marker = isLast ? "└─ " : "├─ ";
        const sym = isCaller ? "▲" : "▼";
        lines.push(`${prefix}${marker}${sym} ${node.name} (${node.rel ? `${node.rel}:${node.line}` : ""})`);
        if (node.children?.length) {
          const childPrefix = prefix + (isLast ? "   " : "│  ");
          lines.push(...renderBranch(node.children, childPrefix, isCaller));
        }
      });
      return lines;
    }

    const outputLines = [
      `Call tree for "${wanted}" (depth: ${maxDepth})`,
      "",
    ];

    if (direction === "callers" || direction === "both") {
      outputLines.push(`[Callers — who calls ${wanted}]`);
      if (callersTree.length) {
        outputLines.push(...renderBranch(callersTree, "  ", true));
      } else {
        outputLines.push("  (no direct callers observed in indexed files)");
      }
      outputLines.push("");
    }

    if (direction === "callees" || direction === "both") {
      outputLines.push(`[Callees — what ${wanted} calls]`);
      if (calleesTree.length) {
        outputLines.push(...renderBranch(calleesTree, "  ", false));
      } else {
        outputLines.push(`  (no direct function calls observed inside ${wanted})`);
      }
    }

    return {
      ok: true,
      summary: `Call tree for "${wanted}"`,
      output: outputLines.join("\n"),
      data: { name: wanted, callers: callersTree.length, callees: calleesTree.length },
    };
  },
};

export const typeDefTool = {
  name: "type_def",
  title: "Type definition",
  group: "code",
  risk: "safe",
  description: "Find the structural definition of a type, interface, struct, class, enum, or type alias across JavaScript, TypeScript, Python, Go and Rust. Inspects declared fields, properties, receiver methods, and inheritance.",
  parameters: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", description: "Type, interface, struct, class, or enum name" },
      path: { type: "string", description: "Optional file or folder to focus the resolution" },
    },
  },
  summarize: (args) => `type definition of "${args?.name ?? ""}"`,
  async run(args, ctx) {
    const wanted = String(args?.name ?? "").trim();
    if (!wanted) return fail("A type name is required.");
    const index = indexFor(ctx.ws);

    const decls = await index.findDeclarations({
      name: wanted,
      kind: "type",
      root: args?.path ? path.resolve(ctx.ws.root, args.path) : undefined,
      limit: 20,
      signal: ctx.signal,
    });

    const matches = decls?.matches?.length ? decls.matches : (await index.findDeclarations({
      name: wanted,
      kind: "any",
      limit: 20,
      signal: ctx.signal,
    }))?.matches || [];

    if (!matches.length) {
      return {
        ok: true,
        summary: `no type definition found for "${wanted}"`,
        output: `No type, struct, class, or interface named "${wanted}" was found in indexed source.\n`
          + "It may be a standard library built-in, an external package type, or spelled differently.",
      };
    }

    const output = [
      `Type definition for "${wanted}" (${matches.length} declaration${matches.length === 1 ? "" : "s"}):`,
      "",
    ];

    for (const match of matches) {
      output.push(`  ${match.rel}:${match.line} [${match.kind}${match.exported ? ", exported" : ""}]`);
      if (match.signature || match.text) {
        output.push(`    ${(match.signature || match.text).slice(0, 160)}`);
      }
      const entry = await index.entry(match.abs);
      if (entry?.out?.outline) {
        const item = entry.out.outline.find((o) => o.name === wanted);
        if (item?.children?.length) {
          output.push(`    Members / Fields (${item.children.length}):`);
          for (const child of item.children.slice(0, 15)) {
            output.push(`      - ${child.kind} ${child.name} [line ${child.line}]`);
          }
          if (item.children.length > 15) {
            output.push(`      … and ${item.children.length - 15} more`);
          }
        }
      }
      output.push("");
    }

    return {
      ok: true,
      summary: `Found ${matches.length} declaration${matches.length === 1 ? "" : "s"} for "${wanted}"`,
      output: output.join("\n").trimEnd(),
      data: { name: wanted, count: matches.length },
    };
  },
};

export const codeTools = [
  outlineTool,
  findSymbolTool,
  findReferencesTool,
  depsTool,
  projectMapTool,
  callTreeTool,
  typeDefTool,
];
export default codeTools;

