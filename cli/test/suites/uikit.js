// Themes and the drawing primitives built on them. Colour may be off in the terminal
// running this suite, so the assertions are about structure and text, not escapes.
import {
  THEMES, THEME_NAMES, DEFAULT_THEME, setTheme, activeTheme, resolveThemeName,
  palette, t, glyph, stripAnsi, width, unicode,
} from "../../src/theme.js";
import { panel, progress, sparkline, tree, pills } from "../../src/ui.js";

const ROLES = [
  "bg", "surface", "surface2", "surface3", "border", "text", "muted", "faint",
  "accent", "accent2", "ok", "err", "info", "plum", "selBg", "selFg",
];

export default function register(test, { assert }) {
  // ─── the palettes ─────────────────────────────────────────────────────────────

  test("every theme defines every colour role, so no renderer can ask for a missing one", () => {
    for (const name of THEME_NAMES) {
      const theme = THEMES[name];
      assert.ok(theme.label && theme.about, `${name} needs a label and a description`);
      for (const role of ROLES) {
        const value = theme.raw[role];
        assert.ok(Array.isArray(value) && value.length === 3, `${name}.${role} needs three channels`);
        for (const channel of value) {
          assert.ok(Number.isInteger(channel) && channel >= 0 && channel <= 255, `${name}.${role} is out of range`);
        }
      }
    }
  });

  test("the default theme exists and is the retro palette the web app uses", () => {
    assert.ok(THEMES[DEFAULT_THEME], "the default has to be a real theme");
    assert.equal(THEMES[DEFAULT_THEME].dark, true);
  });

  test("one theme is light and one has no colour, because terminals differ", () => {
    assert.equal(THEMES.paper.dark, false);
    assert.equal(THEMES.mono.mono, true);
  });

  test("a theme is resolved by name, by light or dark, and never by throwing", () => {
    assert.equal(resolveThemeName("midnight"), "midnight");
    assert.equal(resolveThemeName(" EMBER "), "ember");
    assert.equal(resolveThemeName("light"), "paper");
    assert.equal(resolveThemeName("dark"), "midnight");
    assert.equal(resolveThemeName("nonsense"), DEFAULT_THEME);
  });

  test("switching a theme rewrites the shared palette in place rather than replacing it", () => {
    const before = palette;
    const applied = setTheme("matrix");
    assert.ok(THEME_NAMES.includes(applied), "an applied theme is always a real one");
    assert.equal(palette, before, "consumers hold this object by reference");
    for (const role of ROLES) {
      assert.match(palette[role], /^#[0-9a-f]{6}$/, `${role} is a hex colour for the HTML export`);
    }
    setTheme(DEFAULT_THEME);
  });

  test("the style functions survive a switch, because every module imported them once", () => {
    const style = t.accent;
    setTheme("ember");
    assert.equal(typeof t.accent, "function");
    assert.notEqual(t.accent, style, "the function is rebuilt");
    assert.equal(stripAnsi(t.accent("word")), "word", "and still only adds colour");
    setTheme(DEFAULT_THEME);
  });

  test("a pill and a tag read the same with colour or without", () => {
    assert.match(stripAnsi(t.pill("ask")), /ask/);
    assert.match(stripAnsi(t.tag("plan")), /plan/);
    assert.match(stripAnsi(t.headline("Super Nastik")), /Super Nastik/);
  });

  test("the glyph set is complete, and consistent with what the terminal can draw", () => {
    for (const key of ["bullet", "arrow", "check", "cross", "dot", "pipe", "barFull", "barEmpty", "sparks", "spinner"]) {
      assert.ok(glyph[key], `glyph.${key} is missing`);
    }
    assert.equal(glyph.sparks.length, 8, "a sparkline needs eight levels");
    assert.ok(glyph.spinner.length >= 4);
    if (!unicode) {
      assert.equal(width(glyph.bullet), 1, "the ASCII fallback is one column wide");
    }
  });

  // ─── the primitives ───────────────────────────────────────────────────────────

  test("a panel frames its content and shows its title and badge", () => {
    const text = stripAnsi(panel("hello\nthere", { title: "notes", badge: "2 items", limit: 40 }));
    const rows = text.split("\n");
    assert.match(rows[0], /notes/);
    assert.match(rows[0], /2 items/);
    assert.ok(rows.some((row) => row.includes("hello")));
    assert.ok(rows.some((row) => row.includes("there")));
    assert.ok(rows.every((row) => width(row) <= 40), "a panel keeps inside the width it was given");
  });

  test("a panel takes an array of lines as readily as a block of text", () => {
    const text = stripAnsi(panel(["one", "two"], { limit: 30 }));
    assert.ok(text.includes("one") && text.includes("two"));
  });

  test("a panel clips a line that is wider than the frame instead of overflowing it", () => {
    const text = stripAnsi(panel("word ".repeat(40).trim(), { limit: 30 }));
    for (const row of text.split("\n")) assert.ok(width(row) <= 30, `row too wide: ${row}`);
  });

  test("a progress bar fills in proportion and says what it is showing", () => {
    const filled = (row) => [...row].filter((char) => char === glyph.barFull).length;
    const empty = stripAnsi(progress(0, 100, { cells: 10 }));
    const half = stripAnsi(progress(50, 100, { cells: 10 }));
    const full = stripAnsi(progress(100, 100, { cells: 10 }));
    assert.match(empty, /0%/);
    assert.match(half, /50%/);
    assert.match(full, /100%/);
    assert.equal(filled(empty), 0);
    assert.equal(filled(half), 5);
    assert.equal(filled(full), 10);
  });

  test("a progress bar past its total is clamped rather than drawn off the end", () => {
    const over = stripAnsi(progress(200, 100, { cells: 8 }));
    assert.match(over, /100%/);
    assert.ok(width(over) < 40);
  });

  test("a progress bar with no total is a hundred per cent of nothing, not a crash", () => {
    assert.equal(typeof progress(0, 0), "string");
    assert.equal(typeof progress(5, undefined), "string");
  });

  test("a progress bar can carry its own label", () => {
    assert.match(stripAnsi(progress(3, 4, { label: "files" })), /files/);
  });

  test("a sparkline is one cell per value and keeps the shape of the numbers", () => {
    const line = stripAnsi(sparkline([1, 2, 3, 4, 5, 6, 7, 8]));
    assert.equal([...line].length, 8);
    assert.equal([...line][0], glyph.sparks[0], "the smallest value is the lowest mark");
    assert.equal([...line][7], glyph.sparks[glyph.sparks.length - 1], "and the largest is the highest");
  });

  test("a sparkline of one repeated value is flat, not a divide by zero", () => {
    const line = stripAnsi(sparkline([4, 4, 4]));
    assert.equal([...line].length, 3);
    assert.equal(new Set([...line]).size, 1);
  });

  test("a sparkline of nothing is nothing at all", () => {
    assert.equal(sparkline([]), "");
    assert.equal(sparkline(null), "");
  });

  test("a tree draws its branches and indents its children", () => {
    const rows = tree([
      { label: "src", children: ["agent.js", { label: "tools", children: ["files.js"] }] },
      { label: "README.md", note: "12 kB" },
    ]).map(stripAnsi);
    assert.ok(rows.some((row) => row.includes("src")));
    const child = rows.find((row) => row.includes("files.js"));
    const parent = rows.find((row) => row.includes("tools"));
    assert.ok(child, "a grandchild is drawn");
    assert.ok(child.indexOf("files.js") > parent.indexOf("tools"), "and is indented past its parent");
    assert.ok(rows.some((row) => row.includes("12 kB")), "a note is kept beside its label");
  });

  test("a tree marks its last child differently, which is what makes it readable", () => {
    const rows = tree(["one", "two"]).map(stripAnsi);
    assert.equal(rows.length, 2);
    // On a console without box drawing both elbows are "+", and that is the right
    // answer there — the shape is all the fallback has.
    if (unicode) assert.notEqual(rows[0][0], rows[1][0]);
  });

  test("an empty tree is no rows rather than an empty branch", () => {
    assert.deepEqual(tree([]), []);
    assert.deepEqual(tree(null), []);
  });

  test("pills leave out anything that has no value", () => {
    const text = stripAnsi(pills({ model: "qwen", mode: "ask", cost: "", turns: undefined }));
    assert.match(text, /model qwen/);
    assert.match(text, /mode ask/);
    assert.ok(!text.includes("cost"), "an empty value is not drawn as an empty pair");
    assert.ok(!text.includes("turns"));
  });

  test("the active theme reports its own name, which the status bar and About both show", () => {
    setTheme("paper");
    assert.equal(typeof activeTheme().name, "string");
    assert.ok(THEMES[activeTheme().name], "the reported name is a real theme");
    setTheme(DEFAULT_THEME);
  });
}
