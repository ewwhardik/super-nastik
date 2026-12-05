// Syntax colouring for a fenced code block, one line at a time.
//
// A real parser is out of proportion here: the job is to make a diff or a snippet
// readable in a terminal, not to build an editor. So this is a small tokeniser that
// works a line at a time — comments, strings, numbers, keywords, types and
// punctuation — which is exactly the granularity the transcript renders at. A string
// that spans lines is coloured as far as the line goes and no further, and the
// comment says so rather than pretending otherwise.
import { t } from "./theme.js";

// Keywords worth colouring, by family. Sharing one set across the C-like languages
// costs a keyword being highlighted in a language that does not have it, which is a
// far smaller error than a language having no colouring at all.
const JS_WORDS = "await async break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of private protected public readonly return set static super switch this throw true try typeof undefined var void while with yield satisfies as keyof infer";
const PY_WORDS = "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case";
const SH_WORDS = "if then else elif fi for while until do done case esac function in select time coproc return exit local export readonly declare set unset source alias echo cd";
const RUST_WORDS = "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while";
const GO_WORDS = "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false";
const SQL_WORDS = "select from where insert into values update set delete create table alter drop index view join left right inner outer on group by order having limit offset union all as distinct and or not null primary key foreign references default cascade returning with";

const CLIKE = { line: ["//"], block: [["/*", "*/"]], quotes: "'\"`", words: JS_WORDS };

export const LANGUAGES = {
  javascript: CLIKE,
  typescript: CLIKE,
  java: CLIKE,
  c: CLIKE,
  cpp: CLIKE,
  csharp: CLIKE,
  go: { ...CLIKE, words: GO_WORDS },
  rust: { ...CLIKE, words: RUST_WORDS },
  swift: CLIKE,
  kotlin: CLIKE,
  php: { line: ["//", "#"], block: [["/*", "*/"]], quotes: "'\"", words: JS_WORDS },
  python: { line: ["#"], block: [], quotes: "'\"", words: PY_WORDS },
  ruby: { line: ["#"], block: [], quotes: "'\"", words: PY_WORDS },
  shell: { line: ["#"], block: [], quotes: "'\"", words: SH_WORDS },
  yaml: { line: ["#"], block: [], quotes: "'\"", words: "true false null yes no on off" },
  toml: { line: ["#"], block: [], quotes: "'\"", words: "true false" },
  ini: { line: [";", "#"], block: [], quotes: "'\"", words: "true false" },
  sql: { line: ["--"], block: [["/*", "*/"]], quotes: "'\"", words: SQL_WORDS, fold: true },
  json: { line: [], block: [], quotes: "\"", words: "true false null" },
  html: { line: [], block: [["<!--", "-->"]], quotes: "'\"", words: "" },
  css: { line: [], block: [["/*", "*/"]], quotes: "'\"", words: "" },
  diff: { diff: true },
  markdown: { line: [], block: [], quotes: "`", words: "" },
  text: { line: [], block: [], quotes: "", words: "" },
};

const ALIASES = new Map([
  ["js", "javascript"], ["jsx", "javascript"], ["mjs", "javascript"], ["cjs", "javascript"], ["node", "javascript"],
  ["ts", "typescript"], ["tsx", "typescript"],
  ["py", "python"], ["python3", "python"],
  ["sh", "shell"], ["bash", "shell"], ["zsh", "shell"], ["console", "shell"], ["shell-session", "shell"], ["ps1", "shell"], ["powershell", "shell"],
  ["yml", "yaml"], ["jsonc", "json"], ["json5", "json"],
  ["c++", "cpp"], ["cc", "cpp"], ["h", "cpp"], ["hpp", "cpp"], ["cs", "csharp"],
  ["rs", "rust"], ["golang", "go"], ["rb", "ruby"], ["kt", "kotlin"],
  ["htm", "html"], ["xml", "html"], ["svg", "html"], ["vue", "html"],
  ["scss", "css"], ["less", "css"], ["postgres", "sql"], ["postgresql", "sql"], ["mysql", "sql"], ["sqlite", "sql"],
  ["md", "markdown"], ["patch", "diff"], ["plain", "text"], ["txt", "text"], ["", "text"],
]);

export function resolveLanguage(name) {
  const key = String(name ?? "").trim().toLowerCase();
  if (LANGUAGES[key]) return key;
  return ALIASES.get(key) || "text";
}

export function languageFromPath(target) {
  const match = /\.([A-Za-z0-9+]+)$/.exec(String(target ?? ""));
  return resolveLanguage(match ? match[1] : "");
}
const wordSets = new Map();
function wordsFor(spec) {
  if (!spec.words) return null;
  if (!wordSets.has(spec.words)) wordSets.set(spec.words, new Set(spec.words.split(/\s+/).filter(Boolean)));
  return wordSets.get(spec.words);
}

// A diff hunk is coloured by its first character and nothing else, which is both what
// a reader expects and the only reading that is always right.
function highlightDiff(line) {
  if (/^(\+\+\+|---)/.test(line)) return t.bold(t.accent(line));
  if (line.startsWith("@@")) return t.info(line);
  if (line.startsWith("+")) return t.addLine(line);
  if (line.startsWith("-")) return t.delLine(line);
  return t.muted(line);
}

// One line, coloured. `state` carries whether the previous line ended inside a block
// comment, so a multi-line /* */ stays grey the whole way down; pass the same object
// back in for each line of one block and the block keeps its colour.
export function highlightLine(line, language = "text", state = null) {
  const source = String(line ?? "");
  const spec = LANGUAGES[resolveLanguage(language)] || LANGUAGES.text;
  if (spec.diff) return highlightDiff(source);
  if (!source.trim()) return source;

  const words = wordsFor(spec);
  const quotes = spec.quotes || "";
  let out = "";
  let index = 0;

  if (state?.inBlock) {
    const close = state.close || "*/";
    const at = source.indexOf(close);
    if (at < 0) return t.faint(source);
    out += t.faint(source.slice(0, at + close.length));
    index = at + close.length;
    state.inBlock = false;
  }

  while (index < source.length) {
    const rest = source.slice(index);

    const lineComment = (spec.line || []).find((mark) => rest.startsWith(mark));
    if (lineComment) { out += t.faint(rest); break; }

    const block = (spec.block || []).find(([open]) => rest.startsWith(open));
    if (block) {
      const end = rest.indexOf(block[1], block[0].length);
      if (end < 0) {
        if (state) { state.inBlock = true; state.close = block[1]; }
        out += t.faint(rest);
        break;
      }
      out += t.faint(rest.slice(0, end + block[1].length));
      index += end + block[1].length;
      continue;
    }

    const char = rest[0];
    if (quotes.includes(char)) {
      let cursor = 1;
      while (cursor < rest.length) {
        if (rest[cursor] === "\\") { cursor += 2; continue; }
        if (rest[cursor] === char) { cursor += 1; break; }
        cursor += 1;
      }
      out += t.ok(rest.slice(0, cursor));
      index += cursor;
      continue;
    }
    const number = /^0[xXbBoO][0-9a-fA-F_]+|^\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
    if (number) {
      out += t.plum(number[0]);
      index += number[0].length;
      continue;
    }

    const word = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
    if (word) {
      const token = word[0];
      const lookup = spec.fold ? token.toLowerCase() : token;
      if (words?.has(lookup)) out += t.accent(token);
      // A capitalised word in a C-like language is nearly always a type or a class,
      // and colouring it is the cheapest structure a reader gets for free.
      else if (/^[A-Z]/.test(token) && words) out += t.info(token);
      // A word followed by an opening bracket is being called.
      else if (rest[token.length] === "(") out += t.accent2(token);
      else out += t.text(token);
      index += token.length;
      continue;
    }

    const punctuation = /^[^A-Za-z0-9_$\s]+/.exec(rest);
    if (punctuation) {
      out += t.muted(punctuation[0]);
      index += punctuation[0].length;
      continue;
    }

    const space = /^\s+/.exec(rest);
    out += space ? space[0] : rest[0];
    index += space ? space[0].length : 1;
  }
  return out;
}

// A whole block at once, which is what a caller usually has.
export function highlightBlock(text, language = "text") {
  const state = { inBlock: false, close: "" };
  return String(text ?? "")
    .split("\n")
    .map((line) => highlightLine(line, language, state));
}

export default { highlightLine, highlightBlock, resolveLanguage, languageFromPath, LANGUAGES };
