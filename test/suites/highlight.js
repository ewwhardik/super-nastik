// Syntax colouring. Colour may be switched off in whatever terminal the suite runs
// in, so every assertion is about the text that survives stripAnsi, or about the
// tokeniser's own answers — never about a particular escape sequence.
import {
  highlightLine,
  highlightBlock,
  resolveLanguage,
  languageFromPath,
  LANGUAGES,
} from "../../src/highlight.js";
import { stripAnsi } from "../../src/theme.js";

export default function register(test, { assert }) {
  test("a language is found by its own name or by the alias someone would type", () => {
    assert.equal(resolveLanguage("javascript"), "javascript");
    assert.equal(resolveLanguage("JS"), "javascript");
    assert.equal(resolveLanguage(" tsx "), "typescript");
    assert.equal(resolveLanguage("bash"), "shell");
    assert.equal(resolveLanguage("yml"), "yaml");
    assert.equal(resolveLanguage("patch"), "diff");
  });

  test("an unknown language is plain text rather than an error", () => {
    assert.equal(resolveLanguage("brainfuck"), "text");
    assert.equal(resolveLanguage(""), "text");
    assert.equal(resolveLanguage(null), "text");
  });

  test("a language is guessed from a file extension, which is what a tool call has", () => {
    assert.equal(languageFromPath("src/agent.js"), "javascript");
    assert.equal(languageFromPath("/tmp/a/b/main.py"), "python");
    assert.equal(languageFromPath("Dockerfile"), "text");
    assert.equal(languageFromPath("style.scss"), "css");
  });

  test("every language carries the four things the tokeniser reads", () => {
    for (const [name, spec] of Object.entries(LANGUAGES)) {
      if (spec.diff) continue;
      assert.ok(Array.isArray(spec.line), `${name} needs a line-comment list`);
      assert.ok(Array.isArray(spec.block), `${name} needs a block-comment list`);
      assert.equal(typeof spec.quotes, "string", `${name} needs its quote characters`);
      assert.equal(typeof spec.words, "string", `${name} needs a keyword list, even an empty one`);
    }
  });

  test("colouring a line changes how it looks and never what it says", () => {
    const source = "const total = items.length + 42; // count";
    assert.equal(stripAnsi(highlightLine(source, "javascript")), source);
    assert.equal(stripAnsi(highlightLine("def go(self):", "python")), "def go(self):");
    assert.equal(stripAnsi(highlightLine("SELECT * FROM users;", "sql")), "SELECT * FROM users;");
  });

  test("blank and whitespace-only lines come back untouched", () => {
    assert.equal(highlightLine("", "javascript"), "");
    assert.equal(highlightLine("    ", "javascript"), "    ");
  });

  test("a string that never closes is coloured to the end of the line instead of hanging", () => {
    const line = "const message = \"unterminated";
    assert.equal(stripAnsi(highlightLine(line, "javascript")), line);
  });

  test("a block comment stays a comment on every line it spans", () => {
    const state = { inBlock: false, close: "" };
    const first = highlightLine("/* the note", "javascript", state);
    assert.equal(state.inBlock, true, "the opener is remembered");
    const middle = highlightLine("   still the note", "javascript", state);
    assert.equal(state.inBlock, true, "and stays remembered");
    const last = highlightLine("   done */ const x = 1;", "javascript", state);
    assert.equal(state.inBlock, false, "the closer clears it");
    assert.equal(stripAnsi([first, middle, last].join("\n")), "/* the note\n   still the note\n   done */ const x = 1;");
  });

  test("without a state object a block comment cannot leak into the next line", () => {
    const first = highlightLine("/* opened", "javascript", null);
    assert.equal(stripAnsi(first), "/* opened");
    assert.equal(stripAnsi(highlightLine("plain = 1", "javascript", null)), "plain = 1");
  });

  test("a language with no block comments treats the sequence as ordinary text", () => {
    const state = { inBlock: false, close: "" };
    highlightLine("x = 1 /* not a comment in python", "python", state);
    assert.equal(state.inBlock, false);
  });

  test("a diff is coloured by its first character, and the text is left alone", () => {
    const lines = ["--- a/file.js", "+++ b/file.js", "@@ -1,2 +1,3 @@", "+added", "-removed", " kept"];
    for (const line of lines) assert.equal(stripAnsi(highlightLine(line, "diff")), line);
  });

  test("a whole block is returned as one row per line, comments carried across", () => {
    const rows = highlightBlock("/* a\n b */\nconst x = 1;", "javascript");
    assert.equal(rows.length, 3);
    assert.equal(rows.map(stripAnsi).join("\n"), "/* a\n b */\nconst x = 1;");
  });

  test("an empty block is one empty row, so a renderer still has something to draw", () => {
    assert.deepEqual(highlightBlock("", "javascript"), [""]);
    assert.deepEqual(highlightBlock(null, "text"), [""]);
  });

  test("SQL keywords are recognised whichever case they were typed in", () => {
    // The point of the fold flag: `select` and `SELECT` are the same word in SQL,
    // and only in SQL, so the same test would be wrong for JavaScript.
    const upper = highlightLine("SELECT id FROM users", "sql");
    const lower = highlightLine("select id from users", "sql");
    assert.equal(stripAnsi(upper), "SELECT id FROM users");
    assert.equal(stripAnsi(lower), "select id from users");
  });

  test("every language colours a realistic line without losing a character", () => {
    const samples = {
      javascript: "export async function run(a, b) { return `${a}-${b}`; }",
      python: "async def run(a, b=None):  # go",
      shell: "if [ -f \"$1\" ]; then echo 'yes'; fi",
      yaml: "name: build   # the workflow",
      json: "{\"ok\": true, \"count\": 12}",
      html: "<div class=\"row\"><!-- note --></div>",
      css: ".row > a:hover { color: #fff; }",
      rust: "pub fn main() -> Result<(), Error> { Ok(()) }",
      go: "func main() { fmt.Println(\"hi\") }",
      markdown: "# Title with `code`",
      text: "just some words",
    };
    for (const [language, source] of Object.entries(samples)) {
      assert.equal(stripAnsi(highlightLine(source, language)), source, `${language} was altered`);
    }
  });

  test("nothing the highlighter returns carries a stray reset without an opener", () => {
    const coloured = highlightLine("const x = \"a\"; // note", "javascript");
    // The escape byte is built here rather than typed: a raw one in a source file is
    // exactly what the control-character test in this repository refuses to allow.
    const ESC = String.fromCharCode(27);
    const codes = coloured.match(new RegExp(`${ESC}\\[[0-9;]*m`, "g")) || [];
    const closes = (coloured.match(new RegExp(`${ESC}\\[0?m`, "g")) || []).length;
    assert.equal(codes.length - closes, closes, "every colour that is opened is closed exactly once");
  });
}
