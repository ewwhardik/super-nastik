// Symbols: a scope tree, a declaration table and a resolved reference list for one
// JavaScript, TypeScript or JSX file, built on the tokens from lex.js.
//
// This is a binding resolver, not a full parser. It recognises the forms that declare
// a name and the brackets that open a scope, and it resolves every identifier to the
// nearest binding that covers it. That is enough to answer the three questions a
// coding agent actually asks — where does this come from, what would break if I
// changed it, and what is in this file — without the guesswork of a text search.
//
// What it does not claim is stated plainly in `analyze().limits`, and the tools that
// use it repeat those limits to the model rather than presenting a guess as a fact.

import { tokensFor, KEYWORDS } from "./lex.js";

// Words that may sit in front of a class member or a declaration without being it.
const MODIFIERS = new Set([
  "static", "get", "set", "async", "readonly", "public", "private", "protected",
  "abstract", "declare", "override", "accessor",
]);

// Type-space words that are never a reference to something in the project.
const TYPE_BUILTINS = new Set([
  "string", "number", "boolean", "any", "unknown", "never", "void", "object", "symbol",
  "bigint", "null", "undefined", "this", "readonly", "keyof", "typeof", "infer",
  "extends", "is", "asserts", "in", "out", "const", "true", "false",
]);

// Values the language provides, so an unresolved reference to one is not a mistake.
const GLOBALS = new Set([
  "globalThis", "console", "process", "Buffer", "URL", "URLSearchParams", "TextEncoder",
  "TextDecoder", "AbortController", "AbortSignal", "Event", "EventTarget", "fetch",
  "Request", "Response", "Headers", "Blob", "FormData", "WebSocket", "Worker",
  "structuredClone", "queueMicrotask", "setTimeout", "clearTimeout", "setInterval",
  "clearInterval", "setImmediate", "clearImmediate", "require", "module", "exports",
  "__dirname", "__filename", "Object", "Array", "String", "Number", "Boolean", "Symbol",
  "BigInt", "Math", "JSON", "Date", "RegExp", "Error", "TypeError", "RangeError",
  "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError", "Map",
  "Set", "WeakMap", "WeakSet", "WeakRef", "Promise", "Proxy", "Reflect", "Function",
  "Intl", "ArrayBuffer", "SharedArrayBuffer", "DataView", "Atomics", "Uint8Array",
  "Int8Array", "Uint16Array", "Int16Array", "Uint32Array", "Int32Array", "BigInt64Array",
  "BigUint64Array", "Float32Array", "Float64Array", "Uint8ClampedArray", "isNaN",
  "isFinite", "parseInt", "parseFloat", "encodeURIComponent", "decodeURIComponent",
  "encodeURI", "decodeURI", "escape", "unescape", "eval", "window", "document",
  "navigator", "location", "history", "localStorage", "sessionStorage", "alert",
  "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "customElements",
  "HTMLElement", "Node", "NaN", "Infinity", "undefined", "arguments", "self", "top",
]);

// A `{` after one of these opens an object literal, not a block. Everything else —
// `)`, `;`, `else`, `do`, `try`, another brace, the start of the file — opens a block.
const OBJECT_AFTER = new Set([
  "=", "(", ",", ":", "[", "=>", "?", "&&", "||", "??", "+", "-", "*", "/", "%", "!",
  "...", "==", "===", "!=", "!==", "+=", "-=", "*=", "/=", "??=", "&&=", "||=", "|", "&",
  "return", "of", "in", "await", "yield", "typeof", "new", "case", "default", "as", "satisfies",
]);

const STATEMENT_WORDS = new Set([
  "const", "let", "var", "function", "class", "return", "if", "for", "while", "do",
  "switch", "try", "throw", "export", "import", "interface", "type", "enum", "break",
  "continue", "delete", "async",
]);

export function analyze(source, options = {}) {
  const file = String(options.file ?? "");
  const lex = tokensFor(source, file || ".js");
  // Comments and markup prose hold no bindings. A capitalised JSX tag name does — it
  // is a real use of a component — so `jsx-name` tokens stay in the stream.
  const tok = lex.tokens.filter((t) => t.kind === "name" || t.kind === "punct"
    || t.kind === "string" || t.kind === "number" || t.kind === "template"
    || t.kind === "regex" || t.kind === "jsx-name");
  const count = tok.length;
  const problems = lex.problems.slice();

  // One pass pairs every bracket with its partner, which turns every later question
  // about "where does this group end" into an array lookup instead of a rescan.
  const match = new Int32Array(count).fill(-1);
  const pending = [];
  for (let i = 0; i < count; i += 1) {
    const t = tok[i];
    if (t.kind !== "punct") continue;
    if (t.value === "(" || t.value === "[" || t.value === "{") { pending.push(i); continue; }
    if (t.value === ")" || t.value === "]" || t.value === "}") {
      const open = pending.pop();
      if (open === undefined) continue;
      match[open] = i;
      match[i] = open;
    }
  }

  const scopes = [];
  const declarations = [];
  const references = [];
  const importRecords = [];
  const exportRecords = [];

  const makeScope = (kind, from, to, parent) => {
    const scope = {
      id: scopes.length, kind, parent: parent ? parent.id : null,
      from, to, line: tok[from]?.line ?? 1, names: new Map(),
    };
    scopes.push(scope);
    return scope;
  };
  const root = makeScope("module", 0, count, null);

  const isP = (i, value) => tok[i]?.kind === "punct" && tok[i].value === value;
  const isWord = (i, value) => tok[i]?.kind === "name" && tok[i].value === value;
  const plainName = (i) => tok[i]?.kind === "name" && !KEYWORDS.has(tok[i].value) ? tok[i] : null;

  // A member is a declaration but not a binding: nothing inside a class or an object can
  // reach `size` by bare name, only through `this.size` or `obj.size`. Recording it as a
  // binding would make every method look like it shadowed the closure around it.
  const declare = (scope, token, kind, extra = {}, bind = true) => {
    if (!token) return null;
    const name = token.value;
    const record = {
      id: declarations.length, name, kind,
      line: token.line, column: token.column, start: token.start, end: token.end,
      scope: scope.id, exported: false, isDefault: false, ...extra,
    };
    declarations.push(record);
    if (bind && !scope.names.has(name)) scope.names.set(name, record.id);
    return record;
  };

  const refer = (scope, token, role, extra = null) => {
    const record = {
      name: token.value, role, line: token.line, column: token.column,
      start: token.start, end: token.end, scope: scope.id, declaration: null,
      ...(extra || {}),
    };
    references.push(record);
    return record;
  };

  // The written parameter list, kept for the outline so a signature reads as the author
  // wrote it. Whitespace is collapsed and a long list is cut, since this is a label.
  const paramText = (open) => {
    const close = match[open] > -1 ? match[open] : -1;
    if (close < 0) return "()";
    const raw = source.slice(tok[open].start, tok[close].end).replace(/\s+/g, " ").trim();
    return raw.length > 120 ? `${raw.slice(0, 117)}…)` : raw;
  };

  // `var` belongs to the enclosing function, not to the block it was written in.
  const functionScope = (scope) => {
    let current = scope;
    while (current && current.kind !== "function" && current.kind !== "module") {
      current = current.parent === null ? null : scopes[current.parent];
    }
    return current || root;
  };

  // Tokens that cannot end a statement, so a line break after one of them continues
  // the expression rather than finishing it. This is the readable half of the rule
  // JavaScript calls automatic semicolon insertion, and it is what lets a declaration
  // written without a semicolon still end where the reader thinks it ends.
  const CONTINUES = new Set([
    "=", "+", "-", "*", "/", "%", "**", "&&", "||", "??", ",", "?", ":", "=>", ".", "?.",
    "(", "[", "{", "+=", "-=", "*=", "/=", "%=", "??=", "&&=", "||=", "==", "===", "!=",
    "!==", "<", ">", "<=", ">=", "&", "|", "^", "!", "~", "...", "<<", ">>", ">>>",
    "instanceof", "in", "of", "new", "typeof", "await", "return", "yield", "extends",
    "as", "satisfies", "case", "delete", "void", "throw", "do", "else",
  ]);

  // Walk forward at the depth of `from`, jumping over bracket groups, and stop at the
  // first token in `stops` — or at the close of the group we are inside, whichever is
  // first. With `stopAtLine`, a line break that ends a statement also stops the scan,
  // which is how a declaration written without a semicolon still ends in the right place.
  const scanTo = (from, to, stops, stopAtLine = false) => {
    let i = from;
    while (i < to) {
      const t = tok[i];
      if (stopAtLine && i > from && t.nlBefore) {
        if (t.kind === "name" && STATEMENT_WORDS.has(t.value)) return i;
        const before = tok[i - 1];
        if (!CONTINUES.has(before.value) && !CONTINUES.has(t.value)) return i;
      }
      if (t.kind === "punct") {
        if (t.value === "(" || t.value === "[" || t.value === "{") { i = match[i] > -1 ? match[i] + 1 : i + 1; continue; }
        if (stops.has(t.value)) return i;
        // `Map<string, number>` holds a comma that separates nothing, so a type argument
        // list is stepped over rather than read as the end of the declaration.
        if (t.value === "<" && !stops.has("<")) {
          const past = angleSkip(i, to);
          if (past > -1) { i = past; continue; }
        }
        if (t.value === ")" || t.value === "]" || t.value === "}") return i;
      }
      i += 1;
    }
    return to;
  };

  const ASSIGN = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "&&=", "||=", "??=", "&=", "|=", "^=", "<<=", ">>=", ">>>="]);
  const CONTEXTUAL = new Set(["of", "as", "from", "satisfies", "declare", "namespace", "keyof", "infer", "asserts"]);
  const STOP_DECL = new Set([",", ";"]);

  const roleOf = (i) => {
    const next = tok[i + 1];
    if (isWord(i - 1, "new")) return "new";
    if (next?.kind === "punct") {
      if (next.value === "(") return "call";
      if (ASSIGN.has(next.value) || next.value === "++" || next.value === "--") return "write";
    }
    return "read";
  };

  // A tag name is a reference when it names a component; `<div>` names nothing in the
  // project, and an attribute name is not a value at all.
  const jsxReference = (scope, token, isTag) => {
    if (!isTag) return;
    const head = token.value.split(".")[0];
    if (!head || !/^[A-Z_$]/.test(head)) return;
    refer(scope, { ...token, value: head }, "jsx");
  };

  // `x as Foo`, `x satisfies Shape`: what follows the word is a type, so it must not be
  // counted as a use of a value that does not exist. The scan takes only what can belong
  // to a type and stops at the first token that cannot, which is where the cast ends.
  const typeCast = (i, to, scope) => {
    let j = i + 1;
    let guard = 0;
    while (j < to && (guard += 1) < 128) {
      const t = tok[j];
      if (t.kind === "name") {
        if (!KEYWORDS.has(t.value) && !TYPE_BUILTINS.has(t.value) && !CONTEXTUAL.has(t.value)
          && !isP(j - 1, ".")) refer(scope, t, "type");
        j += 1;
        continue;
      }
      if (t.kind === "string" || t.kind === "number") { j += 1; continue; }
      if (t.kind !== "punct") break;
      if (t.value === "<") {
        const past = skipAngles(j, to);
        if (past === j) break;
        typeRegion(j + 1, past - 1, scope);
        j = past;
        continue;
      }
      if (t.value === "[" || t.value === "(" || t.value === "{") {
        const close = match[j] > -1 ? match[j] : -1;
        if (close < 0) break;
        typeRegion(j + 1, close, scope);
        j = close + 1;
        continue;
      }
      if (t.value === "." || t.value === "|" || t.value === "&" || t.value === "?") { j += 1; continue; }
      break;
    }
    return j;
  };

  const walk = (from, to, scope, context = {}) => {
    let i = Math.max(0, from);
    let guard = 0;
    while (i < to) {
      if ((guard += 1) > (to - from) * 3 + 64) { problems.push({ message: "symbol walk gave up", line: tok[i]?.line ?? 1 }); break; }
      const t = tok[i];
      const prev = i > 0 ? tok[i - 1] : null;

      if (t.kind === "jsx-name") { jsxReference(scope, t, Boolean(prev && prev.kind === "punct" && prev.value === "<")); i += 1; continue; }
      if (t.kind !== "name" && t.kind !== "punct") { i += 1; continue; }

      if (t.kind === "punct") {
        const close = match[i] > -1 ? match[i] : to;
        if (t.value === "{") {
          const asObject = Boolean(prev && OBJECT_AFTER.has(prev.value) && (prev.kind === "punct" || prev.kind === "name"));
          // An object literal is a scope of its own so that a method written inside it
          // is not mistaken for a binding in the surrounding code.
          if (asObject) walk(i + 1, close, makeScope("object", i, close, scope), { object: true });
          else walk(i + 1, close, makeScope("block", i, close, scope));
          i = close + 1;
          continue;
        }
        if (t.value === "<") {
          const after = typeArgsEnd(i, to);
          if (after > -1) {
            const close2 = match[after] > -1 ? match[after] : after;
            const arrowAt = arrowAfter(close2, to);
            // `<T,>(x) => x` declares T; `map<T>(x)` only mentions it.
            if (arrowAt > -1) { i = arrowFromParens(after, close2, to, scope, arrowAt, i); continue; }
            typeRegion(i + 1, after - 1, scope);
            i = after;
            continue;
          }
        }
        if (t.value === "(") {
          const arrowAt = arrowAfter(close, to);
          if (arrowAt > -1) { i = arrowFromParens(i, close, to, scope, arrowAt); continue; }
        }
        if (t.value === "(" || t.value === "[") { walk(i + 1, close, scope, context.object ? {} : context); i = close + 1; continue; }
        i += 1;
        continue;
      }

      const value = t.value;
      // A member name comes first, before any word that could start a declaration:
      // `plan.class`, `opts.for` and `res.import` are property names, not keywords.
      if (prev && prev.kind === "punct" && (prev.value === "." || prev.value === "?." || prev.value === "#")) {
        refer(scope, t, "property");
        i += 1;
        continue;
      }
      // A key is a key only where a key can be: at the start of the object, after a
      // comma, or after a word that qualifies it such as `async` or `get`. Without that
      // test the `b` of `cond ? b : c` inside an object reads as a key, and a real use
      // of `b` is lost.
      if (context.object && (i === from || isP(i - 1, ",") || isP(i - 1, "{") || isP(i - 1, "*")
        || (prev.kind === "name" && MODIFIERS.has(prev.value)))) {
        if (isP(i + 1, ":")) { refer(scope, t, "key"); i += 2; continue; }
        if (isP(i + 1, "(") && isP((match[i + 1] > -1 ? match[i + 1] : i + 1) + 1, "{")) {
          refer(scope, t, "key");
          i = handleMethodBody(i, to, scope, t);
          continue;
        }
        // `{ total }` is one token doing two jobs: it names the property and it reads the
        // binding. A rename that rewrites it renames the property by accident, so the fact
        // travels with the reference and the rewriter expands it to `total: subtotal`.
        if (plainName(i) && (isP(i + 1, ",") || isP(i + 1, "}"))) {
          refer(scope, t, roleOf(i), { shorthand: true });
          i += 1;
          continue;
        }
      }
      if (plainName(i) && isP(i + 1, "=>")) { i = arrowFromName(i, to, scope); continue; }
      if (value === "async" && (isP(i + 1, "(") || plainName(i + 1) || isWord(i + 1, "function"))) { i += 1; continue; }
      // `abstract class`, `declare function`, `static get name()` — a word that qualifies
      // the declaration after it, rather than naming anything itself.
      if (MODIFIERS.has(value) && (plainName(i + 1) || isWord(i + 1, "class") || isWord(i + 1, "function"))) { i += 1; continue; }
      if (value === "import" && !isP(i + 1, "(") && !isP(i + 1, ".")) { i = handleImport(i, to, scope); continue; }
      if (value === "export") { i = handleExport(i, to, scope); continue; }
      if (value === "const" || value === "let" || value === "var") { i = handleVar(i, to, scope, value); continue; }
      if (value === "function") { i = handleFunction(i, to, scope); continue; }
      if (value === "class") { i = handleClass(i, to, scope); continue; }
      if ((value === "interface" || value === "enum") && plainName(i + 1)) { i = handleTypeBlock(i, to, scope, value); continue; }
      if (value === "type" && plainName(i + 1) && (isP(i + 2, "=") || isP(i + 2, "<"))) { i = handleTypeAlias(i, to, scope); continue; }
      if (value === "catch" && isP(i + 1, "(")) { i = handleCatch(i, to, scope); continue; }
      if (value === "for") { i = handleFor(i, to, scope); continue; }
      // A label is not a binding: `outer: for (…)` names a jump target, and `break outer`
      // reaches for that target rather than for a value.
      if (plainName(i) && isP(i + 1, ":") && (isWord(i + 2, "for") || isWord(i + 2, "while")
        || isWord(i + 2, "do") || isWord(i + 2, "switch"))) { i += 2; continue; }
      if (prev && prev.kind === "name" && (prev.value === "break" || prev.value === "continue")
        && !t.nlBefore && plainName(i)) { i += 1; continue; }
      if ((value === "as" || value === "satisfies") && (plainName(i + 1) || isP(i + 1, "(")
        || isP(i + 1, "{") || isP(i + 1, "[") || isWord(i + 1, "const"))) { i = typeCast(i, to, scope); continue; }
      if (KEYWORDS.has(value) || CONTEXTUAL.has(value)) { i += 1; continue; }
      refer(scope, t, roleOf(i));
      i += 1;
    }
  };

  const firstAtDepth = (from, to, value) => {
    const at = scanTo(from, to, new Set([value]));
    return at < to && isP(at, value) ? at : -1;
  };

  // The first `{` that opens a body rather than sitting inside a parameter list.
  const findBrace = (from, to) => {
    let i = from;
    while (i < to) {
      const t = tok[i];
      if (t.kind === "punct") {
        if (t.value === "{") return i;
        if (t.value === ";" || t.value === "=") return -1;
        if (t.value === "(" || t.value === "[") { i = (match[i] > -1 ? match[i] : i) + 1; continue; }
        if (t.value === ")" || t.value === "]" || t.value === "}") return -1;
      }
      i += 1;
    }
    return -1;
  };

  // Generic parameters are not bracketed in the token stream, so they are stepped over
  // by counting angles. If the run does not close, nothing is consumed.
  const skipAngles = (i, to) => {
    if (!isP(i, "<")) return i;
    let depth = 0;
    let j = i;
    while (j < to) {
      const t = tok[j];
      if (t.kind === "punct") {
        if (t.value === "<") depth += 1;
        else if (t.value === ">") { depth -= 1; if (depth <= 0) return j + 1; }
        else if (t.value === ">>") { depth -= 2; if (depth <= 0) return j + 1; }
        else if (t.value === ">>>") { depth -= 3; if (depth <= 0) return j + 1; }
        else if (t.value === "(" || t.value === "[" || t.value === "{") { j = match[j] > -1 ? match[j] : j; }
        else if (t.value === ";") return i;
      }
      j += 1;
    }
    return i;
  };

  // Type positions hold names too, and a rename has to see them, so they are recorded
  // with a role of their own rather than dropped or mixed in with value uses.
  const typeRegion = (from, to, scope) => {
    for (let i = from; i < to; i += 1) {
      const t = tok[i];
      if (t.kind !== "name" || KEYWORDS.has(t.value) || TYPE_BUILTINS.has(t.value) || CONTEXTUAL.has(t.value)) continue;
      if (isP(i - 1, ".") || isP(i + 1, ":")) continue;
      refer(scope, t, "type");
    }
  };

  // A type parameter is a binding, not decoration: the `T` of `function map<T>(x: T)` is
  // declared by the angle group and used by the annotation. Stepping over the group
  // would leave every `T` in a typed file unresolved, which is worse than useless — it
  // would look like a missing import.
  const bindTypeParams = (open, to, scope) => {
    const end = skipAngles(open, to);
    if (end === open) return open;
    let depth = 0;
    let expectName = true;
    for (let i = open; i < end; i += 1) {
      const t = tok[i];
      if (t.kind === "punct") {
        if (t.value === "<") depth += 1;
        else if (t.value === ">") depth -= 1;
        else if (t.value === ">>") depth -= 2;
        else if (t.value === ">>>") depth -= 3;
        else if (t.value === "(" || t.value === "[" || t.value === "{") {
          const close = match[i] > -1 ? match[i] : i;
          typeRegion(i + 1, close, scope);
          i = close;
        } else if (t.value === "," && depth === 1) expectName = true;
        continue;
      }
      if (t.kind !== "name") continue;
      if (depth === 1 && expectName) {
        // `<const T,>` and `<in out T>` qualify the parameter without naming it.
        if (TYPE_BUILTINS.has(t.value) || MODIFIERS.has(t.value)) continue;
        declare(scope, t, "typeparam");
        expectName = false;
        continue;
      }
      if (KEYWORDS.has(t.value) || TYPE_BUILTINS.has(t.value) || CONTEXTUAL.has(t.value)) continue;
      if (isP(i - 1, ".") || isP(i + 1, ":")) continue;
      refer(scope, t, "type");
    }
    return end;
  };

  // Everything that may appear between angle brackets in a type. A `;`, `&&`, `!` or an
  // unmatched closer means the `<` was a comparison after all.
  const TYPE_ARG_PUNCT = new Set([".", ",", "|", "&", "?", ":", "=>", "...", "-", "#"]);

  // A type argument list looks exactly like a pair of comparisons to a text search, so
  // the shape is checked before it is stepped over: the run must close, and only what
  // can belong to a type may appear inside it. Anything else stays arithmetic.
  const angleSkip = (i, to) => {
    if (!isP(i, "<")) return -1;
    let depth = 0;
    for (let j = i; j < to; j += 1) {
      const t = tok[j];
      if (t.kind === "name" || t.kind === "string" || t.kind === "number") continue;
      if (t.kind !== "punct") return -1;
      const value = t.value;
      if (value === "<") { depth += 1; continue; }
      if (value === ">" || value === ">>" || value === ">>>") {
        depth -= value.length;
        if (depth <= 0) return j + 1;
        continue;
      }
      if (value === "(" || value === "[" || value === "{") {
        const close = match[j];
        if (close < 0 || close >= to) return -1;
        j = close;
        continue;
      }
      if (!TYPE_ARG_PUNCT.has(value)) return -1;
    }
    return -1;
  };

  // Type arguments are a type region, not an expression: the `string` of `new Map<string,
  // T>()` is not a value and must not be reported as a missing one.
  const typeArgsEnd = (open, to) => {
    const end = angleSkip(open, to);
    return end > -1 && isP(end, "(") ? end : -1;
  };

  // One binding target: a name, or an object or array pattern. Every name the pattern
  // binds is declared; a default value inside it is an expression, so `{a = fallback}`
  // binds `a` and *uses* `fallback`, and a renaming key `{a: b}` binds only `b`.
  const bindPattern = (from, to, scope, kind, extra = {}) => {
    const t = tok[from];
    if (!t) return from;
    if (t.kind === "name" && !KEYWORDS.has(t.value)) { declare(scope, t, kind, extra); return from + 1; }
    if (t.kind !== "punct" || (t.value !== "{" && t.value !== "[")) return from + 1;
    // An array pattern binds by position, so its names are free to be renamed. An object
    // pattern binds by the property's own name, and `{ total }` therefore carries the same
    // double duty as the shorthand in an object literal.
    const object = t.value === "{";
    const close = match[from] > -1 ? match[from] : to;
    let i = from + 1;
    let guard = 0;
    while (i < close && (guard += 1) < (close - from) * 2 + 16) {
      const inner = tok[i];
      if (inner.kind === "punct") {
        if (inner.value === "=") {
          const stop = scanTo(i + 1, close, new Set([","]));
          walk(i + 1, stop, scope);
          i = stop;
          continue;
        }
        if (inner.value === "{" || inner.value === "[") { i = bindPattern(i, close, scope, kind, extra); continue; }
        i += 1;
        continue;
      }
      if (inner.kind === "name" && !KEYWORDS.has(inner.value)) {
        // `{ [computed]: target }` has already been stepped over as a bracket group, so
        // a name followed by `:` here is a source key and the binding is what follows.
        if (isP(i + 1, ":")) { i = bindPattern(i + 2, close, scope, kind, extra); continue; }
        declare(scope, inner, kind, object ? { ...extra, shorthand: true } : extra);
        i += 1;
        continue;
      }
      i += 1;
    }
    return close + 1;
  };

  // Parameters of a function, method or arrow: each is a pattern, optionally followed by
  // a type annotation and a default. The annotation is recorded as types, the default is
  // walked as an expression in the function's own scope.
  const bindParams = (open, scope) => {
    const close = match[open] > -1 ? match[open] : open + 1;
    let i = open + 1;
    let guard = 0;
    while (i < close && (guard += 1) < (close - open) * 2 + 16) {
      const t = tok[i];
      if (t.kind === "punct" && (t.value === "," || t.value === "...")) { i += 1; continue; }
      if (t.kind === "punct" && t.value === "@") { i = scanTo(i + 1, close, new Set([","])); continue; }
      // A parameter property (`constructor(private readonly db: Db)`) declares a field
      // as well as a parameter, and the modifier itself is not the name.
      if (t.kind === "name" && MODIFIERS.has(t.value)
        && (plainName(i + 1) || isP(i + 1, "{") || isP(i + 1, "["))) { i += 1; continue; }
      const patternEnd = bindPattern(i, close, scope, "param");
      const comma = scanTo(patternEnd, close, new Set([","]));
      const eq = firstAtDepth(patternEnd, comma, "=");
      typeRegion(patternEnd, eq > -1 ? eq : comma, scope);
      if (eq > -1) walk(eq + 1, comma, scope);
      i = Math.max(comma + 1, patternEnd);
    }
    return close;
  };

  // The end of a function body, and the token after the whole function. A body may be
  // absent — a TypeScript overload signature or a `declare` has only a signature.
  const bodyOf = (paramsClose, to) => {
    let open = findBrace(paramsClose + 1, to);
    // `function f(): { a: number } { … }` — the first brace was the return type.
    let guard = 0;
    while (open > -1 && match[open] > -1 && isP(match[open] + 1, "{") && (guard += 1) < 8) {
      open = findBrace(match[open] + 1, to);
    }
    if (open < 0) return { open: -1, close: scanTo(paramsClose + 1, to, new Set([";"])) };
    return { open, close: match[open] > -1 ? match[open] : to };
  };

  // The arrow of `(x): void => x` does not follow the parameters directly, so it is
  // looked for past a return type. A comma outside angle brackets, an `=` or a closing
  // bracket means this was never a parameter list, and the search gives up.
  const arrowAfter = (close, to) => {
    if (isP(close + 1, "=>")) return close + 1;
    if (!isP(close + 1, ":")) return -1;
    let angle = 0;
    for (let i = close + 2; i < to; i += 1) {
      const t = tok[i];
      if (t.kind !== "punct") continue;
      if (t.value === "<") { angle += 1; continue; }
      if (t.value === ">") { angle = Math.max(0, angle - 1); continue; }
      if (t.value === "(" || t.value === "[" || t.value === "{") { i = match[i] > -1 ? match[i] : i; continue; }
      if (t.value === "=>") return i;
      if (t.value === ";" || t.value === "=" || t.value === ")" || t.value === "]"
        || t.value === "}" || (t.value === "," && angle === 0)) return -1;
    }
    return -1;
  };

  const arrowBody = (arrowAt, to, fn) => {
    if (isP(arrowAt + 1, "{")) {
      const close = match[arrowAt + 1] > -1 ? match[arrowAt + 1] : to;
      walk(arrowAt + 2, close, fn);
      return close + 1;
    }
    const end = scanTo(arrowAt + 1, to, new Set([",", ";"]));
    walk(arrowAt + 1, end, fn);
    return end;
  };

  function arrowFromParens(open, close, to, scope, arrowAt = close + 1, angles = -1) {
    const fn = makeScope("function", angles > -1 ? angles : open, to, scope);
    if (angles > -1) bindTypeParams(angles, open, fn);
    bindParams(open, fn);
    if (arrowAt > close + 1) typeRegion(close + 1, arrowAt, fn);
    const end = arrowBody(arrowAt, to, fn);
    fn.to = end;
    return end;
  }

  function arrowFromName(i, to, scope) {
    const fn = makeScope("function", i, to, scope);
    declare(fn, tok[i], "param");
    const end = arrowBody(i + 1, to, fn);
    fn.to = end;
    return end;
  }

  function handleVar(i, to, scope, word) {
    const target = word === "var" ? functionScope(scope) : scope;
    let j = i + 1;
    let guard = 0;
    while (j < to && (guard += 1) < 256) {
      const before = declarations.length;
      const patternEnd = bindPattern(j, to, target, word);
      const record = declarations.length > before ? declarations[before] : null;
      let stop = scanTo(patternEnd, to, STOP_DECL, true);
      const eq = firstAtDepth(patternEnd, stop, "=");
      // `const pick = <T,>(x: T) => x` — the comma inside the type parameters is not the
      // comma that separates one declarator from the next, so the scan resumes past them.
      if (eq > -1 && isP(eq + 1, "<")) {
        const past = skipAngles(eq + 1, to);
        if (past > stop) stop = scanTo(past, to, STOP_DECL, true);
      }
      // `for (const item of items)` — what follows `of` or `in` is the collection being
      // walked, not a type annotation, and a loop head is one of the commonest places a
      // name is used at all. Reading it as a type would lose the reference.
      if (isWord(patternEnd, "of") || isWord(patternEnd, "in")) {
        walk(patternEnd + 1, stop, scope);
        return Math.max(stop, patternEnd);
      }
      typeRegion(patternEnd, eq > -1 ? eq : stop, scope);
      if (eq > -1) {
        // `const run = async (a) => { … }` is a function by every measure that matters,
        // so the outline treats it as one instead of listing a bare name.
        const shape = record && plainName(j) ? initialiserShape(eq + 1, stop) : null;
        if (shape) Object.assign(record, shape);
        walk(eq + 1, stop, scope);
      }
      if (isP(stop, ",")) { j = stop + 1; continue; }
      return Math.max(isP(stop, ";") ? stop + 1 : stop, patternEnd);
    }
    return j;
  }

  function handleFunction(i, to, scope, extra = {}) {
    let j = i + 1;
    if (isP(j, "*")) j += 1;
    const nameToken = plainName(j);
    if (nameToken) j += 1;
    const angles = j;
    j = skipAngles(j, to);
    if (!isP(j, "(")) return Math.max(j, i + 1);
    const paramsClose = match[j] > -1 ? match[j] : j;
    const body = bodyOf(paramsClose, to);
    const end = body.open > -1 ? body.close + 1 : Math.min(body.close + 1, to);
    const fn = makeScope("function", j, end, scope);
    // A named function expression binds its own name only inside itself; a declaration
    // binds it in the enclosing scope, where a recursive call resolves to it anyway.
    const expression = extra.declaration
      ? false
      : Boolean(i > 0 && OBJECT_AFTER.has(tok[i - 1].value));
    if (nameToken) {
      declare(expression ? fn : scope, nameToken, "function", {
        ...extra, params: paramText(j), bodyFrom: body.open, bodyTo: body.close,
      });
    }
    if (angles !== j) bindTypeParams(angles, j, fn);
    bindParams(j, fn);
    typeRegion(paramsClose + 1, body.open > -1 ? body.open : body.close, fn);
    if (body.open > -1) walk(body.open + 1, body.close, fn);
    return end;
  }

  function handleClass(i, to, scope, extra = {}) {
    let j = i + 1;
    const nameToken = plainName(j);
    if (nameToken) j += 1;
    const angles = j;
    j = skipAngles(j, to);
    const bodyOpen = findBrace(j, to);
    if (bodyOpen < 0) return Math.max(j, i + 1);
    const close = match[bodyOpen] > -1 ? match[bodyOpen] : to;
    const classScope = makeScope("class", bodyOpen, close, scope);
    if (angles !== j) bindTypeParams(angles, j, classScope);
    // The heritage clause is read in the class's own scope so that `extends Base<T>` can
    // see the class's type parameters; the base name itself still resolves outwards.
    heritage(j, bodyOpen, classScope);
    const expression = extra.declaration
      ? false
      : Boolean(i > 0 && OBJECT_AFTER.has(tok[i - 1].value));
    const record = nameToken
      ? declare(expression ? classScope : scope, nameToken, "class", { ...extra, bodyFrom: bodyOpen, bodyTo: close })
      : null;
    classBody(bodyOpen + 1, close, classScope, record);
    return close + 1;
  }

  // `extends X` names a value; `implements I` names a type. Getting this wrong would
  // either lose the base class from the call graph or invent a value that is only a type.
  function heritage(from, to, scope) {
    let mode = "none";
    for (let i = from; i < to; i += 1) {
      const t = tok[i];
      if (t.kind === "name" && t.value === "extends") { mode = "extends"; continue; }
      if (t.kind === "name" && t.value === "implements") { mode = "implements"; continue; }
      if (t.kind === "punct" && (t.value === "(" || t.value === "[")) {
        const close = match[i] > -1 ? match[i] : to;
        walk(i + 1, close, scope);
        i = close;
        continue;
      }
      if (t.kind !== "name" || KEYWORDS.has(t.value) || TYPE_BUILTINS.has(t.value)) continue;
      if (isP(i - 1, ".")) { refer(scope, t, "property"); continue; }
      refer(scope, t, mode === "implements" ? "type" : "extends");
    }
  }

  const wordAt = (from, to, word) => {
    for (let i = from; i < to; i += 1) if (isWord(i, word)) return i;
    return -1;
  };

  // A decorator is an expression, so its arguments are real uses of real names.
  function decoratorEnd(i, to, scope) {
    let j = i + 1;
    while (j < to && (plainName(j) || isP(j, "."))) j += 1;
    for (let k = i + 1; k < j; k += 1) {
      if (!plainName(k) || isP(k - 1, ".")) continue;
      refer(scope, tok[k], k === i + 1 ? "call" : "property");
    }
    if (isP(j, "(")) {
      const close = match[j] > -1 ? match[j] : j;
      walk(j + 1, close, scope);
      return close + 1;
    }
    return Math.max(j, i + 1);
  }

  // The members of a class: modifiers, then a key, then either a parameter list (a
  // method) or an optional type and initialiser (a field). Index signatures and
  // computed keys are expressions and are walked as such.
  function classBody(from, to, scope, owner) {
    let i = from;
    let guard = 0;
    let flags = [];
    while (i < to && (guard += 1) < (to - from) * 3 + 64) {
      const t = tok[i];
      if (t.kind === "punct") {
        if (t.value === "@") { i = decoratorEnd(i, to, scope); continue; }
        if (t.value === "[") {
          const close = match[i] > -1 ? match[i] : to;
          walk(i + 1, close, scope);
          i = memberAfterKey(close + 1, to, scope, null, owner, flags);
          flags = [];
          continue;
        }
        if (t.value === "{" || t.value === "(") {
          const close = match[i] > -1 ? match[i] : to;
          walk(i + 1, close, scope);
          i = close + 1;
          continue;
        }
        if (t.value === ";") flags = [];
        i += 1;
        continue;
      }
      if (t.kind === "string" || t.kind === "number") {
        i = memberAfterKey(i + 1, to, scope, null, owner, flags);
        flags = [];
        continue;
      }
      if (t.kind !== "name") { i += 1; continue; }
      // A modifier only counts as one when something that can be a key follows it.
      if (MODIFIERS.has(t.value) && (plainName(i + 1) || isP(i + 1, "[") || isP(i + 1, "*")
        || tok[i + 1]?.kind === "string" || (tok[i + 1]?.kind === "name" && KEYWORDS.has(tok[i + 1].value)))) {
        flags.push(t.value);
        i += 1;
        continue;
      }
      i = memberAfterKey(i + 1, to, scope, t, owner, flags);
      flags = [];
    }
  }

  function memberAfterKey(j, to, scope, nameToken, owner, flags = []) {
    const shared = {
      owner: owner ? owner.id : null,
      static: flags.includes("static"),
      accessor: flags.includes("get") ? "get" : flags.includes("set") ? "set" : null,
    };
    let k = skipAngles(j, to);
    if (isP(k, "?") || isP(k, "!")) k += 1;
    if (isP(k, "(")) {
      const paramsClose = match[k] > -1 ? match[k] : k;
      const body = bodyOf(paramsClose, to);
      const end = body.open > -1 ? body.close + 1 : Math.min(body.close + 1, to);
      if (nameToken) {
        declare(scope, nameToken, nameToken.value === "constructor" ? "constructor" : "method", {
          ...shared, params: paramText(k), bodyFrom: body.open, bodyTo: body.close,
        }, false);
      }
      const fn = makeScope("function", k, end, scope);
      if (k !== j) bindTypeParams(j, k, fn);
      bindParams(k, fn);
      paramProperties(k, scope, owner);
      typeRegion(paramsClose + 1, body.open > -1 ? body.open : body.close, fn);
      if (body.open > -1) walk(body.open + 1, body.close, fn);
      return Math.max(end, j);
    }
    if (nameToken) declare(scope, nameToken, "field", shared, false);
    // A member with nothing after its name ends at the line break, not at the next
    // member's name, so `#a\n#b` is two fields rather than one field and a stray use.
    if (k < to && tok[k].nlBefore) return k;
    const record = nameToken ? declarations[declarations.length - 1] : null;
    const stop = scanTo(k, to, new Set([";"]), true);
    const eq = firstAtDepth(k, stop, "=");
    typeRegion(k, eq > -1 ? eq : stop, scope);
    if (eq > -1) {
      const shape = initialiserShape(eq + 1, stop);
      if (shape && record) Object.assign(record, shape);
      walk(eq + 1, stop, scope);
    }
    return Math.max(isP(stop, ";") ? stop + 1 : stop, j);
  }

  // `constructor(private readonly db: Db)` declares a field as well as a parameter.
  function paramProperties(open, scope, owner) {
    const close = match[open] > -1 ? match[open] : open;
    for (let i = open + 1; i < close; i += 1) {
      const t = tok[i];
      if (t.kind !== "name" || !MODIFIERS.has(t.value)) continue;
      const next = tok[i + 1];
      if (!next || next.kind !== "name" || KEYWORDS.has(next.value) || MODIFIERS.has(next.value)) continue;
      declare(scope, next, "field", { owner: owner ? owner.id : null }, false);
    }
  }

  // The members of an interface or an object type: a name, then a type. They are
  // declarations, not references — recording `mode?: Mode` as a use of `mode` would
  // invent a reference to whatever `mode` happens to mean in the code around it.
  function typeMembers(from, to, scope, owner) {
    const memberEnd = (at) => scanTo(at, to, new Set([";", ","]), true);
    let i = from;
    let guard = 0;
    while (i < to && (guard += 1) < (to - from) * 2 + 32) {
      const t = tok[i];
      if (t.kind === "string" || t.kind === "number") {
        const stop = memberEnd(i + 1);
        typeRegion(i + 1, stop, scope);
        i = Math.max(stop + 1, i + 1);
        continue;
      }
      if (t.kind === "punct") {
        // An index signature, a call signature or a construct signature names nothing.
        if (t.value === "[" || t.value === "(" || t.value === "<") {
          const stop = memberEnd(i);
          typeRegion(i, stop, scope);
          i = Math.max(stop + 1, i + 1);
          continue;
        }
        i += 1;
        continue;
      }
      if (t.kind !== "name") { i += 1; continue; }
      if (MODIFIERS.has(t.value) && (plainName(i + 1) || isP(i + 1, "["))) { i += 1; continue; }
      if (t.value === "new" && (isP(i + 1, "(") || isP(i + 1, "<"))) { i += 1; continue; }
      let k = i + 1;
      if (isP(k, "?") || isP(k, "!")) k += 1;
      if (isP(k, "<")) k = skipAngles(k, to);
      if (isP(k, "(")) {
        const close = match[k] > -1 ? match[k] : to;
        declare(scope, t, "method", { owner: owner ? owner.id : null, params: paramText(k) }, false);
        typeRegion(k + 1, close, scope);
        const stop = memberEnd(close + 1);
        typeRegion(close + 1, stop, scope);
        i = Math.max(stop + 1, close + 1);
        continue;
      }
      declare(scope, t, "field", { owner: owner ? owner.id : null }, false);
      const stop = memberEnd(k);
      typeRegion(k, stop, scope);
      i = Math.max(stop + 1, k);
    }
  }

  function handleTypeBlock(i, to, scope, word) {
    const nameToken = plainName(i + 1);
    const j = skipAngles(i + 2, to);
    const bodyOpen = findBrace(j, to);
    if (bodyOpen < 0) return i + 2;
    const close = match[bodyOpen] > -1 ? match[bodyOpen] : to;
    const record = declare(scope, nameToken, word, { bodyFrom: bodyOpen, bodyTo: close });
    if (word === "enum") {
      const members = makeScope("object", bodyOpen, close, scope);
      let m = bodyOpen + 1;
      let guard = 0;
      while (m < close && (guard += 1) < (close - bodyOpen) * 2 + 16) {
        if (!plainName(m) && tok[m]?.kind !== "string") { m += 1; continue; }
        if (plainName(m)) declare(members, tok[m], "enum-member", { owner: record ? record.id : null });
        const stop = scanTo(m + 1, close, new Set([","]));
        const eq = firstAtDepth(m + 1, stop, "=");
        // One member may be defined in terms of another, so the initialiser is read
        // inside the enum rather than outside it.
        if (eq > -1) walk(eq + 1, stop, members);
        m = stop + 1;
      }
      return close + 1;
    }
    // The body of an interface can name the interface's own type parameters, so both
    // live in a scope of their own between the interface and the file.
    const inner = makeScope("type", i, close, scope);
    if (j !== i + 2) bindTypeParams(i + 2, j, inner);
    if (bodyOpen > j) typeRegion(j, bodyOpen, inner);
    typeMembers(bodyOpen + 1, close, inner, record);
    return close + 1;
  }

  function handleTypeAlias(i, to, scope) {
    const nameToken = plainName(i + 1);
    const j = skipAngles(i + 2, to);
    const stop = scanTo(j, to, new Set([";"]), true);
    const eq = firstAtDepth(j, stop, "=");
    const record = declare(scope, nameToken, "type", {});
    const inner = makeScope("type", i, stop, scope);
    if (j !== i + 2) bindTypeParams(i + 2, j, inner);
    // `type Props = { … }` lists members exactly as an interface does, and the outline
    // has no reason to treat the two differently.
    if (eq > -1 && isP(eq + 1, "{") && match[eq + 1] > -1) {
      const close = match[eq + 1];
      if (record) { record.bodyFrom = eq + 1; record.bodyTo = close; }
      typeMembers(eq + 2, close, inner, record);
      typeRegion(close + 1, stop, inner);
    } else {
      typeRegion(j, stop, inner);
    }
    return Math.max(isP(stop, ";") ? stop + 1 : stop, i + 2);
  }

  function handleCatch(i, to, scope) {
    const open = i + 1;
    const close = match[open] > -1 ? match[open] : open;
    const bodyOpen = findBrace(close + 1, to);
    const end = bodyOpen > -1 ? (match[bodyOpen] > -1 ? match[bodyOpen] : to) : close;
    const catchScope = makeScope("catch", open, end + 1, scope);
    bindPattern(open + 1, close, catchScope, "catch");
    if (bodyOpen > -1) walk(bodyOpen + 1, end, catchScope);
    return Math.max(end + 1, i + 1);
  }

  // The head of a `for` belongs to the loop, not to the enclosing block, so the `i` of
  // `for (let i = 0; …)` does not leak out and does not collide with the next loop's.
  function handleFor(i, to, scope) {
    const open = isWord(i + 1, "await") ? i + 2 : i + 1;
    if (!isP(open, "(")) return i + 1;
    const close = match[open] > -1 ? match[open] : open;
    const blockAt = isP(close + 1, "{") ? close + 1 : -1;
    const end = blockAt > -1
      ? (match[blockAt] > -1 ? match[blockAt] : to)
      : scanTo(close + 1, to, new Set([";"]), true);
    const loop = makeScope("block", open, end + 1, scope);
    walk(open + 1, close, loop);
    if (blockAt > -1) walk(blockAt + 1, end, loop);
    else walk(close + 1, end, loop);
    return Math.max(isP(end, ";") || isP(end, "}") ? end + 1 : end, open + 1);
  }

  // A shorthand method in an object literal: `{ run(a) { … } }`.
  function handleMethodBody(i, to, scope, nameToken) {
    const open = i + 1;
    const close = match[open] > -1 ? match[open] : open;
    const bodyOpen = close + 1;
    const end = match[bodyOpen] > -1 ? match[bodyOpen] : to;
    declare(scope, nameToken, "method", { params: paramText(open), bodyFrom: bodyOpen, bodyTo: end }, false);
    const fn = makeScope("function", open, end + 1, scope);
    bindParams(open, fn);
    walk(bodyOpen + 1, end, fn);
    return Math.max(end + 1, i + 1);
  }

  function handleImport(i, to, scope) {
    const stop = scanTo(i + 1, to, new Set([";"]), true);
    let j = i + 1;
    const typeOnly = isWord(j, "type") && !isWord(j + 1, "from") && !isP(j + 1, "=");
    if (typeOnly) j += 1;
    const fromAt = wordAt(j, stop, "from");
    const specToken = fromAt > -1 ? tok[fromAt + 1] : tok[j];
    const spec = specToken && specToken.kind === "string" ? quoted(specToken.value) : "";
    const clauseEnd = fromAt > -1 ? fromAt : stop;
    const names = [];

    // A specifier can be type-only on its own — `import { type Opts, run }` — as well as
    // through the clause, and a namespace import is a different thing again. Both are
    // recorded per name, because a tool that rewrites imports has to know which is which.
    const bind = (token, imported, extra = null) => {
      if (!token) return;
      const typed = typeOnly || Boolean(extra && extra.typeOnly);
      declare(scope, token, "import", { imported, from: spec, typeOnly: typed });
      // Both halves of `{ total as sum }` are kept. A rewriter following a renamed export
      // has to touch the imported name and leave the local one alone, and the offsets are
      // the only way to do that without lexing the file a second time.
      const at = (extra && extra.at) || token;
      names.push({
        local: token.value,
        imported,
        typeOnly: typed,
        namespace: Boolean(extra && extra.namespace),
        start: token.start,
        end: token.end,
        importedStart: at.start,
        importedEnd: at.end,
      });
    };

    let k = j;
    let guard = 0;
    while (k < clauseEnd && (guard += 1) < (clauseEnd - j) * 2 + 16) {
      const t = tok[k];
      if (t.kind === "punct" && t.value === "{") {
        const close = match[k] > -1 ? match[k] : clauseEnd;
        let m = k + 1;
        while (m < close) {
          // `{ type as t }` imports a binding that happens to be called `type`, so the
          // word only marks the specifier when a name of its own follows it.
          let typed = false;
          if (isWord(m, "type") && !isWord(m + 1, "as")
            && (plainName(m + 1) || tok[m + 1]?.kind === "string")) { typed = true; m += 1; }
          const name = plainName(m) || (tok[m]?.kind === "string" ? tok[m] : null);
          if (!name) { m += 1; continue; }
          if (isWord(m + 1, "as")) { bind(plainName(m + 2), quoted(name.value), { typeOnly: typed, at: name }); m += 3; continue; }
          bind(name, name.value, { typeOnly: typed });
          m += 1;
        }
        k = close + 1;
        continue;
      }
      if (t.kind === "punct" && t.value === "*") {
        if (isWord(k + 1, "as")) { bind(plainName(k + 2), "*", { namespace: true }); k += 3; continue; }
        k += 1;
        continue;
      }
      if (t.kind === "name" && !KEYWORDS.has(t.value) && !CONTEXTUAL.has(t.value)) { bind(t, "default"); k += 1; continue; }
      k += 1;
    }

    importRecords.push({
      spec, line: tok[i].line, typeOnly, names,
      sideEffect: names.length === 0, reExport: false,
      ...specBounds(specToken),
    });
    return Math.max(isP(stop, ";") ? stop + 1 : stop, i + 1);
  }

  function handleExport(i, to, scope) {
    let j = i + 1;
    if (isWord(j, "type") && (isP(j + 1, "{") || isP(j + 1, "*"))) j += 1;
    const isDefault = isWord(j, "default");
    if (isDefault) j += 1;

    // `export { a, b as c }`, `export { a } from "./x.js"`, `export * from "./x.js"`. A
    // brace after `default` opens an object literal rather than an export clause, so the
    // names inside it are uses of bindings and not named exports of this module: reading
    // them as exports would have `import { a }` look valid against a file that has no `a`.
    if (!isDefault && (isP(j, "{") || isP(j, "*"))) {
      const stop = scanTo(j, to, new Set([";"]), true);
      const fromAt = wordAt(j, stop, "from");
      const specToken = fromAt > -1 ? tok[fromAt + 1] : null;
      const spec = specToken && specToken.kind === "string" ? quoted(specToken.value) : null;
      if (isP(j, "*")) {
        const alias = isWord(j + 1, "as") ? plainName(j + 2) : null;
        exportRecords.push({ name: alias ? alias.value : "*", local: null, from: spec, line: tok[i].line, kind: "re-export" });
      } else {
        const close = match[j] > -1 ? match[j] : stop;
        let m = j + 1;
        let guard = 0;
        while (m < close && (guard += 1) < (close - j) * 2 + 16) {
          if (isWord(m, "type") && (plainName(m + 1) || tok[m + 1]?.kind === "string")) { m += 1; continue; }
          const name = plainName(m);
          if (!name) { m += 1; continue; }
          const alias = isWord(m + 1, "as") ? (plainName(m + 2) || tok[m + 2]) : null;
          exportRecords.push({
            name: alias ? quoted(alias.value) : name.value, local: name.value,
            from: spec, line: name.line, kind: spec ? "re-export" : "named",
            // Where the local half sits, so `export { total }` can be rewritten without
            // disturbing the alias in `export { total as sum }`.
            localStart: name.start, localEnd: name.end,
          });
          if (!spec) refer(scope, name, "export");
          m += alias ? 3 : 1;
        }
      }
      if (spec) {
        importRecords.push({
          spec, line: tok[i].line, typeOnly: false, names: [], sideEffect: false, reExport: true,
          ...specBounds(specToken),
        });
      }
      return Math.max(isP(stop, ";") ? stop + 1 : stop, j + 1);
    }

    const before = declarations.length;
    let next = j + 1;
    if (isWord(j, "declare") || isWord(j, "abstract")) j += 1;
    if (isWord(j, "async") && isWord(j + 1, "function")) next = handleFunction(j + 1, to, scope, { declaration: true });
    else if (isWord(j, "function")) next = handleFunction(j, to, scope, { declaration: true });
    else if (isWord(j, "class")) next = handleClass(j, to, scope, { declaration: true });
    else if (isWord(j, "const") || isWord(j, "let") || isWord(j, "var")) next = handleVar(j, to, scope, tok[j].value);
    else if ((isWord(j, "interface") || isWord(j, "enum")) && plainName(j + 1)) next = handleTypeBlock(j, to, scope, tok[j].value);
    else if (isWord(j, "type") && plainName(j + 1)) next = handleTypeAlias(j, to, scope);
    else {
      // `export default <expression>` — a bare name re-exports a binding, anything else
      // is an expression whose parts are ordinary uses.
      const stop = scanTo(j, to, new Set([";"]), true);
      const single = plainName(j) && stop <= j + 1 ? tok[j] : null;
      if (single) refer(scope, single, "export");
      else walk(j, stop, scope);
      exportRecords.push({
        name: isDefault ? "default" : "?", local: single ? single.value : null,
        from: null, line: tok[i].line, kind: "expression",
      });
      return Math.max(isP(stop, ";") ? stop + 1 : stop, j + 1);
    }

    let marked = 0;
    for (const record of declarations.slice(before)) {
      if (record.scope !== scope.id) continue;
      record.exported = true;
      if (isDefault) record.isDefault = true;
      exportRecords.push({
        name: isDefault ? "default" : record.name, local: record.name,
        from: null, line: record.line, kind: record.kind,
      });
      marked += 1;
    }
    if (marked === 0) {
      exportRecords.push({ name: isDefault ? "default" : "?", local: null, from: null, line: tok[i].line, kind: "expression" });
    }
    return Math.max(next, j + 1);
  }

  // The shape of a `const` whose value is a function, so the outline can nest what is
  // written inside it and print the signature the author wrote. Most of this codebase —
  // and most modern JavaScript — declares functions this way.
  const initialiserShape = (from, to) => {
    let k = isWord(from, "async") ? from + 1 : from;
    if (isWord(k, "function")) {
      let m = k + 1;
      if (isP(m, "*")) m += 1;
      if (plainName(m)) m += 1;
      m = skipAngles(m, to);
      if (!isP(m, "(")) return null;
      const close = match[m] > -1 ? match[m] : m;
      const body = bodyOf(close, to);
      return { shape: "function", params: paramText(m), bodyFrom: body.open, bodyTo: body.close };
    }
    if (isWord(k, "class")) {
      const open = findBrace(k + 1, to);
      if (open < 0) return null;
      return { shape: "class", params: "", bodyFrom: open, bodyTo: match[open] > -1 ? match[open] : to };
    }
    let arrow = -1;
    let params = "()";
    if (isP(k, "<")) k = skipAngles(k, to);
    if (isP(k, "(")) {
      const close = match[k] > -1 ? match[k] : k;
      const at = isP(close + 1, ":") ? scanTo(close + 1, to, new Set(["=>"])) : close + 1;
      if (isP(at, "=>")) { arrow = at; params = paramText(k); }
    } else if (plainName(k) && isP(k + 1, "=>")) { arrow = k + 1; params = `(${tok[k].value})`; }
    if (arrow < 0) {
      // An object of functions is how most of this codebase groups behaviour, so the
      // outline nests its methods under the name the object was given.
      if (isP(k, "{") && match[k] > -1) return { shape: "object", params: null, bodyFrom: k, bodyTo: match[k] };
      return null;
    }
    const block = isP(arrow + 1, "{");
    return {
      shape: "arrow", params,
      bodyFrom: block ? arrow + 1 : arrow,
      bodyTo: block ? (match[arrow + 1] > -1 ? match[arrow + 1] : to) : to,
    };
  };

  walk(0, count, root);

  // Every reference is answered by the nearest binding that covers it, which is what
  // makes shadowing visible: the `id` inside a callback is a different symbol from the
  // `id` outside it, and a rename that ignores the difference breaks the file.
  for (const ref of references) {
    if (ref.role === "property" || ref.role === "key") continue;
    let scope = scopes[ref.scope];
    while (scope) {
      const id = scope.names.get(ref.name);
      if (id !== undefined) { ref.declaration = id; break; }
      scope = scope.parent === null ? null : scopes[scope.parent];
    }
    if (ref.declaration === null) ref.global = GLOBALS.has(ref.name);
  }

  for (const record of declarations) {
    record.references = references.filter((ref) => ref.declaration === record.id).length;
  }

  // The outline is the file as a person would list it: what is declared at the top
  // level, and what is declared inside each of those things.
  const OUTLINE_ALWAYS = new Set(["function", "class", "method", "constructor", "interface", "enum", "type"]);
  const outlineItems = declarations
    .filter((record) => {
      if (OUTLINE_ALWAYS.has(record.kind)) return true;
      if (record.kind === "field") return true;
      if (record.kind === "const" || record.kind === "let" || record.kind === "var") {
        return record.exported || scopes[record.scope]?.kind === "module" || record.shape !== undefined;
      }
      return false;
    })
    .map((record) => {
      const from = record.bodyFrom ?? -1;
      const upto = record.bodyTo ?? -1;
      return {
        id: record.id, name: record.name, kind: record.kind, shape: record.shape ?? null,
        params: record.params ?? null, line: record.line, column: record.column,
        endLine: upto > -1 ? (tok[upto]?.line ?? record.line) : record.line,
        exported: record.exported, isDefault: record.isDefault, references: record.references,
        static: record.static ?? false, accessor: record.accessor ?? null,
        start: record.start,
        // Offsets, not token indices: the nesting test compares them against `start`.
        bodyStart: from > -1 ? (tok[from]?.start ?? -1) : -1,
        bodyEnd: upto > -1 ? (tok[upto]?.end ?? -1) : -1,
        children: [],
      };
    })
    .sort((a, b) => a.start - b.start);

  const outline = [];
  const stack = [];
  for (const item of outlineItems) {
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (item.start > top.bodyStart && item.start < top.bodyEnd) break;
      stack.pop();
    }
    if (stack.length) stack[stack.length - 1].children.push(item);
    else outline.push(item);
    if (item.bodyStart > -1 && item.bodyEnd > item.bodyStart) stack.push(item);
  }

  const unresolved = [];
  const seenUnresolved = new Set();
  for (const ref of references) {
    if (ref.declaration !== null || ref.global) continue;
    if (ref.role === "property" || ref.role === "key" || ref.role === "type") continue;
    if (seenUnresolved.has(ref.name)) continue;
    seenUnresolved.add(ref.name);
    unresolved.push({ name: ref.name, line: ref.line, role: ref.role });
  }

  // `require(...)` and a dynamic `import(...)` both reach a module without an import
  // statement, and neither is resolved here: a call returns a value, and the names taken off
  // that value are properties of it. They are recorded so a tool that rewrites imports can
  // name the places it stopped looking, instead of a silence that reads as nothing to find.
  const calls = [];
  for (let i = 0; i < count && calls.length < 500; i += 1) {
    const t = tok[i];
    if (t.kind !== "name" || (t.value !== "require" && t.value !== "import")) continue;
    if (!isP(i + 1, "(")) continue;
    const arg = tok[i + 2];
    const literal = arg && arg.kind === "string" && isP(i + 3, ")") ? arg : null;
    const bounds = literal ? specBounds(literal) : {};
    calls.push({
      kind: t.value, line: t.line, start: t.start,
      spec: literal ? quoted(literal.value) : null,
      ...(bounds.specStart === undefined ? {} : bounds),
    });
  }

  return {
    file,
    language: "javascript",
    ok: problems.length === 0,
    problems,
    limits: LIMITS,
    jsx: lex.jsx,
    tokens: count,
    scopes: scopes.map((scope) => ({
      id: scope.id, kind: scope.kind, parent: scope.parent, line: scope.line,
      names: [...scope.names.keys()],
    })),
    declarations,
    references,
    imports: importRecords,
    exports: exportRecords,
    calls,
    outline,
    unresolved,
  };
}

// What a binding resolver can and cannot say. The tools built on this repeat these
// limits to the model rather than letting it read a partial answer as a complete one.
export const LIMITS = [
  "Resolution is per file: a name imported from another module resolves to the import, not to the declaration behind it.",
  "Member access is matched by name only: `a.run` and `b.run` are both recorded as the property `run`.",
  "Dynamic access — `obj[key]`, `eval`, string-built names — is invisible.",
  "Type positions are recorded as type references, so a value and a type of the same name share one entry.",
  "`export * from` widens a module's surface without naming what it re-exports.",
];

const quoted = (value) => {
  const text = String(value ?? "");
  if (text.length > 1 && (text[0] === '"' || text[0] === "'" || text[0] === "`")
    && text[text.length - 1] === text[0]) return text.slice(1, -1);
  return text;
};

// Where the text inside a specifier's quotes sits, so a tool that moves a file can rewrite
// the path and leave the quote style the author chose. A specifier that is not a plain
// quoted string — a template, or a name — is given no bounds at all rather than bounds that
// would have to be guessed at.
const specBounds = (token) => {
  if (!token || token.kind !== "string") return {};
  const raw = String(token.value ?? "");
  const quote = raw[0];
  if (quote !== '"' && quote !== "'") return {};
  if (raw.length < 2 || raw[raw.length - 1] !== quote) return {};
  return { specStart: token.start + 1, specEnd: token.end - 1, quote };
};

export default { analyze, LIMITS };
