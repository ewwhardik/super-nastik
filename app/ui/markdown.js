// Markdown for text nobody vouched for.
//
// Everything this renders — model prose, file contents quoted back, tool output — is
// untrusted, so there is no HTML string anywhere in this file and no `innerHTML`. Blocks and
// spans are built as real nodes and all text goes in through `textContent`, which means a
// stray `<script>` in a file the agent read is a paragraph, not a script. That is also why
// raw HTML in the markdown is not honoured: there is no code path that could honour it.

const KEYWORDS = new Set([
  // The overlap between the languages this agent actually reads. A per-language grammar
  // would be a dependency, and the renderer is meant to have none.
  "async", "await", "break", "case", "catch", "class", "const", "continue", "def", "default",
  "defer", "delete", "do", "elif", "else", "enum", "esac", "export", "extends", "false", "fi",
  "final", "finally", "fn", "for", "from", "func", "function", "go", "if", "impl", "import",
  "in", "instanceof", "interface", "is", "lambda", "let", "match", "mod", "mut", "new", "nil",
  "none", "not", "null", "or", "package", "pass", "print", "private", "public", "pub", "raise",
  "return", "select", "self", "static", "struct", "super", "switch", "then", "this", "throw",
  "trait", "true", "try", "type", "typeof", "undefined", "use", "var", "void", "while", "with",
  "yield", "and", "as", "assert", "case", "constructor", "continue", "echo", "elseif", "end",
  "export", "extern", "global", "if", "local", "loop", "readonly", "ref", "set", "unset",
  "until", "using", "where",
]);

const NUMBER = /(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/y;
const WORD = /[A-Za-z_$][\w$]*/y;
const SAFE_LANG = /^[a-z0-9+#._-]{1,20}$/i;

// Languages where `#` opens a comment. Everywhere else `#` is left alone, because `#fff` in a
// stylesheet and `#field` in a class body are not comments and colouring them as such is worse
// than not colouring at all.
const HASH = new Set([
  "sh", "bash", "zsh", "fish", "shell", "console", "python", "py", "ruby", "rb", "yaml", "yml",
  "toml", "ini", "conf", "cfg", "dockerfile", "docker", "makefile", "make", "perl", "r", "nix",
  "gitignore", "env", "properties", "awk", "tcl", "elixir", "ex", "julia", "jl", "graphql",
]);

const el = (name) => document.createElement(name);

const lineEnd = (text, from) => {
  const at = text.indexOf("\n", from);
  return at === -1 ? text.length : at;
};

// An unterminated quote stops at the end of its line, so one typo in a snippet cannot colour
// everything after it as a string. Backticks are the exception: they really do span lines.
function stringEnd(text, from, quote) {
  for (let at = from + 1; at < text.length; at += 1) {
    const ch = text[at];
    if (ch === "\\") { at += 1; continue; }
    if (ch === quote) return at + 1;
    if (ch === "\n" && quote !== "`") return at;
  }
  return text.length;
}

/**
 * Colour a code snippet: comments, strings, numbers, keywords, and nothing else.
 *
 * @param {string} code The snippet, exactly as written.
 * @param {string} [lang] The word after the opening fence, if there was one.
 * @returns {DocumentFragment} Text nodes and four kinds of span.
 */
export function highlight(code, lang) {
  const out = document.createDocumentFragment();
  const name = String(lang || "").toLowerCase();
  const hash = !name || HASH.has(name);
  const slash = !name || !HASH.has(name);
  let plain = "";

  const flush = () => {
    if (!plain) return;
    out.appendChild(document.createTextNode(plain));
    plain = "";
  };
  const mark = (cls, text) => {
    flush();
    const span = el("span");
    span.className = cls;
    span.textContent = text;
    out.appendChild(span);
  };

  let at = 0;
  while (at < code.length) {
    const ch = code[at];
    if (slash && ch === "/" && code[at + 1] === "/") {
      const stop = lineEnd(code, at);
      mark("c", code.slice(at, stop));
      at = stop;
    } else if (slash && ch === "/" && code[at + 1] === "*") {
      const found = code.indexOf("*/", at + 2);
      const stop = found === -1 ? code.length : found + 2;
      mark("c", code.slice(at, stop));
      at = stop;
    } else if (hash && ch === "#") {
      const stop = lineEnd(code, at);
      mark("c", code.slice(at, stop));
      at = stop;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      const stop = stringEnd(code, at, ch);
      mark("s", code.slice(at, stop));
      at = stop;
    } else {
      at = scanWord(code, at, mark, (text) => { plain += text; });
    }
  }
  flush();
  return out;
}

// The uninteresting half of the scanner, kept apart so `highlight` stays readable: a number, a
// word that may be a keyword, or one character of nothing in particular.
function scanWord(code, at, mark, keep) {
  NUMBER.lastIndex = at;
  const num = NUMBER.exec(code);
  if (num) {
    mark("n", num[0]);
    return at + num[0].length;
  }
  WORD.lastIndex = at;
  const word = WORD.exec(code);
  if (word) {
    if (KEYWORDS.has(word[0])) mark("k", word[0]);
    else keep(word[0]);
    return at + word[0].length;
  }
  keep(code[at]);
  return at + 1;
}

// Inline markup, in one pass: code spans, strong, struck-through, emphasis, links, and bare
// URLs. `_underscores_` are deliberately not emphasis — snake_case identifiers are far more
// common in this product's output than italics are.
const INLINE = /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|~~([\s\S]+?)~~|\*(?!\s)([^*\n]*[^\s*])\*|\[([^\]\n]+)\]\(\s*([^)\s]+)\s*\)|(\bhttps?:\/\/[^\s<>()[\]"']+)/g;

// A newline inside a paragraph is kept as a line break. Markdown would fold it into a space,
// but the model writes short lines on purpose and folding them reads as one long smear.
function plainInto(into, text) {
  const parts = String(text).split("\n");
  parts.forEach((part, index) => {
    if (index) into.appendChild(el("br"));
    if (part) into.appendChild(document.createTextNode(part));
  });
}

// Only http and https become links. Anything else — file paths, `javascript:`, a scheme the
// window has no business opening — stays as the text it was.
function anchor(url, label) {
  if (!/^https?:\/\//i.test(url)) return document.createTextNode(label);
  const link = el("a");
  link.href = url;
  link.textContent = label;
  link.rel = "noreferrer noopener";
  link.dataset.external = "1";
  return link;
}

/**
 * Render one run of inline markup into an element.
 *
 * @param {string} text The source text.
 * @param {Element} into The element to append to.
 * @returns {Element} `into`, for chaining.
 */
export function renderInline(text, into) {
  const source = String(text);
  // A fresh scanner per call: this function recurses into itself for strong, emphasis and
  // struck-through runs, and a shared regex would have its `lastIndex` reset out from under the
  // outer loop — which is an infinite loop, not a wrong answer.
  const scan = new RegExp(INLINE.source, "g");
  let done = 0;
  let match;
  while ((match = scan.exec(source))) {
    if (match.index > done) plainInto(into, source.slice(done, match.index));
    if (match[2] !== undefined) {
      const code = el("code");
      code.textContent = match[2].replace(/^ (.*) $/, "$1");
      into.appendChild(code);
    } else if (match[3] !== undefined) {
      renderInline(match[3], into.appendChild(el("strong")));
    } else if (match[4] !== undefined) {
      renderInline(match[4], into.appendChild(el("del")));
    } else if (match[5] !== undefined) {
      renderInline(match[5], into.appendChild(el("em")));
    } else if (match[6] !== undefined) {
      into.appendChild(anchor(match[7], match[6]));
    } else if (match[8] !== undefined) {
      into.appendChild(anchor(match[8], match[8]));
    }
    done = match.index + match[0].length;
    // A zero-length match would spin forever; nothing in INLINE can match empty, but the
    // guard costs one comparison and the alternative is a hung window.
    if (match[0].length === 0) scan.lastIndex += 1;
  }
  if (done < source.length) plainInto(into, source.slice(done));
  return into;
}

const FENCE = /^\s*(```+|~~~+)\s*([^\s`]*)/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const RULE = /^\s*(?:[-*_]\s*){3,}$/;
const QUOTE = /^\s*>\s?/;
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const DIVIDER = /^\s*\|?[\s:|-]*-[\s:|-]*\|[\s:|-]*$/;
const BLANK = /^\s*$/;

const starts = (line) => FENCE.test(line) || HEADING.test(line) || RULE.test(line)
  || QUOTE.test(line) || ITEM.test(line) || BLANK.test(line);

// Nested lists are held on a stack keyed by indent, so a sub-list hangs off the item above it
// rather than restarting at the margin.
function readList(lines, start, into) {
  const stack = [];
  let at = start;
  while (at < lines.length) {
    const match = ITEM.exec(lines[at]);
    if (!match) {
      if (BLANK.test(lines[at]) && ITEM.test(lines[at + 1] || "")) { at += 1; continue; }
      break;
    }
    const indent = match[1].replace(/\t/g, "  ").length;
    const ordered = /\d/.test(match[2][0]);
    while (stack.length > 1 && indent < stack[stack.length - 1].indent) stack.pop();
    if (!stack.length || indent > stack[stack.length - 1].indent) {
      const list = el(ordered ? "ol" : "ul");
      const top = stack[stack.length - 1];
      (top ? top.list.lastElementChild || top.list : into).appendChild(list);
      stack.push({ indent, list });
    }
    renderInline(match[3], stack[stack.length - 1].list.appendChild(el("li")));
    at += 1;
  }
  return at;
}

const cellsOf = (line) => line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((cell) => cell.trim());

function readTable(lines, start, into) {
  const table = el("table");
  const headRow = table.appendChild(el("thead")).appendChild(el("tr"));
  for (const cell of cellsOf(lines[start])) renderInline(cell, headRow.appendChild(el("th")));
  const body = table.appendChild(el("tbody"));
  let at = start + 2;
  for (; at < lines.length && lines[at].includes("|") && !BLANK.test(lines[at]); at += 1) {
    const row = body.appendChild(el("tr"));
    for (const cell of cellsOf(lines[at])) renderInline(cell, row.appendChild(el("td")));
  }
  into.appendChild(table);
  return at;
}

function readFence(lines, start, into) {
  const opener = FENCE.exec(lines[start]);
  const lang = SAFE_LANG.test(opener[2]) ? opener[2] : "";
  const body = [];
  let at = start + 1;
  for (; at < lines.length; at += 1) {
    if (lines[at].trimStart().startsWith(opener[1][0].repeat(3))) { at += 1; break; }
    body.push(lines[at]);
  }
  const pre = el("pre");
  const code = pre.appendChild(el("code"));
  if (lang) {
    code.className = `lang-${lang.toLowerCase()}`;
    code.dataset.lang = lang;
  }
  code.appendChild(highlight(body.join("\n"), lang));
  into.appendChild(pre);
  return at;
}

/**
 * Render markdown into an element. The element is emptied first, so this is safe to call again
 * on the same node as more text streams in.
 *
 * @param {string} text The markdown source.
 * @param {Element} into The element to render into.
 * @returns {Element} `into`, for chaining.
 */
export function renderMarkdown(text, into) {
  into.replaceChildren();
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  let at = 0;
  while (at < lines.length) {
    const line = lines[at];
    if (BLANK.test(line)) { at += 1; continue; }
    if (FENCE.test(line)) { at = readFence(lines, at, into); continue; }
    if (RULE.test(line)) { into.appendChild(el("hr")); at += 1; continue; }
    const heading = HEADING.exec(line);
    if (heading) {
      renderInline(heading[2], into.appendChild(el(`h${Math.min(heading[1].length, 3)}`)));
      at += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (at < lines.length && QUOTE.test(lines[at])) quoted.push(lines[at++].replace(QUOTE, ""));
      renderMarkdown(quoted.join("\n"), into.appendChild(el("blockquote")));
      continue;
    }
    if (ITEM.test(line)) { at = readList(lines, at, into); continue; }
    if (line.includes("|") && DIVIDER.test(lines[at + 1] || "")) { at = readTable(lines, at, into); continue; }
    const paragraph = [];
    const tableNext = (index) => lines[index].includes("|") && DIVIDER.test(lines[index + 1] || "");
    while (at < lines.length && !starts(lines[at]) && !tableNext(at)) paragraph.push(lines[at++]);
    renderInline(paragraph.join("\n"), into.appendChild(el("p")));
  }
  return into;
}

export default { renderMarkdown, renderInline, highlight };
