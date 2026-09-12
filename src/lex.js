// Lexer: turn JavaScript, TypeScript or JSX source into tokens, with no dependencies.
//
// Everything built on this file — symbol lookup, reference search, the outline, the
// post-edit gate — can then ask questions about *code* rather than about text. A
// regular expression cannot tell a call to `render` from the word "render" in a
// comment, a string, or a line of JSX prose. A tokenizer can, and that is the whole
// difference between an answer and a guess.
//
// Nothing here executes the source. An unterminated string, template, comment or
// regular expression is recorded in `problems` rather than thrown, because a
// half-written file is the normal state of a file an agent is in the middle of
// editing, and refusing to say anything about it is the least useful response.

export const KEYWORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
  "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for",
  "function", "if", "implements", "import", "in", "instanceof", "interface", "let", "new",
  "null", "package", "private", "protected", "public", "return", "static", "super",
  "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);

// After one of these words a `/` opens a regular expression instead of dividing.
const REGEX_AFTER_WORD = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw",
  "case", "do", "else", "yield", "await", "default", "extends",
]);

// The `(` belonging to one of these opens a statement head, so a `/` after the
// matching `)` opens a regular expression: `if (x) /re/.test(y)` is legal, where
// `f(x) / 2` is division. Tracking this is the only way to get both right.
const CONTROL_WORDS = new Set(["if", "while", "for", "with", "switch", "catch"]);

const PUNCT_4 = new Set([">>>="]);
const PUNCT_3 = new Set(["...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??="]);
const PUNCT_2 = new Set([
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=",
  "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>",
]);

const isDigit = (code) => code >= 48 && code <= 57;
const isIdStart = (code) => (code >= 97 && code <= 122) || (code >= 65 && code <= 90)
  || code === 95 || code === 36 || code > 127;
const isIdPart = (code) => isIdStart(code) || isDigit(code);
const isSpace = (code) => code === 32 || code === 9 || code === 11 || code === 12 || code === 0xfeff;
const isBreak = (code) => code === 10 || code === 13 || code === 0x2028 || code === 0x2029;

export function isIdentifierName(value) {
  const text = String(value ?? "");
  if (!text) return false;
  if (!isIdStart(text.charCodeAt(0))) return false;
  for (let i = 1; i < text.length; i += 1) if (!isIdPart(text.charCodeAt(i))) return false;
  return true;
}

// A token is {kind, value, start, end, line, column, nlBefore}. The kinds are:
//   name       an identifier or a keyword — KEYWORDS says which
//   punct      an operator or a bracket
//   number     a numeric literal, including bigint, separators and every radix
//   string     a quoted literal
//   template   one raw run of a template literal, its delimiters included
//   regex      a regular-expression literal
//   comment    a line or block comment, its delimiters included
//   jsx-text   the prose between JSX tags
//   jsx-name   a tag or attribute name inside a JSX tag
//   jsx-close  a whole closing tag, `</div>`
//
// Only `name` tokens can be identifiers, so a consumer that walks names alone is
// already immune to every string, comment and line of markup in the file.
export function tokenize(source, options = {}) {
  const text = String(source ?? "");
  const jsx = options.jsx !== false;
  const limit = text.length;
  const tokens = [];
  const problems = [];
  // Frames make the two nested worlds — template substitutions and JSX — a stack
  // rather than a special case, so `${`a${b}`}` and JSX inside JSX both come out
  // right. Every frame counts its own braces, which is what lets a `}` know
  // whether it closes a block, a substitution, or a JSX expression.
  const frames = [{ type: "code", brace: 0 }];
  const parens = [];
  let index = 0;
  let line = 1;
  let lineStart = 0;
  let nlBefore = false;
  let regexAllowed = true;
  let previous = null;
  let tokStart = 0;
  let tokLine = 1;
  let tokColumn = 0;

  const note = (message, at = line) => { problems.push({ message, line: at }); };

  // Move to `to`, counting the line breaks crossed on the way so every token can
  // carry a line number without a second pass over the file.
  const forward = (to) => {
    for (let i = index; i < to; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 13 && text.charCodeAt(i + 1) === 10) continue;
      if (isBreak(code)) { line += 1; lineStart = i + 1; }
    }
    index = to;
  };

  const begin = () => { tokStart = index; tokLine = line; tokColumn = index - lineStart; };

  const push = (kind, end) => {
    const token = {
      kind,
      value: text.slice(tokStart, end),
      start: tokStart,
      end,
      line: tokLine,
      column: tokColumn,
      nlBefore,
    };
    tokens.push(token);
    nlBefore = false;
    forward(end);
    if (kind === "comment") return token;
    if (kind === "name") {
      regexAllowed = REGEX_AFTER_WORD.has(token.value);
    } else if (kind === "punct") {
      if (token.value === "(") parens.push(previous?.kind === "name" && CONTROL_WORDS.has(previous.value) ? "control" : "call");
      if (token.value === ")") regexAllowed = parens.pop() === "control";
      else if (token.value === "]" || token.value === "++" || token.value === "--" || token.value === "/>") regexAllowed = false;
      else regexAllowed = true;
    } else {
      regexAllowed = false;
    }
    previous = token;
    return token;
  };

  const skipSpace = () => {
    let i = index;
    while (i < limit) {
      const code = text.charCodeAt(i);
      if (isSpace(code)) { i += 1; continue; }
      if (isBreak(code)) { nlBefore = true; i += 1; continue; }
      break;
    }
    if (i !== index) forward(i);
  };

  const stringLiteral = (quote) => {
    let i = index + 1;
    while (i < limit) {
      const ch = text[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === quote) { push("string", i + 1); return; }
      if (isBreak(text.charCodeAt(i))) { push("string", i); note("unterminated string", tokLine); return; }
      i += 1;
    }
    push("string", limit);
    note("unterminated string", tokLine);
  };

  // A `/` here is either a regular expression or a division sign, and only the
  // token before it can say which. If the scan runs off the line the slash was an
  // operator after all, so it is emitted as one rather than swallowing the file.
  const regexLiteral = () => {
    let i = index + 1;
    let inClass = false;
    while (i < limit) {
      const ch = text[i];
      if (ch === "\\") { i += 2; continue; }
      if (isBreak(text.charCodeAt(i))) break;
      if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        i += 1;
        while (i < limit && isIdPart(text.charCodeAt(i))) i += 1;
        push("regex", i);
        return;
      }
      i += 1;
    }
    push("punct", index + 1);
  };

  const numberLiteral = () => {
    let i = index;
    let seenDot = false;
    while (i < limit) {
      const code = text.charCodeAt(i);
      const ch = text[i];
      if ((ch === "e" || ch === "E") && (text[i + 1] === "+" || text[i + 1] === "-")) { i += 2; continue; }
      if (isIdPart(code) || ch === "_") { i += 1; continue; }
      if (ch === "." && !seenDot && isDigit(text.charCodeAt(i + 1))) { seenDot = true; i += 1; continue; }
      break;
    }
    push("number", i);
  };

  const comment = () => {
    if (text[index + 1] === "/") {
      let i = index + 2;
      while (i < limit && !isBreak(text.charCodeAt(i))) i += 1;
      push("comment", i);
      return;
    }
    let i = index + 2;
    while (i < limit && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
    if (i >= limit) { push("comment", limit); note("unterminated block comment", tokLine); return; }
    push("comment", i + 2);
  };

  // One raw run of a template literal: from the backtick or the `}` that resumed it,
  // up to the next `${` or the closing backtick. The substitution between them is
  // ordinary code, lexed by the main loop through a frame of its own.
  const templateChunk = () => {
    begin();
    let i = index + 1;
    while (i < limit) {
      const ch = text[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === "`") { push("template", i + 1); frames.pop(); return; }
      if (ch === "$" && text[i + 1] === "{") {
        push("template", i + 2);
        frames.push({ type: "tpl", brace: 0 });
        regexAllowed = true;
        return;
      }
      i += 1;
    }
    push("template", limit);
    frames.pop();
    note("unterminated template literal", tokLine);
  };

  // In a .tsx file `<T,>(x) => x` and `<T extends U>(x) => x` are type parameter lists,
  // not markup: after a tag name JSX allows only an attribute, `/`, or `>`, never a
  // comma, an `extends` or an `=`. TypeScript draws the line in the same place, which is
  // why that lonely trailing comma is written at all. Without this test every generic
  // arrow in a .tsx file would swallow the rest of the file as markup.
  //
  // The second form is a type argument list on a call — `of<T>(seed)`. It only needs
  // deciding after `of`, the one word in REGEX_AFTER_WORD that can also name a method;
  // after `return`, `new` or `case` a JSX element is the likelier reading and wins.
  const typeParamsAhead = () => {
    const gap = (at) => {
      let j = at;
      while (j < limit && (isSpace(text.charCodeAt(j)) || isBreak(text.charCodeAt(j)))) j += 1;
      return j;
    };
    const word = (at) => {
      let j = at;
      while (j < limit && isIdPart(text.charCodeAt(j))) j += 1;
      return j;
    };
    let i = gap(index + 1);
    if (text.startsWith("const", i) && !isIdPart(text.charCodeAt(i + 5))) i = gap(i + 5);
    if (!isIdStart(text.charCodeAt(i))) return false;
    i = gap(word(i));
    if (text[i] === ",") return true;
    if (text[i] === "=" && text[i + 1] !== "=" && text[i + 1] !== ">") return true;
    if (text.startsWith("extends", i) && !isIdPart(text.charCodeAt(i + 7))) return true;
    return previous && previous.kind === "name" && !KEYWORDS.has(previous.value)
      && callAfterAngles();
  };

  // Everything a type argument may be written with. A `/`, `!`, `+` or `;` inside the
  // group means this was never a type, so the scan gives up rather than guess.
  const TYPE_ARG_CHARS = new Set([".", ",", "[", "]", "(", ")", "{", "}", "|", "&", "?",
    ":", "-", "'", '"', "=", ">", "<", "_", "$"]);
  const callAfterAngles = () => {
    let depth = 0;
    const stop = Math.min(limit, index + 400);
    for (let i = index; i < stop; i += 1) {
      const ch = text[i];
      const code = text.charCodeAt(i);
      if (isIdPart(code) || isSpace(code) || isBreak(code)) continue;
      if (ch === "<") { depth += 1; continue; }
      if (ch === ">") {
        depth -= 1;
        if (depth > 0) continue;
        return text[gapAt(i + 1)] === "(";
      }
      if (!TYPE_ARG_CHARS.has(ch)) return false;
    }
    return false;
  };
  const gapAt = (at) => {
    let j = at;
    while (j < limit && (isSpace(text.charCodeAt(j)) || isBreak(text.charCodeAt(j)))) j += 1;
    return j;
  };

  const jsxTag = () => {
    skipSpace();
    if (index >= limit) { frames.pop(); note("unterminated JSX tag", line); return; }
    begin();
    const ch = text[index];
    if (ch === "/" && text[index + 1] === ">") { push("punct", index + 2); frames.pop(); return; }
    if (ch === ">") {
      push("punct", index + 1);
      frames.pop();
      frames.push({ type: "jsx-children", brace: 0 });
      return;
    }
    if (ch === "{") { push("punct", index + 1); frames.push({ type: "jsx-expr", brace: 0 }); regexAllowed = true; return; }
    if (ch === '"' || ch === "'") { stringLiteral(ch); return; }
    if (isIdStart(text.charCodeAt(index))) {
      let i = index;
      while (i < limit && (isIdPart(text.charCodeAt(i)) || text[i] === "-" || text[i] === "." || text[i] === ":")) i += 1;
      push("jsx-name", i);
      return;
    }
    push("punct", index + 1);
  };

  // Prose between tags is text, not code. This is the reason JSX is worth lexing at
  // all: to a regular expression the apostrophe in `<p>don't</p>` opens a string and
  // silently eats the rest of the file.
  const jsxChildren = () => {
    if (index >= limit) { frames.pop(); note("unterminated JSX element", line); return; }
    begin();
    const ch = text[index];
    if (ch === "{") { push("punct", index + 1); frames.push({ type: "jsx-expr", brace: 0 }); regexAllowed = true; return; }
    if (ch === "<" && text[index + 1] === "/") {
      let i = index + 2;
      while (i < limit && text[i] !== ">") i += 1;
      push("jsx-close", Math.min(i + 1, limit));
      frames.pop();
      return;
    }
    if (ch === "<" && (isIdStart(text.charCodeAt(index + 1)) || text[index + 1] === ">")) {
      push("punct", index + 1);
      frames.push({ type: "jsx-tag", brace: 0 });
      return;
    }
    let i = index;
    while (i < limit && text[i] !== "{" && text[i] !== "<") i += 1;
    if (i === index) i += 1;
    push("jsx-text", i);
  };

  const punctuator = () => {
    for (const [width, table] of [[4, PUNCT_4], [3, PUNCT_3], [2, PUNCT_2]]) {
      const slice = text.slice(index, index + width);
      if (slice.length === width && table.has(slice)) { push("punct", index + width); return; }
    }
    push("punct", index + 1);
  };

  if (text.startsWith("#!")) {
    begin();
    let i = 2;
    while (i < limit && !isBreak(text.charCodeAt(i))) i += 1;
    push("comment", i);
  }

  let guard = 0;
  let extraClosers = 0;
  while (index < limit) {
    if ((guard += 1) > limit * 4 + 1000) { note("lexer gave up: the source does not tokenize", line); break; }
    const frame = frames[frames.length - 1];
    if (frame.type === "template") { templateChunk(); continue; }
    if (frame.type === "jsx-tag") { jsxTag(); continue; }
    if (frame.type === "jsx-children") { jsxChildren(); continue; }

    skipSpace();
    if (index >= limit) break;
    begin();
    const ch = text[index];
    const code = text.charCodeAt(index);

    if (ch === "/" && (text[index + 1] === "/" || text[index + 1] === "*")) { comment(); continue; }
    if (ch === "/" && regexAllowed) { regexLiteral(); continue; }
    if (ch === '"' || ch === "'") { stringLiteral(ch); continue; }
    if (ch === "`") { frames.push({ type: "template", brace: 0 }); continue; }
    if (isDigit(code) || (ch === "." && isDigit(text.charCodeAt(index + 1)))) { numberLiteral(); continue; }
    if (isIdStart(code) || (ch === "#" && isIdStart(text.charCodeAt(index + 1)))) {
      let i = index + 1;
      while (i < limit && isIdPart(text.charCodeAt(i))) i += 1;
      push("name", i);
      continue;
    }
    if (ch === "{") { frame.brace += 1; push("punct", index + 1); continue; }
    if (ch === "}") {
      if (frame.brace === 0 && frame.type === "tpl") { frames.pop(); continue; }
      if (frame.brace === 0 && frame.type === "jsx-expr") { push("punct", index + 1); frames.pop(); continue; }
      if (frame.brace === 0 && frames.length === 1) extraClosers += 1;
      frame.brace = Math.max(0, frame.brace - 1);
      push("punct", index + 1);
      continue;
    }
    if (jsx && ch === "<" && regexAllowed && !typeParamsAhead()
      && (isIdStart(text.charCodeAt(index + 1)) || text[index + 1] === ">")) {
      push("punct", index + 1);
      frames.push({ type: "jsx-tag", brace: 0 });
      continue;
    }
    punctuator();
  }

  begin();
  tokens.push({ kind: "eof", value: "", start: limit, end: limit, line, column: index - lineStart, nlBefore });
  for (const frame of frames.slice(1)) {
    if (frame.type === "code" || frame.type === "tpl" || frame.type === "jsx-expr") { note("unbalanced braces: a block is left open at end of file", line); break; }
  }
  if (frames[0].brace > 0) note(`unbalanced braces: ${frames[0].brace} block${frames[0].brace === 1 ? "" : "s"} left open at end of file`, line);
  if (extraClosers > 0) note(`unbalanced braces: ${extraClosers} closing brace${extraClosers === 1 ? "" : "s"} with nothing open`, line);
  return { tokens, problems, ok: problems.length === 0, jsx, length: limit };
}

// The file types this lexer claims. Everything else is somebody else's language and
// is reported as such rather than being lexed badly and quietly.
export const LEXABLE = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts"]);

export function isLexable(target) {
  const value = String(target ?? "").toLowerCase();
  const dot = value.lastIndexOf(".");
  return dot > -1 && LEXABLE.has(value.slice(dot));
}

// JSX is on for every extension that can hold it, which is all of them: plenty of
// React projects put JSX in a plain .js file. The `<` rule only fires where an
// expression may start, so a comparison is never mistaken for a tag.
export function tokensFor(source, target = "") {
  const value = String(target ?? "").toLowerCase();
  return tokenize(source, { jsx: !value.endsWith(".ts") && !value.endsWith(".mts") && !value.endsWith(".cts") });
}

// Only the tokens that can carry meaning: no comments, no prose, no end marker.
export function codeTokens(tokens) {
  return tokens.filter((token) => token.kind !== "comment" && token.kind !== "jsx-text" && token.kind !== "eof");
}

export default { tokenize, tokensFor, codeTokens, isLexable, isIdentifierName, KEYWORDS, LEXABLE };

