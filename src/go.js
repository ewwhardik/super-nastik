// Go language tokenizer, symbol extractor, and outline analyzer.
// Pure Node.js ESM with zero runtime dependencies.

export const GO_EXTENSIONS = [".go"];

export const GO_KEYWORDS = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else",
  "fallthrough", "for", "func", "go", "goto", "if", "import", "interface",
  "map", "package", "range", "return", "select", "struct", "switch", "type", "var",
]);

export const GO_BUILTINS = new Set([
  "append", "cap", "close", "complex", "copy", "delete", "imag", "len",
  "make", "new", "panic", "print", "println", "real", "recover",
  "bool", "byte", "complex64", "complex128", "error", "float32", "float64",
  "int", "int8", "int16", "int32", "int64", "rune", "string",
  "uint", "uint8", "uint16", "uint32", "uint64", "uintptr",
  "true", "false", "iota", "nil",
]);

export const GO_LIMITS = [
  "Symbols are extracted via lightweight lexical parsing.",
  "Cross-package type inference is limited to imported identifier analysis.",
  "Generics type parameters are preserved in symbol names.",
];

export function isGo(file) {
  const ext = String(file || "").slice(String(file || "").lastIndexOf(".")).toLowerCase();
  return GO_EXTENSIONS.includes(ext);
}

export function isExported(name) {
  if (!name || typeof name !== "string") return false;
  const first = name.charAt(0);
  return first >= "A" && first <= "Z";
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

  let packageName = "main";
  let declIdCounter = 1;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i].trim();

    if (!line || line.startsWith("//")) continue;

    const pkgMatch = line.match(/^package\s+([a-zA-Z0-9_]+)/);
    if (pkgMatch) {
      packageName = pkgMatch[1];
      continue;
    }

    const singleImport = line.match(/^import\s+(?:([a-zA-Z0-9_]+)\s+)?["']([^"']+)["']/);
    if (singleImport) {
      const alias = singleImport[1] || singleImport[2].split("/").pop();
      imports.push({
        source: singleImport[2],
        alias,
        line: lineNum,
        column: lines[i].indexOf(singleImport[2]) + 1,
        specifiers: [{ imported: alias, local: alias }],
      });
      continue;
    }

    if (line.startsWith("import (") || line === "import (") {
      let j = i + 1;
      while (j < lines.length) {
        const impLine = lines[j].trim();
        if (impLine === ")") {
          i = j;
          break;
        }
        const impMatch = impLine.match(/^(?:([a-zA-Z0-9_]+)\s+)?["']([^"']+)["']/);
        if (impMatch) {
          const alias = impMatch[1] || impMatch[2].split("/").pop();
          imports.push({
            source: impMatch[2],
            alias,
            line: j + 1,
            column: lines[j].indexOf(impMatch[2]) + 1,
            specifiers: [{ imported: alias, local: alias }],
          });
        }
        j++;
      }
      continue;
    }

    const methodMatch = line.match(/^func\s+\(\s*(?:[a-zA-Z0-9_]+\s+)?\*?([a-zA-Z0-9_]+)\s*\)\s*([a-zA-Z0-9_]+)\s*(?:\[[^\]]+\])?\s*\(/);
    if (methodMatch) {
      const receiver = methodMatch[1];
      const methodName = methodMatch[2];
      const exported = isExported(methodName);
      const id = declIdCounter++;
      const col = lines[i].indexOf(methodName) + 1;

      const record = {
        id,
        name: methodName,
        kind: "method",
        receiver,
        line: lineNum,
        column: col,
        exported,
        references: 0,
        scope: 0,
      };
      declarations[id] = record;
      if (exported) exports.push(record);

      let parentOutline = outline.find((o) => o.name === receiver);
      if (!parentOutline) {
        parentOutline = {
          name: receiver,
          kind: "type",
          line: lineNum,
          column: col,
          children: [],
        };
        outline.push(parentOutline);
      }
      parentOutline.children.push({
        id,
        name: methodName,
        kind: "method",
        line: lineNum,
        column: col,
        exported,
        children: [],
      });
      continue;
    }

    const funcMatch = line.match(/^func\s+([a-zA-Z0-9_]+)\s*(?:\[[^\]]+\])?\s*\(/);
    if (funcMatch) {
      const funcName = funcMatch[1];
      const exported = isExported(funcName);
      const id = declIdCounter++;
      const col = lines[i].indexOf(funcName) + 1;

      const record = {
        id,
        name: funcName,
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
        name: funcName,
        kind: "function",
        line: lineNum,
        column: col,
        exported,
        children: [],
      });
      continue;
    }

    const typeMatch = line.match(/^type\s+([a-zA-Z0-9_]+)\s*(?:\[[^\]]+\])?\s+(struct|interface)/);
    if (typeMatch) {
      const typeName = typeMatch[1];
      const kind = typeMatch[2];
      const exported = isExported(typeName);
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

      let existing = outline.find((o) => o.name === typeName);
      if (existing) {
        existing.kind = kind;
        existing.id = id;
        existing.exported = exported;
      } else {
        outline.push({
          id,
          name: typeName,
          kind,
          line: lineNum,
          column: col,
          exported,
          children: [],
        });
      }
      continue;
    }

    const varConstMatch = line.match(/^(var|const)\s+([a-zA-Z0-9_]+)/);
    if (varConstMatch) {
      const kind = varConstMatch[1];
      const name = varConstMatch[2];
      const exported = isExported(name);
      const id = declIdCounter++;
      const col = lines[i].indexOf(name) + 1;

      const record = {
        id,
        name,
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
        name,
        kind,
        line: lineNum,
        column: col,
        exported,
        children: [],
      });
      continue;
    }

    const callMatches = line.matchAll(/(?:([a-zA-Z0-9_]+)\.)?([a-zA-Z0-9_]+)\s*\(/g);
    for (const match of callMatches) {
      const prefix = match[1];
      const callee = match[2];
      if (GO_KEYWORDS.has(callee)) continue;

      calls.push({
        callee: prefix ? `${prefix}.${callee}` : callee,
        target: callee,
        package: prefix || null,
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
    package: packageName,
    language: "go",
    ok: problems.length === 0,
    problems,
    limits: GO_LIMITS,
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
  isGo,
  GO_EXTENSIONS,
  GO_KEYWORDS,
  GO_BUILTINS,
  GO_LIMITS,
  analyze,
};
