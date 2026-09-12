// Python, tokenized and resolved, with no dependencies.
//
// The rest of this codebase already answers "where does this name come from" from a token
// stream rather than a text search, and this file is what lets it answer the same question
// about a `.py` file. It is deliberately the same shape as `lex.js` and `symbols.js`
// together: one tokenizer whose only claim is that it knows code from prose, and one binding
// resolver over it. `analyze` here returns exactly what `analyze` there returns, so the
// index, the outline, the reference search and the post-edit gate need no second code path.
//
// Python is not JavaScript in three ways that matter to a resolver, and each of them is
// honoured below rather than approximated:
//
//   1. Blocks are indentation, so the tokenizer has to emit `indent` and `dedent` itself,
//      and get the cases right where a line break is not the end of a statement.
//   2. A name assigned anywhere in a function is local to the whole of it, so bindings are
//      collected in a pass of their own before any reference is resolved. `global` and
//      `nonlocal` are the two ways out of that rule.
//   3. A class body is a scope that the functions inside it cannot see. A method reaching a
//      class attribute by bare name is a NameError, not a lookup, and reporting it as a
//      resolved reference would be a lie a rename could act on.
//
// Nothing here executes the source, and nothing throws: an unterminated string or an
// impossible dedent is recorded in `problems`, because a half-written file is the normal
// state of a file an agent is in the middle of editing.

export const KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break", "class",
  "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global",
  "if", "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return",
  "try", "while", "with", "yield",
]);

// Words the grammar gives a meaning to only in one position, and that are ordinary names
// everywhere else. `match` is a method on half the objects in the world, so treating these
// as keywords would lose real references.
export const SOFT_KEYWORDS = new Set(["match", "case", "type", "_"]);

// Names the language provides. An unresolved reference to one of these is not a mistake, so
// the gate has to know them or it reports the whole standard prelude as undeclared.
export const BUILTINS = new Set([
  "abs", "aiter", "all", "anext", "any", "ascii", "bin", "bool", "breakpoint", "bytearray",
  "bytes", "callable", "chr", "classmethod", "compile", "complex", "copyright", "credits",
  "delattr", "dict", "dir", "divmod", "enumerate", "eval", "exec", "exit", "filter", "float",
  "format", "frozenset", "getattr", "globals", "hasattr", "hash", "help", "hex", "id",
  "input", "int", "isinstance", "issubclass", "iter", "len", "license", "list", "locals",
  "map", "max", "memoryview", "min", "next", "object", "oct", "open", "ord", "pow", "print",
  "property", "quit", "range", "repr", "reversed", "round", "set", "setattr", "slice",
  "sorted", "staticmethod", "str", "sum", "super", "tuple", "type", "vars", "zip",
  "NotImplemented", "Ellipsis", "__name__", "__file__", "__doc__", "__package__", "__spec__",
  "__loader__", "__builtins__", "__debug__", "__import__", "__all__", "__version__",
  "__class__", "__path__", "__annotations__", "__dict__",
]);

// The exception hierarchy and the warnings, which are builtins too and are referenced far
// more often than most of the functions above.
export const BUILT_IN_ERRORS = new Set([
  "BaseException", "BaseExceptionGroup", "Exception", "ExceptionGroup", "ArithmeticError",
  "AssertionError", "AttributeError", "BlockingIOError", "BrokenPipeError", "BufferError",
  "BytesWarning", "ChildProcessError", "ConnectionAbortedError", "ConnectionError",
  "ConnectionRefusedError", "ConnectionResetError", "DeprecationWarning", "EOFError",
  "EncodingWarning", "EnvironmentError", "FileExistsError", "FileNotFoundError",
  "FloatingPointError", "FutureWarning", "GeneratorExit", "IOError", "ImportError",
  "ImportWarning", "IndentationError", "IndexError", "InterruptedError", "IsADirectoryError",
  "KeyError", "KeyboardInterrupt", "LookupError", "MemoryError", "ModuleNotFoundError",
  "NameError", "NotADirectoryError", "NotImplementedError", "OSError", "OverflowError",
  "PendingDeprecationWarning", "PermissionError", "ProcessLookupError", "RecursionError",
  "ReferenceError", "ResourceWarning", "RuntimeError", "RuntimeWarning", "StopAsyncIteration",
  "StopIteration", "SyntaxError", "SyntaxWarning", "SystemError", "SystemExit", "TabError",
  "TimeoutError", "TypeError", "UnboundLocalError", "UnicodeDecodeError",
  "UnicodeEncodeError", "UnicodeError", "UnicodeTranslateError", "UnicodeWarning",
  "UserWarning", "ValueError", "Warning", "ZeroDivisionError",
]);

const GLOBALS = new Set([...BUILTINS, ...BUILT_IN_ERRORS]);

const PUNCT_3 = new Set(["**=", "//=", ">>=", "<<=", "..."]);
const PUNCT_2 = new Set([
  "**", "//", "<<", ">>", "<=", ">=", "==", "!=", ":=", "->", "+=", "-=", "*=", "/=",
  "%=", "&=", "|=", "^=", "@=",
]);

const OPEN = { "(": ")", "[": "]", "{": "}" };
const CLOSE = new Set([")", "]", "}"]);

// A tab moves to the next multiple of eight, which is what Python assumes when it has to
// compare a tabbed line with a spaced one. Lines that mix the two are the reason
// `IndentationError: unindent does not match` exists, and a dedent that lands between two
// levels is reported rather than rounded to the nearer one.
const TAB_WIDTH = 8;

const isDigit = (code) => code >= 48 && code <= 57;
const isIdStart = (code) => (code >= 97 && code <= 122) || (code >= 65 && code <= 90)
  || code === 95 || code > 127;
const isIdPart = (code) => isIdStart(code) || isDigit(code);
const isSpace = (code) => code === 32 || code === 9 || code === 12 || code === 0xfeff;
const isBreak = (code) => code === 10 || code === 13;

export function isIdentifierName(value) {
  const text = String(value ?? "");
  if (!text) return false;
  if (!isIdStart(text.charCodeAt(0))) return false;
  for (let i = 1; i < text.length; i += 1) if (!isIdPart(text.charCodeAt(i))) return false;
  return true;
}

// The string prefixes Python allows, in any case and either order.
const isPrefix = (value) => /^(?:[bB][rR]?|[rR][bBfF]?|[fF][rR]?|[uU])$/.test(value);

// A token is {kind, value, start, end, line, column, nlBefore}. The kinds are:
//   name       an identifier, a keyword, or one of the soft keywords
//   punct      an operator, a bracket, or the `@` of a decorator
//   number     a numeric literal, in any radix, with separators and the imaginary suffix
//   string     a quoted literal, or one literal run of an f-string between substitutions
//   comment    a `#` to the end of its line
//   newline    the end of a logical line: never written inside brackets or after a backslash
//   indent     a block opened
//   dedent     a block closed, one for each level, and as many as it takes at end of file
//   eof        the end marker
//
// The expressions inside an f-string are lexed as the code they are, so `f"{user.name}"`
// yields a real reference to `user`. Every token from inside one carries `interp: true`,
// which is how a consumer tells `x` in a substitution from `x` in a statement.
export function tokenize(source) {
  const text = String(source ?? "");
  const limit = text.length;
  const tokens = [];
  const problems = [];
  const levels = [0];
  const brackets = [];
  // Frames make f-strings a stack rather than a special case, so a nested one, and a format
  // spec with a substitution of its own, both come out right.
  const frames = [{ type: "code" }];
  let index = 0;
  let line = 1;
  let lineStart = 0;
  let nlBefore = true;
  let tokStart = 0;
  let tokLine = 1;
  let tokColumn = 0;
  let open = false;
  let fresh = true;

  // One fault often trips two scanners on its way out — an unterminated f-string is seen by
  // its format spec and then by the run around it — and the same sentence twice reads as two
  // faults, so the repeat is dropped here rather than in the caller.
  const note = (message, at = line) => {
    const last = problems[problems.length - 1];
    if (last && last.message === message && last.line === at) return;
    problems.push({ message, line: at });
  };

  // Move to `to`, counting the line breaks crossed on the way, so every token carries a line
  // number without a second pass and a triple-quoted string does not lose the count.
  const forward = (to) => {
    for (let i = index; i < to; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 13 && text.charCodeAt(i + 1) === 10) continue;
      if (isBreak(code)) { line += 1; lineStart = i + 1; }
    }
    index = to;
  };

  const begin = () => { tokStart = index; tokLine = line; tokColumn = index - lineStart; };
  const inside = () => frames.length > 1;

  const push = (kind, end, extra = null) => {
    const token = {
      kind,
      value: text.slice(tokStart, end),
      start: tokStart,
      end,
      line: tokLine,
      column: tokColumn,
      nlBefore,
    };
    if (extra) Object.assign(token, extra);
    if (inside()) token.interp = true;
    tokens.push(token);
    // An indent or a dedent stands between two lines and is not itself on one, so it leaves
    // the flag alone for the token that follows it.
    if (kind !== "indent" && kind !== "dedent") nlBefore = false;
    if (kind === "name" || kind === "punct" || kind === "number" || kind === "string") open = true;
    forward(end);
    return token;
  };

  // The start of a logical line. Indentation is measured in columns rather than characters,
  // because a tab and eight spaces open the same block, and a line holding nothing but a
  // comment carries no indentation at all: Python's own tokenizer skips it, and a resolver
  // that did not would close a block on every blank line in the file.
  const lineOpening = () => {
    let width = 0;
    let i = index;
    while (i < limit) {
      const code = text.charCodeAt(i);
      if (code === 32) { width += 1; i += 1; continue; }
      if (code === 9) { width = width - (width % TAB_WIDTH) + TAB_WIDTH; i += 1; continue; }
      if (code === 12 || code === 0xfeff) { i += 1; continue; }
      break;
    }
    forward(i);
    if (i >= limit || isBreak(text.charCodeAt(i)) || text[i] === "#") return;
    const top = levels[levels.length - 1];
    if (width === top) return;
    if (width > top) { levels.push(width); begin(); push("indent", index); return; }
    while (levels.length > 1 && width < levels[levels.length - 1]) {
      levels.pop();
      begin();
      push("dedent", index);
    }
    // A dedent that lands between two open levels is `IndentationError: unindent does not
    // match any outer indentation level`. It is reported rather than rounded to the nearer
    // one, and the level it landed on is taken as the current one so the rest still parses.
    if (width !== levels[levels.length - 1]) {
      note("this line is indented to a level no enclosing block opened", line);
      levels[levels.length - 1] = width;
    }
  };
  // A quoted literal of any of the four shapes. A backslash hides the next character even in
  // a raw string: `r"\""` is two characters long, and `r"\"` is unterminated, which is what
  // Python's tokenizer says too. An f-string is not scanned here but pushed as a frame, so
  // the code between its braces reaches the main loop.
  const stringLiteral = (prefix, at) => {
    const quote = text[at];
    const triple = text[at + 1] === quote && text[at + 2] === quote;
    const close = triple ? quote.repeat(3) : quote;
    if (prefix.toLowerCase().includes("f")) {
      frames.push({ type: "fstring", close, triple, from: at + close.length, line: tokLine });
      return;
    }
    let i = at + close.length;
    while (i < limit) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < limit) { i += 2; continue; }
      if (text.startsWith(close, i)) { push("string", i + close.length); return; }
      if (!triple && isBreak(text.charCodeAt(i))) {
        push("string", i);
        note("unterminated string", tokLine);
        return;
      }
      i += 1;
    }
    push("string", limit);
    note(triple ? "unterminated triple-quoted string" : "unterminated string", tokLine);
  };

  // One literal run of an f-string: from the opening quote, or from the `}` that resumed it,
  // up to the next substitution or the closing quote. `{{` is a literal brace and opens
  // nothing, which is the whole reason this cannot be done with a search for `{`.
  const fstringChunk = (frame) => {
    begin();
    let i = frame.from ?? index;
    frame.from = null;
    while (i < limit) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < limit) { i += 2; continue; }
      if (ch === "{" && text[i + 1] === "{") { i += 2; continue; }
      if (ch === "{") {
        push("string", i + 1);
        frames.push({ type: "fexpr", base: brackets.length });
        return;
      }
      if (text.startsWith(frame.close, i)) { push("string", i + frame.close.length); frames.pop(); return; }
      if (!frame.triple && isBreak(text.charCodeAt(i))) {
        push("string", i);
        note("unterminated f-string", tokLine);
        frames.pop();
        return;
      }
      i += 1;
    }
    push("string", limit);
    note("unterminated f-string", tokLine);
    frames.pop();
  };
  // A format spec — the part after the `:` in `{value:>{width}}`. It is text, except that it
  // may hold substitutions of its own, so it is scanned like a literal run and hands the main
  // loop back anything in braces.
  const fspecChunk = (frame) => {
    begin();
    let i = index;
    while (i < limit) {
      const ch = text[i];
      if (ch === "{") { push("string", i + 1); frames.push({ type: "fexpr", base: brackets.length }); return; }
      // The `}` belongs to the f-string, not to the spec: it is left where it is so the run
      // that follows takes it as the literal it is.
      if (ch === "}") { if (i > index) push("string", i); frames.pop(); forward(i); return; }
      if (isBreak(text.charCodeAt(i)) && !frame.triple) break;
      i += 1;
    }
    if (i > index) push("string", i);
    frames.pop();
    note("unterminated f-string", tokLine);
  };

  const numberLiteral = () => {
    let i = index;
    const radix = text[index] === "0" && "xXoObB".includes(text[index + 1] ?? "");
    if (radix) i += 2;
    let seenDot = false;
    while (i < limit) {
      const code = text.charCodeAt(i);
      const ch = text[i];
      if (!radix && (ch === "e" || ch === "E") && (text[i + 1] === "+" || text[i + 1] === "-")
        && isDigit(text.charCodeAt(i + 2))) { i += 3; continue; }
      if (isIdPart(code)) { i += 1; continue; }
      if (ch === "." && !seenDot) { seenDot = true; i += 1; continue; }
      break;
    }
    push("number", i);
  };

  const comment = () => {
    let i = index + 1;
    while (i < limit && !isBreak(text.charCodeAt(i))) i += 1;
    push("comment", i);
  };

  const punctuator = () => {
    for (const [width, table] of [[3, PUNCT_3], [2, PUNCT_2]]) {
      const slice = text.slice(index, index + width);
      if (slice.length === width && table.has(slice)) { push("punct", index + width); return; }
    }
    push("punct", index + 1);
  };
  let guard = 0;
  while (index < limit) {
    if ((guard += 1) > limit * 4 + 1000) {
      note("tokenizer gave up: the source does not tokenize", line);
      break;
    }
    const frame = frames[frames.length - 1];
    if (frame.type === "fstring") { fstringChunk(frame); continue; }
    if (frame.type === "fspec") { fspecChunk(frame); continue; }
    if (fresh && frames.length === 1 && !brackets.length) { fresh = false; lineOpening(); continue; }

    const code = text.charCodeAt(index);
    if (isSpace(code)) { forward(index + 1); continue; }

    // A backslash before a line break joins the two lines: no newline token is written, and
    // the indentation of the next line is part of this statement rather than a block.
    if (code === 92 && isBreak(text.charCodeAt(index + 1))) {
      let i = index + 1;
      if (text.charCodeAt(i) === 13 && text.charCodeAt(i + 1) === 10) i += 1;
      forward(i + 1);
      nlBefore = true;
      continue;
    }

    if (isBreak(code)) {
      let i = index;
      if (code === 13 && text.charCodeAt(i + 1) === 10) i += 1;
      // Inside brackets, and inside an f-string, a line break is whitespace. This is the
      // other half of why the tokenizer has to track brackets at all.
      if (brackets.length || frames.length > 1) { forward(i + 1); nlBefore = true; continue; }
      begin();
      if (open) { push("newline", i + 1); open = false; } else forward(i + 1);
      nlBefore = true;
      fresh = true;
      continue;
    }

    begin();
    if (code === 35) { comment(); continue; }
    if (code === 34 || code === 39) { stringLiteral("", index); continue; }
    if (isDigit(code) || (text[index] === "." && isDigit(text.charCodeAt(index + 1)))) {
      numberLiteral();
      continue;
    }
    if (isIdStart(code)) {
      let i = index + 1;
      while (i < limit && isIdPart(text.charCodeAt(i))) i += 1;
      const after = text.charCodeAt(i);
      // A name pressed against a quote is a string prefix and not a name at all, which is the
      // difference between an f-string and a call to something called `f`.
      if ((after === 34 || after === 39) && isPrefix(text.slice(index, i))) {
        stringLiteral(text.slice(index, i), i);
        continue;
      }
      push("name", i);
      continue;
    }

    const ch = text[index];
    if (frame.type === "fexpr" && brackets.length === frame.base) {
      // The four parts of a substitution that are punctuation of the f-string rather than of
      // the expression: the `}` that ends it, the `:` that opens a format spec, the `!r` that
      // names a conversion, and the `=` that asks for the source text beside the value. Read
      // as code, the first two unbalance the statement and `!r` leaves a reference to a name
      // called `r`, so each is taken as part of the literal instead.
      if (ch === "}") { frames.pop(); continue; }
      if (ch === ":" && text[index + 1] !== "=") {
        push("string", index + 1);
        frames.pop();
        frames.push({ type: "fspec", triple: frames[frames.length - 1]?.triple === true });
        continue;
      }
      const next = text[index + 1] ?? "";
      if (ch === "!" && next.length === 1 && "rsa".includes(next)
        && (text[index + 2] === "}" || text[index + 2] === ":")) {
        push("string", index + 2);
        continue;
      }
      if (ch === "=" && next !== "=") {
        let j = index + 1;
        while (j < limit && isSpace(text.charCodeAt(j))) j += 1;
        if (text[j] === "}" || text[j] === ":" || text[j] === "!") { push("string", index + 1); continue; }
      }
    }

    if (OPEN[ch]) { brackets.push({ ch, line }); push("punct", index + 1); continue; }
    if (CLOSE.has(ch)) {
      const last = brackets[brackets.length - 1];
      if (!last) note(`a closing ${ch} with nothing open`, line);
      else if (OPEN[last.ch] !== ch) {
        note(`a ${last.ch} opened on line ${last.line} is closed by ${ch}`, line);
        brackets.pop();
      } else brackets.pop();
      push("punct", index + 1);
      continue;
    }
    if (code === 92) {
      note("a backslash here continues nothing: only a line break may follow one", line);
      push("punct", index + 1);
      continue;
    }
    punctuator();
  }
  // End of file. A last logical line that ran out of source still ended, and every block left
  // open is closed here, because a resolver that never saw the dedents would leave its scopes
  // open and report the last function's locals as module-level names.
  begin();
  if (open) { push("newline", limit); open = false; }
  while (levels.length > 1) { levels.pop(); begin(); push("dedent", limit); }
  if (brackets.length) {
    const last = brackets[brackets.length - 1];
    note(`a ${last.ch} opened on line ${last.line} is never closed`, last.line);
  }
  const unclosed = frames.slice(1)[0];
  if (unclosed) note("unterminated f-string", unclosed.line ?? line);
  begin();
  tokens.push({
    kind: "eof",
    value: "",
    start: limit,
    end: limit,
    line,
    column: index - lineStart,
    nlBefore,
  });
  return { tokens, problems, ok: problems.length === 0, length: limit };
}

// The file types this module claims. A stub is Python with the bodies left out, and every
// binding in it is real, so it is indexed the same way.
export const PY_EXTENSIONS = new Set([".py", ".pyi"]);

export function isPython(target) {
  const value = String(target ?? "").toLowerCase();
  const dot = value.lastIndexOf(".");
  return dot > -1 && PY_EXTENSIONS.has(value.slice(dot));
}

// Only the tokens that can carry meaning. Unlike the JavaScript lexer this keeps the newline,
// indent and dedent tokens: in Python they are the block structure, not whitespace.
export function codeTokens(tokens) {
  return tokens.filter((token) => token.kind !== "comment" && token.kind !== "eof");
}

// What a binding resolver can and cannot say about Python. The tools built on this repeat
// these limits rather than letting a partial answer read as a complete one.
export const PY_LIMITS = [
  "Resolution is per file: a name imported from another module resolves to the import, not to the declaration behind it.",
  "A module's surface is every top-level name that does not begin with an underscore, or exactly `__all__` where that is defined.",
  "Attribute access is matched by name only: `a.run` and `b.run` are both recorded as the attribute `run`.",
  "A name reached through `getattr`, `globals()` or a string is invisible, and `from module import *` widens a surface without naming what it adds.",
  "A name may be bound twice in one scope without it being a mistake, so nothing here is reported as a duplicate declaration.",
];

// The tokens that can carry a binding or a reference. `newline`, `indent` and `dedent` are
// among them: in Python they are the statement and block structure.
const MEANINGFUL = new Set(["name", "punct", "number", "string", "newline", "indent", "dedent"]);

// Assignments that read the target as well as writing it, and so require it to exist.
const AUGMENTED = new Set(["+=", "-=", "*=", "/=", "//=", "%=", "**=", "&=", "|=", "^=", ">>=", "<<=", "@="]);

// A name bound by one of these belongs to the function it is written in, wherever in the
// function that is: Python has no block scope, and a resolver that gave it one would report
// the second half of every `if` as reaching an undeclared name.
const BLOCK_WORDS = new Set(["if", "elif", "else", "while", "for", "try", "except", "finally", "with"]);

export function analyze(source, options = {}) {
  const file = String(options.file ?? "");
  const text = String(source ?? "");
  const lex = tokenize(text);
  const tok = lex.tokens.filter((t) => MEANINGFUL.has(t.kind));
  const count = tok.length;
  const problems = lex.problems.slice();

  // Three pairing passes in one, so every later question — where does this group end, where
  // does this block end, which group is this token inside — is an array lookup rather than a
  // rescan. Brackets and blocks can share one array because no token is both.
  const match = new Int32Array(count).fill(-1);
  const holder = new Int32Array(count).fill(-1);
  const groups = [];
  const blocks = [];
  for (let i = 0; i < count; i += 1) {
    const t = tok[i];
    if (t.kind === "indent") { blocks.push(i); holder[i] = groups[groups.length - 1] ?? -1; continue; }
    if (t.kind === "dedent") {
      const open = blocks.pop();
      if (open !== undefined) { match[open] = i; match[i] = open; }
      holder[i] = groups[groups.length - 1] ?? -1;
      continue;
    }
    if (t.kind === "punct" && OPEN[t.value]) {
      holder[i] = groups[groups.length - 1] ?? -1;
      groups.push(i);
      continue;
    }
    if (t.kind === "punct" && CLOSE.has(t.value)) {
      const open = groups.pop();
      if (open !== undefined) { match[open] = i; match[i] = open; }
      holder[i] = groups[groups.length - 1] ?? -1;
      continue;
    }
    holder[i] = groups[groups.length - 1] ?? -1;
  }
  const scopes = [];
  const declarations = [];
  const references = [];
  const imports = [];
  const exports = [];
  const calls = [];
  const outline = [];
  let starImport = false;
  const allRanges = [];

  const makeScope = (kind, from, to, parent) => {
    const scope = {
      id: scopes.length,
      kind,
      parent: parent ? parent.id : null,
      from,
      to,
      line: tok[from]?.line ?? 1,
      names: new Map(),
      globals: new Set(),
      nonlocals: new Set(),
      owner: null,
    };
    scopes.push(scope);
    return scope;
  };
  const root = makeScope("module", 0, count, null);

  const declare = (scope, token, kind, extra = {}, bind = true) => {
    // `nonlocal` and `global` move the binding somewhere else, so an assignment under one of them is
    // a write to a name that already exists and not a declaration of a new one. Recording it as a
    // declaration would put a second definition of the name in the outline and in every search for
    // it, and — worse — would make later references in this scope resolve to the wrong binding.
    if (bind && scope.nonlocals.has(token.value)) return null;
    const home = bind && scope.globals.has(token.value) ? root : scope;
    if (home !== scope && home.names.has(token.value)) return null;
    const record = {
      id: declarations.length,
      name: token.value,
      kind,
      line: token.line,
      column: token.column,
      start: token.start,
      end: token.end,
      scope: scope.id,
      exported: false,
      isDefault: false,
      references: 0,
      ...extra,
    };
    declarations.push(record);
    // A member is a declaration and not a binding: `self.count` names something on the
    // instance, and nothing in the file can reach it by writing `count` on its own.
    if (!bind) return record;
    if (!home.names.has(record.name)) home.names.set(record.name, record.id);
    return record;
  };

  const refer = (scope, token, role, extra = null) => {
    const record = {
      name: token.value,
      role,
      line: token.line,
      column: token.column,
      start: token.start,
      end: token.end,
      scope: scope.id,
      declaration: null,
    };
    if (extra) Object.assign(record, extra);
    references.push(record);
    return record;
  };

  const isP = (i, value) => tok[i]?.kind === "punct" && tok[i].value === value;
  const isWord = (i, value) => tok[i]?.kind === "name" && tok[i].value === value;
  const plainName = (i) => {
    const t = tok[i];
    return t && t.kind === "name" && !KEYWORDS.has(t.value) ? t : null;
  };
  const textOf = (from, to) => text.slice(tok[from]?.start ?? 0, tok[to - 1]?.end ?? 0);
  // The first token in a range at the range's own bracket depth, so a comma inside a call does
  // not end an argument of the statement that holds it. A comma or a colon inside an f-string
  // substitution is inside an expression whatever the depth says, and cannot divide a statement,
  // so at statement level those are passed over.
  const sameDepth = (i, depth) => holder[i] === depth && !(depth === -1 && tok[i].interp === true);
  const findAt = (from, to, depth, test) => {
    for (let i = from; i < to; i += 1) {
      if (!sameDepth(i, depth)) continue;
      if (test(i)) return i;
    }
    return -1;
  };
  const splitAt = (from, to, depth, value) => {
    const parts = [];
    let start = from;
    for (let i = from; i < to; i += 1) {
      if (sameDepth(i, depth) && isP(i, value)) { parts.push([start, i]); start = i + 1; }
    }
    parts.push([start, to]);
    return parts.filter(([a, b]) => a < b);
  };
  // The text of a plain quoted literal, or null for anything whose value cannot be known from
  // one token: an f-string run, a byte string, an unterminated literal.
  const unquote = (token) => {
    if (!token || token.kind !== "string") return null;
    const cut = token.value.search(/["']/);
    if (cut < 0) return null;
    const prefix = token.value.slice(0, cut).toLowerCase();
    if (prefix.includes("f") || prefix.includes("b")) return null;
    const raw = token.value.slice(cut);
    const quote = raw[0];
    const close = raw.startsWith(quote.repeat(3)) ? quote.repeat(3) : quote;
    if (raw.length < close.length * 2 || !raw.endsWith(close)) return null;
    const body = raw.slice(close.length, raw.length - close.length);
    if (prefix.includes("r") || !body.includes("\\")) return body;
    return body.replace(/\\(.)/g, (_, ch) => (ch === "n" ? "\n" : ch === "t" ? "\t" : ch));
  };

  const classOf = (scope) => {
    let at = scope;
    while (at) {
      if (at.kind === "class") return at;
      at = scopes[at.parent] ?? null;
    }
    return null;
  };
  // Where a walrus binds. A comprehension is a scope for the name its `for` binds and not for
  // the one a `:=` inside it binds, which is the point of PEP 572 and the only reason this
  // distinction is worth keeping.
  const carrier = (scope) => {
    let at = scope;
    while (at && at.kind === "comprehension") at = scopes[at.parent] ?? null;
    return at ?? root;
  };
  // `(` after a name or a closing bracket is a call or a class's base list, so `name=` inside
  // it is an argument's name rather than a variable. A `(` anywhere else groups an expression,
  // and `name=` cannot appear inside one.
  const isCallGroup = (g) => {
    if (g < 0 || !isP(g, "(")) return false;
    const before = tok[g - 1];
    if (!before) return false;
    if (before.kind === "name") return !KEYWORDS.has(before.value);
    return before.kind === "punct" && (before.value === ")" || before.value === "]" || before.value === "}");
  };

  // `importlib.import_module("x")` and `__import__("x")` are how a Python file names a module it
  // does not import, and the impact graph needs them for the reason it needs `require`.
  const noteImportCall = (i) => {
    const name = tok[i].value;
    if (name !== "import_module" && name !== "__import__") return;
    if (calls.length >= 500) return;
    const first = tok[i + 2];
    const spec = unquote(first);
    const record = { kind: name, line: tok[i].line, start: tok[i].start, spec };
    if (spec !== null) {
      record.specStart = first.start;
      record.specEnd = first.end;
      record.quote = first.value.match(/["']/)?.[0] ?? '"';
    }
    calls.push(record);
  };
  // Every name in a range that stands for a variable, rather than a member, a keyword argument
  // or the inside of a string, with the two things that make a scope of their own — a lambda and
  // a comprehension — recursed into.
  const expression = (from, to, scope) => {
    let i = Math.max(0, from);
    const end = Math.min(to, count);
    while (i < end) {
      const t = tok[i];
      if (t.kind === "punct") {
        if (OPEN[t.value] && match[i] > i && match[i] < end && comprehends(i, match[i])) {
          comprehension(i, match[i], scope);
          i = match[i] + 1;
          continue;
        }
        i += 1;
        continue;
      }
      if (t.kind !== "name") { i += 1; continue; }
      if (t.value === "lambda") { i = lambda(i, end, scope); continue; }
      if (KEYWORDS.has(t.value)) { i += 1; continue; }
      const called = isP(i + 1, "(");
      if (called) noteImportCall(i);
      if (isP(i - 1, ".")) { refer(scope, t, "property"); i += 1; continue; }
      if (!called && isP(i + 1, "=") && holder[i] === holder[i + 1] && isCallGroup(holder[i])) {
        refer(scope, t, "key");
        i += 1;
        continue;
      }
      if (isP(i + 1, ":=")) {
        declare(carrier(scope), t, "variable");
        refer(scope, t, "write");
        i += 1;
        continue;
      }
      const role = called ? "call"
        : isP(i + 1, "=") || AUGMENTED.has(tok[i + 1]?.value) ? "write"
          : "read";
      refer(scope, t, role);
      i += 1;
    }
  };

  const comprehends = (open, close) => findAt(open + 1, close, open, (i) => isWord(i, "for")) > -1;

  // `[y for x in rows if x]`. The name a comprehension binds is not visible after the closing
  // bracket, which is a scope; the ranges between its `for` and its `in` are the only part of it
  // that binds anything, and everything else is an expression evaluated inside that scope.
  const comprehension = (open, close, parent) => {
    const scope = makeScope("comprehension", open, close, parent);
    const bound = [];
    for (let i = open + 1; i < close; i += 1) {
      if (!(isWord(i, "for") && holder[i] === open)) continue;
      const at = findAt(i + 1, close, open, (k) => isWord(k, "in"));
      if (at < 0) break;
      bound.push([i + 1, at]);
      targets(i + 1, at, scope, "variable");
      i = at;
    }
    let at = open + 1;
    for (const [a, b] of bound) { expression(at, a, scope); at = b; }
    expression(at, close, scope);
  };

  // `lambda a, b=1: a + b`. The parameters are a scope of their own; the defaults are evaluated
  // where the lambda is written, so they belong to the scope that holds it.
  const lambda = (at, end, scope) => {
    const depth = holder[at];
    const wall = depth > -1 && match[depth] > at ? Math.min(match[depth], end) : end;
    const colon = findAt(at + 1, wall, depth, (i) => isP(i, ":"));
    const inner = makeScope("function", at, wall, scope);
    inner.owner = null;
    for (const [a, b] of splitAt(at + 1, colon < 0 ? wall : colon, depth, ",")) {
      let k = a;
      while (k < b && (isP(k, "*") || isP(k, "**"))) k += 1;
      const name = plainName(k);
      if (!name) continue;
      declare(inner, name, "param");
      const eq = findAt(k + 1, b, depth, (i) => isP(i, "="));
      if (eq > -1) expression(eq + 1, b, scope);
    }
    if (colon < 0) return wall;
    const comma = findAt(colon + 1, wall, depth, (i) => isP(i, ","));
    const bodyEnd = comma > -1 ? comma : wall;
    inner.to = bodyEnd;
    expression(colon + 1, bodyEnd, inner);
    return bodyEnd;
  };
  // The left of an assignment, the name a `for`, a `with` or an `except` binds, and every element
  // of a tuple or a list of them. A name reached through a dot or a subscript binds nothing —
  // `a.b = 1` rebinds no `a`, and `a[0] = 1` rebinds no `a` — so each is recorded as what it is:
  // a use of `a`, and, where the object is `self` or `cls`, a field on the class around it.
  const targets = (from, to, scope, kind) => {
    let i = from;
    while (i < to) {
      const t = tok[i];
      if (t.kind === "punct") {
        if (OPEN[t.value] && match[i] > i && match[i] < to) {
          targets(i + 1, match[i], scope, kind);
          i = match[i] + 1;
          continue;
        }
        i += 1;
        continue;
      }
      if (t.kind !== "name" || KEYWORDS.has(t.value)) { i += 1; continue; }
      let j = i + 1;
      let member = -1;
      while (j < to) {
        if (isP(j, ".") && plainName(j + 1)) { member = j + 1; j += 2; continue; }
        if ((isP(j, "(") || isP(j, "[")) && match[j] > j && match[j] < to) { member = -1; j = match[j] + 1; continue; }
        break;
      }
      if (j === i + 1) {
        declare(scope, t, kind);
        refer(scope, t, "write");
        i = j;
        continue;
      }
      const cls = member === i + 2 && (t.value === "self" || t.value === "cls") ? classOf(scope) : null;
      if (cls) {
        refer(scope, t, "read");
        declare(cls, tok[member], "field", {}, false);
      } else {
        expression(i, j, scope);
      }
      i = j;
    }
  };
  const structural = (i) => {
    const kind = tok[i]?.kind;
    return kind === "newline" || kind === "indent" || kind === "dedent";
  };
  const opensLine = (i) => i === 0 || structural(i - 1) || isP(i - 1, ";");

  const statementEnd = (from, to) => {
    for (let i = from; i < to; i += 1) {
      const t = tok[i];
      if (t.kind === "newline" || t.kind === "dedent") return i;
      if (t.kind === "punct" && t.value === ";" && sameDepth(i, -1)) return i;
    }
    return to;
  };

  // A block is a run of statements at one indentation. Each statement ends at the first newline
  // or `;` outside brackets, and its body, where it opens one, is the `indent` that follows it
  // through to the matching `dedent`. `inMatch` marks the body of a `match`, which is the only
  // place a `case` clause is a pattern rather than a name with a colon after it.
  const block = (from, to, scope, inMatch = false) => {
    let i = Math.max(0, from);
    const end = Math.min(to, count);
    let marks = [];
    while (i < end) {
      if (structural(i) || isP(i, ";")) { i += 1; continue; }
      const stop = statementEnd(i, end);
      // `@name` at the head of a line decorates what follows; `@` anywhere else multiplies.
      if (isP(i, "@") && opensLine(i)) {
        expression(i + 1, stop, scope);
        marks.push(textOf(i + 1, stop).replace(/\s+/g, " ").trim());
        i = stop + 1;
        continue;
      }
      let bodyFrom = -1;
      let bodyTo = -1;
      if (tok[stop]?.kind === "newline" && tok[stop + 1]?.kind === "indent") {
        bodyFrom = stop + 2;
        bodyTo = match[stop + 1] > stop ? match[stop + 1] : end;
      }
      statement(i, stop, bodyFrom, bodyTo, scope, marks, inMatch);
      marks = [];
      i = bodyTo > -1 ? bodyTo + 1 : stop + 1;
    }
  };
  // One statement, dispatched on its first word. Every branch is responsible for two things: the
  // names its header binds, and the scope its body runs in.
  const statement = (from, to, bodyFrom, bodyTo, scope, marks, inMatch) => {
    const first = tok[from];
    const word = first.kind === "name" && !first.interp ? first.value : "";
    const async = word === "async" && (isWord(from + 1, "def") || isWord(from + 1, "for") || isWord(from + 1, "with"));
    const head = async ? from + 1 : from;
    const key = async ? tok[head].value : word;
    const colon = findAt(head, to, -1, (i) => isP(i, ":"));
    const stop = colon < 0 ? to : colon;
    const body = (target, matching = false) => {
      if (bodyFrom > -1) block(bodyFrom, bodyTo, target, matching);
      else if (colon > -1 && colon + 1 < to) block(colon + 1, to, target, matching);
    };

    if (key === "import") { importStatement(head, to, scope); return; }
    if (key === "from") { fromStatement(head, to, scope); return; }
    if (key === "def") { body(defStatement(head, to, bodyFrom, bodyTo, scope, marks, async, stop)); return; }
    if (key === "class") { body(classStatement(head, to, bodyFrom, bodyTo, scope, marks, stop)); return; }
    if (key === "global" || key === "nonlocal") { scopeWords(head, to, scope, key); return; }
    if (key === "for") {
      const inAt = findAt(head + 1, stop, -1, (i) => isWord(i, "in"));
      if (inAt > -1) {
        targets(head + 1, inAt, scope, "variable");
        expression(inAt + 1, stop, scope);
      } else expression(head + 1, stop, scope);
      body(scope);
      return;
    }
    if (key === "with") { withStatement(head, stop, scope); body(scope); return; }
    if (key === "except") { exceptStatement(head, stop, scope); body(scope); return; }
    if (key === "if" || key === "elif" || key === "while") { expression(head + 1, stop, scope); body(scope); return; }
    if (key === "else" || key === "try" || key === "finally") { body(scope); return; }
    // `match` and `case` are names everywhere but here, so each is read as a keyword only where
    // the grammar allows nothing else: a `match` that opens a block, and a `case` inside one.
    if (key === "match" && colon > -1 && bodyFrom > -1) { expression(head + 1, colon, scope); body(scope, true); return; }
    if (key === "case" && inMatch && colon > -1) { casePattern(head + 1, colon, scope); body(scope); return; }
    if (key === "type" && plainName(head + 1) && isP(head + 2, "=")) {
      declare(scope, tok[head + 1], "type", { shape: "type" });
      expression(head + 3, to, scope, true);
      return;
    }
    if (key === "return" || key === "yield" || key === "await" || key === "raise"
      || key === "assert" || key === "del") {
      expression(head + 1, to, scope);
      return;
    }
    if (key === "pass" || key === "break" || key === "continue") return;
    assignment(head, to, scope);
  };
  // `with open(a) as f, open(b) as g:`, and the parenthesised form of the same. Every `as` in the
  // header binds a target; everything else in it is an expression.
  const withStatement = (from, to, scope) => {
    const bound = [];
    for (let i = from + 1; i < to; i += 1) {
      if (!isWord(i, "as")) continue;
      let j = i + 1;
      while (j < to && !(holder[j] === holder[i] && isP(j, ","))) j += 1;
      bound.push([i, j]);
      targets(i + 1, j, scope, "variable");
      i = j;
    }
    let cut = from + 1;
    for (const [a, b] of bound) { expression(cut, a, scope); cut = b; }
    expression(cut, to, scope);
  };

  // `except (OSError, ValueError) as err:`. The name lives only as long as the block — Python
  // deletes it at the end of the clause — which is why it is recorded as a catch rather than a
  // variable, exactly as the JavaScript index records the same thing.
  const exceptStatement = (from, to, scope) => {
    const asAt = findAt(from + 1, to, -1, (i) => isWord(i, "as"));
    expression(from + 1, asAt < 0 ? to : asAt, scope);
    if (asAt > -1) targets(asAt + 1, to, scope, "catch");
  };

  // `global` and `nonlocal`, the two ways out of the rule that an assignment makes a local.
  // `global` binds at module level, and that binding is left out of the module's surface: the
  // name only exists once the function has run, so advertising it as an attribute would be a
  // guess. `nonlocal` binds nothing here, which is exactly right — the walk up the scopes then
  // finds the binding in the function that encloses this one.
  const scopeWords = (from, to, scope, kind) => {
    for (const [a] of splitAt(from + 1, to, -1, ",")) {
      const name = plainName(a);
      if (!name) continue;
      if (kind === "global") {
        scope.globals.add(name.value);
        if (!root.names.has(name.value)) declare(root, name, "variable", { via: "global", scope: scope.id });
      } else scope.nonlocals.add(name.value);
      refer(scope, name, "write");
    }
  };

  // A `case` pattern binds every bare name in it and reads every dotted one: `case Point(x=0, y=y)`
  // reads `Point`, names the attribute `x` and binds `y`. A guard after `if` is an ordinary
  // expression rather than a pattern, and `_` binds nothing at all.
  const casePattern = (from, to, scope) => {
    const guard = findAt(from, to, -1, (i) => isWord(i, "if"));
    const end = guard > -1 ? guard : to;
    for (let i = from; i < end; i += 1) {
      const t = tok[i];
      if (t.kind !== "name" || KEYWORDS.has(t.value)) continue;
      if (isP(i - 1, ".")) { refer(scope, t, "property"); continue; }
      if (isP(i + 1, "(")) { refer(scope, t, "call"); continue; }
      if (isP(i + 1, ".")) { refer(scope, t, "read"); continue; }
      if (isP(i + 1, "=")) { refer(scope, t, "key"); continue; }
      if (t.value === "_") continue;
      declare(scope, t, "variable");
      refer(scope, t, "write");
    }
    if (guard > -1) expression(guard + 1, to, scope);
  };
  // `import os`, `import os.path as p`, `import a.b, c`. Without an alias the name bound is the
  // first segment of the path and nothing else: after `import os.path`, `os` is the local name and
  // `os.path` is an attribute of it. The record carries the whole path either way, because that is
  // what has to be resolved to a file.
  const importStatement = (from, to, scope) => {
    for (const [a, b] of splitAt(from + 1, to, -1, ",")) {
      const parts = [];
      let i = a;
      while (i < b) {
        if (tok[i].kind === "name" && !KEYWORDS.has(tok[i].value)) { parts.push(i); i += 1; continue; }
        if (isP(i, ".") || isP(i, "...")) { i += 1; continue; }
        break;
      }
      if (!parts.length) continue;
      const spec = parts.map((k) => tok[k].value).join(".");
      const alias = isWord(i, "as") ? plainName(i + 1) : null;
      const local = alias ?? tok[parts[0]];
      declare(scope, local, "import", { spec, dotted: spec.includes(".") });
      imports.push({
        spec,
        line: tok[a].line,
        typeOnly: false,
        sideEffect: false,
        reExport: false,
        names: [{
          local: local.value,
          imported: spec,
          typeOnly: false,
          namespace: true,
          start: local.start,
          end: local.end,
          importedStart: tok[parts[0]].start,
          importedEnd: tok[parts[parts.length - 1]].end,
        }],
      });
    }
  };

  // `from . import x`, `from .mod import y as z`, `from a.b import *`. The leading dots are how
  // Python spells a relative path, so they are kept as part of the specifier and the index turns
  // `..pkg` into a directory the way it turns `../pkg` into one.
  const fromStatement = (from, to, scope) => {
    let i = from + 1;
    let spec = "";
    while (i < to) {
      const t = tok[i];
      if (t.kind === "punct" && (t.value === "." || t.value === "...")) { spec += t.value; i += 1; continue; }
      if (t.kind === "name" && !KEYWORDS.has(t.value)) { spec += t.value; i += 1; continue; }
      break;
    }
    if (!isWord(i, "import")) return;
    const line = tok[from].line;
    const group = isP(i + 1, "(") && match[i + 1] > i + 1 ? i + 1 : -1;
    const a = group > -1 ? group + 1 : i + 1;
    const b = group > -1 ? match[group] : to;
    const names = [];
    if (isP(a, "*")) {
      // A star import widens this module's namespace with names it does not write down. It is
      // recorded as a re-export so that a file importing from this one is not told a name is
      // missing when it may well be here.
      starImport = true;
      const star = tok[a];
      names.push({
        local: "*", imported: "*", typeOnly: false, namespace: true,
        start: star.start, end: star.end, importedStart: star.start, importedEnd: star.end,
      });
      exports.push({ name: "*", local: "*", from: spec, line, kind: "re-export" });
    } else {
      // `from __future__ import annotations` is a directive to the compiler, not an import of a
      // value: the name is never meant to be read, and binding it would have the post-edit gate
      // report every well-formed module as importing something it never uses.
      const directive = spec === "__future__";
      for (const [x] of splitAt(a, b, group, ",")) {
        const imported = plainName(x);
        if (!imported) continue;
        const local = isWord(x + 1, "as") ? plainName(x + 2) : imported;
        if (!local) continue;
        if (!directive) declare(scope, local, "import", { spec, imported: imported.value });
        names.push({
          local: local.value, imported: imported.value, typeOnly: false, namespace: false,
          start: local.start, end: local.end, importedStart: imported.start, importedEnd: imported.end,
        });
      }
      if (directive) {
        imports.push({ spec, line, typeOnly: false, sideEffect: true, reExport: false, names });
        return;
      }
    }
    imports.push({ spec, line, typeOnly: false, sideEffect: false, reExport: false, names });
  };
  const fault = (message, line) => {
    if (problems.length < 40) problems.push({ message, line });
  };

  // The outline is built as the walk goes rather than assembled from offsets afterwards: the
  // nesting is already known here, because a method is walked from inside its class.
  const outlineItem = (record, scope, bodyFrom, bodyTo, to) => {
    // The token before a body's end is often a run of dedents, one for each block that closes at the
    // same place, and a dedent carries the line of the statement that *follows* it. Stepping back
    // over them is what keeps a class whose last method ends the file from reporting the line of
    // whatever comes next as its own last line.
    let last = (bodyTo > -1 ? bodyTo : to) - 1;
    while (last > 0 && tok[last]?.kind === "dedent") last -= 1;
    const item = {
      id: record.id,
      name: record.name,
      kind: record.kind,
      shape: record.shape ?? record.kind,
      params: record.params ?? "",
      line: record.line,
      column: record.column,
      endLine: tok[last]?.line ?? record.line,
      exported: false,
      isDefault: false,
      references: 0,
      static: record.static === true,
      accessor: record.accessor ?? null,
      start: record.start,
      bodyStart: bodyFrom > -1 ? tok[bodyFrom]?.start ?? record.end : record.end,
      bodyEnd: tok[last]?.end ?? record.end,
      children: [],
    };
    (scope.item ? scope.item.children : outline).push(item);
    return item;
  };

  // PEP 695: `def first[T](items: list[T]) -> T`. A type parameter can only be named inside the
  // thing that declares it, so it is declared in that thing's own scope.
  const typeParams = (open, inner) => {
    for (const [a] of splitAt(open + 1, match[open], open, ",")) {
      let k = a;
      while (isP(k, "*") || isP(k, "**")) k += 1;
      const name = plainName(k);
      if (name) declare(inner, name, "typeparam");
    }
  };

  // A parameter list. The names bind in the function; the annotations and the default values are
  // evaluated where the `def` is written, so they belong to the scope around it — which is why a
  // default that names a class attribute works and a body that does the same does not.
  const parameters = (open, close, inner, outer) => {
    for (const [a, b] of splitAt(open + 1, close, open, ",")) {
      let k = a;
      while (k < b && (isP(k, "*") || isP(k, "**") || isP(k, "/"))) k += 1;
      const name = plainName(k);
      if (!name) continue;
      declare(inner, name, "param");
      const eq = findAt(k + 1, b, open, (i) => isP(i, "="));
      const colon = findAt(k + 1, b, open, (i) => isP(i, ":"));
      if (colon > -1) expression(colon + 1, eq > -1 ? eq : b, outer, true);
      if (eq > -1) expression(eq + 1, b, outer);
    }
  };

  const paramText = (open, close) => {
    const raw = textOf(open, close + 1).replace(/\s+/g, " ").trim();
    return raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
  };

  // What a decorator says about the thing below it, for the few that change how it is reached
  // rather than what it does.
  const decoratorFlags = (marks) => {
    const flags = {};
    for (const mark of marks) {
      const head = mark.split("(")[0].trim();
      if (head === "staticmethod" || head === "classmethod") flags.static = true;
      if (head === "property" || head.endsWith("cached_property")) flags.accessor = "get";
      if (head.endsWith(".setter")) flags.accessor = "set";
      if (head.endsWith(".deleter")) flags.accessor = "delete";
    }
    if (marks.length) flags.decorators = marks.slice(0, 4);
    return flags;
  };
  // `def`, and `async def`. A def inside a class is a method, and `__init__` is the constructor —
  // the two kinds the code tools already know how to search for.
  const defStatement = (from, to, bodyFrom, bodyTo, scope, marks, async, stop) => {
    const name = plainName(from + 1);
    const inner = makeScope("function", bodyFrom > -1 ? bodyFrom : from, bodyTo > -1 ? bodyTo : to, scope);
    if (!name) {
      fault("def is not followed by a name", tok[from].line);
      return inner;
    }
    let i = from + 2;
    if (isP(i, "[") && match[i] > i) { typeParams(i, inner); i = match[i] + 1; }
    const open = isP(i, "(") && match[i] > i ? i : -1;
    if (open > -1) parameters(open, match[open], inner, scope);
    const arrow = findAt(open > -1 ? match[open] + 1 : i, stop, -1, (k) => isP(k, "->"));
    if (arrow > -1) expression(arrow + 1, stop, scope, true);
    const kind = scope.kind === "class"
      ? (name.value === "__init__" ? "constructor" : "method")
      : "function";
    const record = declare(scope, name, kind, {
      shape: async ? "async def" : "def",
      params: open > -1 ? paramText(open, match[open]) : "()",
      ...decoratorFlags(marks),
    });
    // `declare` returns nothing when a `global` or `nonlocal` statement has already put the name
    // somewhere else. The body is still a scope and still has to be walked; it simply has no
    // declaration of its own to hang the outline from.
    if (!record) return inner;
    inner.owner = record.id;
    inner.item = outlineItem(record, scope, bodyFrom, bodyTo, to);
    return inner;
  };

  // `class`. The base list is an expression in the scope around the class, not inside it, and the
  // body is a scope of its own that the methods in it cannot see.
  const classStatement = (from, to, bodyFrom, bodyTo, scope, marks, stop) => {
    const name = plainName(from + 1);
    const inner = makeScope("class", bodyFrom > -1 ? bodyFrom : from, bodyTo > -1 ? bodyTo : to, scope);
    if (!name) {
      fault("class is not followed by a name", tok[from].line);
      return inner;
    }
    let i = from + 2;
    if (isP(i, "[") && match[i] > i) { typeParams(i, inner); i = match[i] + 1; }
    const open = isP(i, "(") && match[i] > i && match[i] <= stop ? i : -1;
    if (open > -1) expression(open + 1, match[open], scope);
    const record = declare(scope, name, "class", {
      shape: "class",
      params: open > -1 ? paramText(open, match[open]) : "",
      ...decoratorFlags(marks),
    });
    if (!record) return inner;
    inner.owner = record.id;
    inner.item = outlineItem(record, scope, bodyFrom, bodyTo, to);
    return inner;
  };
  // Everything the dispatcher did not claim: an assignment, an annotated declaration, an augmented
  // assignment, or a bare expression. In a class body the names an assignment binds are fields,
  // because that is what they are — attributes of the class, reachable through it and not by a bare
  // name from inside its methods.
  const assignment = (from, to, scope) => {
    const kind = scope.kind === "class" ? "field" : "variable";
    // Everything from the first `lambda` onwards belongs to the lambda, including any `=` that gives
    // one of its parameters a default and the `:` that opens its body. Reading those as the operators
    // of this statement would bind the lambda's parameters as variables of the enclosing scope, so
    // the search for the statement's own operators stops where the lambda starts.
    const lambdaAt = findAt(from, to, -1, (i) => isWord(i, "lambda"));
    const wall = lambdaAt < 0 ? to : lambdaAt;
    let eq = -1;
    let aug = -1;
    let colon = -1;
    for (let i = from; i < wall; i += 1) {
      if (tok[i].kind !== "punct" || !sameDepth(i, -1)) continue;
      const value = tok[i].value;
      if (value === "=" && eq < 0) eq = i;
      if (aug < 0 && AUGMENTED.has(value)) aug = i;
      if (colon < 0 && value === ":") colon = i;
    }
    // `count += 1` requires the name to exist and rebinds it. Python's rule is that this makes the
    // name local to the function it is written in, so it is recorded as a binding: a resolver that
    // let it reach the module instead would report a resolution where Python raises
    // UnboundLocalError.
    if (aug > -1 && (eq < 0 || aug < eq)) {
      targets(from, aug, scope, kind);
      expression(aug + 1, to, scope);
      if (scope === root && isWord(from, "__all__")) allRanges.push([aug + 1, to]);
      return;
    }
    // `x: int = 5`, and `x: int` on its own. The colon has to come before the first `=`, and the
    // statement has to start with a name, or a lambda's own colon would be read as an annotation.
    const annotated = colon > -1 && (eq < 0 || colon < eq) && plainName(from) !== null;
    if (eq < 0) {
      if (annotated) {
        targets(from, colon, scope, kind);
        expression(colon + 1, to, scope, true);
        return;
      }
      // `__all__.append("name")` and `__all__.extend([...])` add to the surface as surely as an
      // assignment does, so the strings in the statement are read either way.
      if (scope === root && isWord(from, "__all__")) allRanges.push([from, to]);
      expression(from, to, scope);
      return;
    }
    // `a = b = value` binds every name to the left of the last `=`, and the value is whatever
    // follows it — as far as the end of the statement, lambda and all.
    let start = from;
    for (let i = from; i < wall; i += 1) {
      if (!isP(i, "=") || !sameDepth(i, -1)) continue;
      if (annotated && start === from) {
        targets(start, colon, scope, kind);
        expression(colon + 1, i, scope, true);
      } else if (i > start) {
        targets(start, i, scope, kind);
      }
      start = i + 1;
    }
    const value = [start, to];
    expression(value[0], value[1], scope);
    if (scope === root && isWord(from, "__all__")) allRanges.push(value);
  };
  block(0, count, root);

  // Resolution runs after the whole walk rather than during it: in Python a name assigned anywhere
  // in a function is local to all of it, so a scope's bindings are not all known until its last
  // statement has been read. This is what makes a resolver for Python a different shape from one
  // for JavaScript, where a declaration is in force from the line it is written on.
  for (const ref of references) {
    if (ref.role === "property" || ref.role === "key") continue;
    const origin = scopes[ref.scope];
    let scope = origin;
    while (scope) {
      // A class body is a scope the functions inside it cannot see: a method reaching a class
      // attribute by a bare name raises NameError, and this line is why the gate says so.
      if (scope.kind === "class" && scope !== origin) { scope = scopes[scope.parent] ?? null; continue; }
      if (scope === origin && scope.nonlocals.has(ref.name)) { scope = scopes[scope.parent] ?? null; continue; }
      if (scope.globals.has(ref.name)) scope = root;
      const id = scope.names.get(ref.name);
      if (id !== undefined) { ref.declaration = id; break; }
      if (scope === root) break;
      scope = scopes[scope.parent] ?? null;
    }
    if (ref.declaration === null) ref.global = GLOBALS.has(ref.name);
  }
  for (const ref of references) {
    if (ref.declaration === null) continue;
    const record = declarations[ref.declaration];
    if (record) record.references += 1;
  }

  // Python has no export statement. A module's surface is every top-level name that does not begin
  // with an underscore, or exactly the names in `__all__` where the module defines one. That is the
  // rule `from module import name` is checked against, and the only reason this file computes a
  // surface at all.
  const declared = new Map();
  for (const record of declarations) {
    if (record.scope !== root.id || record.via === "global") continue;
    if (!declared.has(record.name)) declared.set(record.name, record);
  }
  const surface = [];
  if (allRanges.length) {
    for (const [a, b] of allRanges) {
      for (let i = a; i < b; i += 1) {
        const name = unquote(tok[i]);
        if (name) surface.push([name, declared.get(name) ?? null, tok[i].line]);
      }
    }
  } else {
    for (const [name, record] of declared) {
      if (name.startsWith("_")) continue;
      surface.push([name, record, record.line]);
    }
  }
  const named = new Set();
  for (const [name, record, line] of surface) {
    if (named.has(name)) continue;
    named.add(name);
    if (record) record.exported = true;
    const entry = { name, local: name, from: null, line: record?.line ?? line, kind: "named" };
    if (record) { entry.localStart = record.start; entry.localEnd = record.end; }
    exports.push(entry);
  }
  // Names used here and bound nowhere this file can see. A star import widens the namespace without
  // writing down what it adds, so after one of those this list would be a page of names the module
  // does have, and it is left empty instead. Annotations are left out for the same reason: a
  // forward reference in quotes and an import kept under `if TYPE_CHECKING` are both ordinary.
  const unresolved = [];
  if (!starImport) {
    const seen = new Set();
    for (const ref of references) {
      if (ref.declaration !== null || ref.global) continue;
      if (ref.role === "property" || ref.role === "key" || ref.role === "type") continue;
      if (seen.has(ref.name)) continue;
      seen.add(ref.name);
      unresolved.push({
        name: ref.name, line: ref.line, column: ref.column,
        start: ref.start, end: ref.end, scope: ref.scope, role: ref.role,
      });
    }
  }

  // The outline is printed from its own records, so the two counts it shows have to be copied over
  // once the walk that produced them is finished.
  const settle = (items) => {
    for (const item of items) {
      const record = declarations[item.id];
      if (record) {
        item.references = record.references;
        item.exported = record.exported;
      }
      if (item.children.length) settle(item.children);
    }
  };
  settle(outline);

  return {
    file,
    language: "python",
    ok: problems.length === 0,
    problems,
    limits: PY_LIMITS,
    jsx: false,
    tokens: count,
    scopes: scopes.map((scope) => ({
      id: scope.id,
      kind: scope.kind,
      parent: scope.parent,
      line: scope.line,
      names: [...scope.names.keys()],
    })),
    declarations,
    references,
    imports,
    exports,
    calls,
    outline,
    unresolved,
  };
}
export default {
  tokenize, analyze, isPython, codeTokens, isIdentifierName,
  PY_EXTENSIONS, PY_LIMITS, KEYWORDS,
};

