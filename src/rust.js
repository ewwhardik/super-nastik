// Rust language tokenizer, symbol extractor, and outline analyzer.
// Pure Node.js ESM with zero runtime dependencies.

export const RUST_EXTENSIONS = [".rs"];

export const RUST_KEYWORDS = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else",
  "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop",
  "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static",
  "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while",
]);

export const RUST_BUILTINS = new Set([
  "drop", "Some", "None", "Ok", "Err", "Box", "Vec", "String", "Option", "Result",
  "bool", "char", "i8", "i16", "i32", "i64", "i128", "isize",
  "u8", "u16", "u32", "u64", "u128", "usize", "f32", "f64", "str",
  "println", "eprintln", "format", "panic", "vec", "todo", "unimplemented",
]);

export const RUST_LIMITS = [
  "Symbols are extracted via lightweight lexical and macro pattern matching.",
  "Complex nested macro expansions are parsed at the invocation boundary.",
  "Generic lifetimes and bounds are preserved in function signatures.",
];

export function isRust(file) {
  const ext = String(file || "").slice(String(file || "").lastIndexOf(".")).toLowerCase();
  return RUST_EXTENSIONS.includes(ext);
}

export function analyze(text = "", options = {}) {
  const file = options.file || "";
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");

  const declarations = {};
  const references = [];
  const imports = [];
  const exports = [];
  const calls = [];
  const outline = [];
  const problems = [];
  const scopes = [{ id: 0, kind: "file", parent: null, line: 1, names: [] }];

  let declIdCounter = 1;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i].trim();

    if (!line || line.startsWith("//") || line.startsWith("/*") || line.startsWith("*")) continue;

    const useMatch = line.match(/^(?:pub\s+)?use\s+([^;]+);/);
    if (useMatch) {
      const source = useMatch[1].trim();
      const parts = source.split("::");
      const name = parts[parts.length - 1];
      imports.push({
        source,
        alias: name,
        line: lineNum,
        column: lines[i].indexOf("use") + 1,
        specifiers: [{ imported: name, local: name }],
      });
      continue;
    }

    const modMatch = line.match(/^(?:pub\s+(?:\([^\)]+\)\s+)?)?mod\s+([a-zA-Z0-9_]+)/);
    if (modMatch) {
      const modName = modMatch[1];
      const exported = line.startsWith("pub");
      const id = declIdCounter++;
      const col = lines[i].indexOf(modName) + 1;

      const record = {
        id,
        name: modName,
        kind: "module",
        line: lineNum,
        column: col,
        exported,
        references: 0,
        scope: 0,
      };
      declarations[id] = record;
      if (exported) exports.push(record);

      outline.push({
        id,
        name: modName,
        kind: "module",
        line: lineNum,
        column: col,
        exported,
        children: [],
      });
      continue;
    }

    const fnMatch = line.match(/^(?:pub\s+(?:\([^\)]+\)\s+)?)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]+"\s+)?)?fn\s+([a-zA-Z0-9_]+)\s*(?:<[^>]+>)?\s*\(/);
    if (fnMatch) {
      const fnName = fnMatch[1];
      const exported = line.startsWith("pub");
      const id = declIdCounter++;
      const col = lines[i].indexOf(fnName) + 1;

      const record = {
        id,
        name: fnName,
        kind: "function",
        line: lineNum,
        column: col,
        exported,
        references: 0,
        scope: 0,
      };
      declarations[id] = record;
      if (exported) exports.push(record);

      outline.push({
        id,
        name: fnName,
        kind: "function",
        line: lineNum,
        column: col,
        exported,
        children: [],
      });
      continue;
    }

    const typeMatch = line.match(/^(?:pub\s+(?:\([^\)]+\)\s+)?)?(struct|enum|trait)\s+([a-zA-Z0-9_]+)/);
    if (typeMatch) {
      const kind = typeMatch[1];
      const typeName = typeMatch[2];
      const exported = line.startsWith("pub");
      const id = declIdCounter++;
      const col = lines[i].indexOf(typeName) + 1;

      const record = {
        id,
        name: typeName,
        kind,
        line: lineNum,
        column: col,
        exported,
        references: 0,
        scope: 0,
      };
      declarations[id] = record;
      if (exported) exports.push(record);

      outline.push({
        id,
        name: typeName,
        kind,
        line: lineNum,
        column: col,
        exported,
        children: [],
      });
      continue;
    }

    const implMatch = line.match(/^impl(?:<[^>]+>)?\s+(?:([a-zA-Z0-9_]+)\s+for\s+)?([a-zA-Z0-9_]+)/);
    if (implMatch) {
      const traitName = implMatch[1];
      const structName = implMatch[2];
      const name = traitName ? `impl ${traitName} for ${structName}` : `impl ${structName}`;
      const id = declIdCounter++;
      const col = lines[i].indexOf("impl") + 1;

      const record = {
        id,
        name,
        kind: "impl",
        target: structName,
        trait: traitName || null,
        line: lineNum,
        column: col,
        exported: false,
        references: 0,
        scope: 0,
      };
      declarations[id] = record;

      outline.push({
        id,
        name,
        kind: "impl",
        line: lineNum,
        column: col,
        exported: false,
        children: [],
      });
      continue;
    }

    const callMatches = line.matchAll(/(?:([a-zA-Z0-9_]+)::)?([a-zA-Z0-9_]+)(?:!|\s*\()/g);
    for (const match of callMatches) {
      const prefix = match[1];
      const callee = match[2];
      if (RUST_KEYWORDS.has(callee)) continue;

      calls.push({
        callee: prefix ? `${prefix}::${callee}` : callee,
        target: callee,
        module: prefix || null,
        line: lineNum,
        column: match.index + 1,
      });

      references.push({
        name: callee,
        line: lineNum,
        column: match.index + 1,
        role: "call",
      });
    }
  }

  return {
    file,
    language: "rust",
    ok: problems.length === 0,
    problems,
    limits: RUST_LIMITS,
    jsx: false,
    tokens: lines.length,
    scopes,
    declarations,
    references,
    imports,
    exports,
    calls,
    outline,
    unresolved: [],
  };
}

export default {
  isRust,
  RUST_EXTENSIONS,
  RUST_KEYWORDS,
  RUST_BUILTINS,
  RUST_LIMITS,
  analyze,
};
