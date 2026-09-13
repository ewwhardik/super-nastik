// The README, checked against the product it describes. Documentation is the one part
// of a codebase with no compiler and no runtime, so it rots quietly: a command lands
// and is never written up, a file is renamed and the layout still names the old one, a
// count in prose stays at the number it was true for. Every case here is a claim the
// README makes out loud, so a claim that stops being true fails a test instead of
// misleading someone reading it.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tools, GROUPS, LEAN_GROUPS, toolNames } from "../../src/tools/index.js";
import { EVENTS as HOOK_EVENTS } from "../../src/hooks.js";
import { ROLE_NAMES } from "../../src/team.js";
import { COMMANDS } from "../../src/repl.js";
import { SETTINGS, SETTING_GROUPS } from "../../src/config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const readme = () => fs.readFile(path.join(ROOT, "README.md"), "utf8");
const ideaDoc = () => fs.readFile(path.join(ROOT, "IDE.md"), "utf8");

// The README counts things in words, because a sentence reads better that way. These
// are all the numbers it currently spells out; a count outside this range would be
// written as digits anyway.
const WORDS = new Map([
  ["one", 1], ["two", 2], ["three", 3], ["four", 4], ["five", 5], ["six", 6],
  ["seven", 7], ["eight", 8], ["nine", 9], ["ten", 10], ["eleven", 11], ["twelve", 12],
  ["twenty", 20], ["thirty", 30], ["forty", 40], ["fifty", 50], ["sixty", 60],
  ["seventy", 70], ["eighty", 80], ["ninety", 90],
]);

// "thirty-seven" and "twenty" both, so a hyphenated count is read as one number.
function numberFromWords(text) {
  const parts = String(text ?? "").toLowerCase().trim().split(/[\s-]+/);
  let total = 0;
  for (const part of parts) {
    if (!WORDS.has(part)) return null;
    total += WORDS.get(part);
  }
  return total || null;
}

export default function register(test, { assert }) {
  // The IDE note is the one document that makes promises about *other* files: it says
  // which of them are headless enough to travel to a second front end, and which are
  // terminal-only. A rename would turn either list into a lie, so both are checked
  // against what is actually in src/.
  //
  // It also carries the two claims the whole desktop plan rests on: that the app is a
  // decision rather than a sketch, and that nothing is hosted. The second one is a promise
  // to users about what this product costs and what leaves their machine, so it is held in
  // place by a test rather than by whoever edits the file next.
  test("the IDE note names only files that exist, and is honest about which travel", async () => {
    const text = await ideaDoc().catch(() => null);
    if (!text) return;
    const claimed = [...text.matchAll(/`([a-z][a-z0-9-]*\.js)`/g)].map((match) => match[1]);
    assert.ok(claimed.length > 20, "the IDE note should still be reasoning about specific files");
    const present = new Set(await fs.readdir(path.join(ROOT, "src")));
    const gone = [...new Set(claimed)].filter((name) => !present.has(name));
    assert.deepEqual(gone, [], `IDE.md names files that are not in src/: ${gone.join(", ")}`);

    // The terminal files are the ones the note says do not travel. If one of them ever
    // becomes headless the note is wrong, and if one is renamed the list is wrong.
    for (const name of ["ui.js", "screen.js", "palette.js", "compose.js", "vim.js"]) {
      assert.ok(text.includes(`\`${name}\``), `IDE.md no longer accounts for ${name}`);
    }
    assert.match(text, /Decided, not ideation/, "the IDE note has to say plainly that the shape is settled");
    assert.match(text, /Hosting cost of this product: zero/, "the note must keep stating that nothing is hosted");
    assert.match(text, /Nastik AI/, "the IDE note describes the product and has to attribute it");
    assert.match(text, /no network in the picture at all/, "the IDE note has to keep the protocol local");
  });

  test("the README sends a reader to the IDE note", async () => {
    const text = await readme();
    const hasIde = await fs.access(path.join(ROOT, "IDE.md")).then(() => true, () => false);
    if (!hasIde) return;
    assert.ok(text.includes("IDE.md"), "a design note nobody is pointed at is a note nobody reads");
  });

  test("every command the product offers is written up in the README", async () => {
    // A command in the completer but not in the table is one a user only finds by
    // accident, which is the same as not having shipped it.
    const text = await readme();
    const missing = COMMANDS
      .map((command) => command.name.split(" ")[0])
      .filter((name) => !new RegExp(`\\|\\s*\`${name}\\b`).test(text));
    assert.deepEqual(missing, [], `these commands have no row in the Commands table: ${missing.join(", ")}`);
  });

  test("the README does not offer a command that no longer exists", async () => {
    const text = await readme();
    const real = new Set(COMMANDS.map((command) => command.name.split(" ")[0]));
    const documented = [...text.matchAll(/^\|\s*`(\/[a-z]+)/gm)].map((match) => match[1]);
    const stale = [...new Set(documented)].filter((name) => !real.has(name));
    assert.deepEqual(stale, [], `the README documents commands the product does not have: ${stale.join(", ")}`);
  });

  test("the tool and group counts in the prose are the counts in the registry", async () => {
    const text = await readme();
    const claim = text.match(/([A-Za-z-]+) tools in ([a-z-]+) groups/);
    assert.ok(claim, "the README should still say how many tools there are");
    const staticGroups = new Set(tools.map((tool) => tool.group));
    assert.equal(numberFromWords(claim[1]), tools.length, `the README says ${claim[1]} tools; there are ${tools.length}`);
    assert.equal(numberFromWords(claim[2]), staticGroups.size, `the README says ${claim[2]} groups; there are ${staticGroups.size}`);
    // Every group with a tool in it must be one the registry describes, or /tools would
    // print a heading with no explanation under it.
    for (const group of staticGroups) {
      assert.ok(GROUPS.some((entry) => entry.name === group), `${group} has tools but no entry in GROUPS`);
    }
    // The count above is spelled in words, which is the house style, and that is also what
    // keeps it to one place: a second copy written in digits sat in the layout block for a
    // release and went stale, because the check above cannot see a number it cannot read.
    // The rule is narrow on purpose — the layout's job is to name files, so a count in it is
    // a second source of truth, while a number inside a screenshot of the status bar is an
    // illustration of one session and is nobody's claim about the registry.
    const layout = text.slice(text.indexOf("### Layout"));
    const digits = [...layout.matchAll(/(\d+) tools\b/g)].map((match) => match[1]);
    assert.deepEqual(digits, [], `the layout block should name files, not count tools: found ${digits.join(", ")}`);
  });

  test("every tool has a row of its own, with the risk it actually carries", async () => {
    const text = await readme();
    for (const tool of tools) {
      const row = text.match(new RegExp(`^\\|\\s*\`${tool.name}\`\\s*\\|\\s*(\\w+)\\s*\\|`, "m"));
      assert.ok(row, `${tool.name} has no row in the tool tables`);
      assert.equal(row[1], tool.risk, `${tool.name} is ${tool.risk}, but the README calls it ${row[1]}`);
    }
  });

  test("the size of the lean tool set is the number the README promises", async () => {
    const text = await readme();
    const claim = text.match(/`\/lean` narrows[\s\S]{0,160}?— ([a-z-]+) tools —/);
    assert.ok(claim, "the README should still say how much /lean leaves");
    assert.equal(numberFromWords(claim[1]), toolNames({ groups: LEAN_GROUPS }).length);
  });

  test("every hook event is named in the README, and no invented one is", async () => {
    const text = await readme();
    const section = text.slice(text.indexOf("## Hooks"));
    for (const event of HOOK_EVENTS) {
      assert.ok(section.includes(`\`${event}\``), `the hook event ${event} is not documented`);
    }
    const claim = section.match(/The ([a-z-]+) events are/);
    assert.ok(claim, "the README should still count the events it lists");
    assert.equal(numberFromWords(claim[1]), HOOK_EVENTS.length);
  });

  test("every team role has a row saying what it is for", async () => {
    const text = await readme();
    for (const role of ROLE_NAMES) {
      assert.ok(new RegExp(`^\\|\\s*\`${role}\``, "m").test(text), `the ${role} role is not documented`);
    }
  });

  test("the layout names every source file, and names no file that is gone", async () => {
    // This is the case that catches a rename: the layout is the only place in the
    // README that claims a path exists on disk.
    const text = await readme();
    const layout = text.slice(text.indexOf("### Layout"));
    const walk = async (dir, prefix = "") => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const found = [];
      for (const entry of entries) {
        if (entry.isDirectory()) found.push(...await walk(path.join(dir, entry.name), `${prefix}${entry.name}/`));
        else if (entry.name.endsWith(".js")) found.push(`${prefix}${entry.name}`);
      }
      return found;
    };
    const files = await walk(path.join(ROOT, "src"));
    const missing = files.filter((file) => !layout.includes(path.posix.basename(file)));
    assert.deepEqual(missing, [], `the layout does not mention: ${missing.join(", ")}`);

    const names = new Set(files.map((file) => path.posix.basename(file)));
    // Only the src/ part of the block: the test/ entries below it are real files too,
    // but they are not what this case is about.
    const sourceBlock = layout.slice(layout.indexOf("  src/"), layout.indexOf("  test/"));
    const listed = [...sourceBlock.matchAll(/^\s{4,6}([a-z][a-z0-9-]*\.js)\s{2,}/gm)].map((match) => match[1]);
    const gone = [...new Set(listed)].filter((name) => !names.has(name));
    assert.deepEqual(gone, [], `the layout names files that are not in src/: ${gone.join(", ")}`);
  });

  test("the settings count in the prose is the number in the schema", async () => {
    const text = await readme();
    const claim = text.match(/([A-Za-z-]+) settings, in ([a-z-]+) groups/);
    assert.ok(claim, "the README should still say how many settings there are");
    assert.equal(numberFromWords(claim[1]), SETTINGS.length, `the README says ${claim[1]} settings; there are ${SETTINGS.length}`);
    assert.equal(numberFromWords(claim[2]), SETTING_GROUPS.length, `the README says ${claim[2]} groups; there are ${SETTING_GROUPS.length}`);
    // A group with no setting in it would print an empty heading in /config.
    for (const group of SETTING_GROUPS) {
      assert.ok(SETTINGS.some((item) => item.group === group), `the ${group} group has no settings in it`);
      assert.ok(text.includes(group), `the ${group} group is not named in the README`);
    }
  });

  test("every setting the app offers is one the README could send you looking for", async () => {
    // Not a row each — that would be a second copy of the schema — but in the two
    // sections that are about settings, a name in backticks has to be a real key.
    const text = await readme();
    const between = (from, to) => {
      const start = text.indexOf(from);
      const end = text.indexOf(to, start + 1);
      assert.ok(start !== -1 && end > start, `the README no longer has a section from "${from}" to "${to}"`);
      return text.slice(start, end);
    };
    const sections = between("## Settings, in the app", "## Themes") + between("## Configuration", "### What lives in");
    const keys = new Set(SETTINGS.map((item) => item.key));
    const named = [...sections.matchAll(/`([a-z][A-Za-z0-9]{3,})`/g)].map((match) => match[1]);
    const camel = [...new Set(named)].filter((name) => /[a-z][A-Z]/.test(name));
    assert.ok(camel.length >= 8, `these sections should still name settings by key, found ${camel.join(", ")}`);
    const unknown = camel.filter((name) => !keys.has(name));
    assert.deepEqual(unknown, [], `the README names settings that do not exist: ${unknown.join(", ")}`);
  });

  test("the README attributes the product and states its licence", async () => {
    const text = await readme();
    assert.match(text, /Nastik AI/, "the product is built by Nastik AI and the README has to say so");
    assert.match(text, /\bApache-2\.0\b/);
  });
}
