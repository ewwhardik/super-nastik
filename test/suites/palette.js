// The palette: the scoring, the ranking, and the picker as a state machine. Nothing here
// touches a terminal, which is the whole point of keeping palette.js pure — a keystroke goes
// in, rows of text come out, and the assertions are about the text that survives stripAnsi.
import {
  DEFAULT_ROWS, MIN_ROWS, MAX_ROWS, MAX_QUERY, MAX_SHOWN,
  SCORE_MATCH, SCORE_RUN, SCORE_START, SCORE_BOUNDARY, PENALTY_HINT,
  fuzzyMatch, fuzzyTerms, fuzzyRank, entryFrom, entriesFrom, markLabel,
  PICKERS, PICKER_KINDS, commandEntries, fileEntries, createPicker,
} from "../../src/palette.js";
import { stripAnsi } from "../../src/theme.js";

const plain = (lines) => lines.map((line) => stripAnsi(line));
const labels = (picker) => picker.shown.map((entry) => entry.label);

const COMMANDS = [
  { name: "/model [name]", hint: "choose the model for this session" },
  { name: "/skills", hint: "list the playbooks in this project" },
  { name: "/set <key> <value>", hint: "change one setting" },
  { name: "/cost", hint: "what this session has spent" },
  { name: "/sessions", hint: "reopen an earlier session" },
];

export default function register(test, { assert }) {
  // ─── scoring one candidate ────────────────────────────────────────────────────

  test("a query that is not in the candidate at all scores nothing rather than a little", () => {
    assert.equal(fuzzyMatch("zq", "skills"), null);
    assert.equal(fuzzyMatch("skillset", "skills"), null, "a longer query cannot fit a shorter label");
    assert.equal(fuzzyMatch("ab", ""), null);
  });

  test("an empty query matches everything with no marked characters", () => {
    assert.deepEqual(fuzzyMatch("", "skills"), { score: 0, positions: [] });
    assert.deepEqual(fuzzyMatch("   ", "skills"), { score: 0, positions: [] });
  });

  test("the marked positions are the characters the query actually landed on", () => {
    assert.deepEqual(fuzzyMatch("sk", "skills").positions, [0, 1]);
    assert.deepEqual(fuzzyMatch("ru", "src/run.js").positions, [4, 5]);
    assert.deepEqual(fuzzyMatch("agt", "agent.js").positions, [0, 1, 4]);
  });

  test("a run of adjacent characters beats the same characters spread out", () => {
    const together = fuzzyMatch("set", "settings").score;
    const apart = fuzzyMatch("set", "sxeytings").score;
    assert.ok(together > apart, `${together} should beat ${apart}`);
  });

  test("a match at the start of a word beats the same match in the middle of one", () => {
    const boundary = fuzzyMatch("run", "src/run.js").score;
    const middle = fuzzyMatch("run", "overruns.js").score;
    assert.ok(boundary > middle, `${boundary} should beat ${middle}`);
    assert.equal(fuzzyMatch("s", "skills").score, SCORE_MATCH + SCORE_START);
    assert.equal(fuzzyMatch("r", "src/run.js").score, SCORE_MATCH + SCORE_BOUNDARY - 4);
  });

  test("a capital inside camelCase counts as the start of a word", () => {
    const camel = fuzzyMatch("mr", "maxRounds").score;
    const inner = fuzzyMatch("mo", "maxRounds").score;
    assert.ok(camel > inner, `${camel} should beat ${inner}`);
  });

  test("the score is the run bonus where a run happens, and nothing is invented", () => {
    // "sk" on "skills": both characters match, the first starts the label, the second
    // carries on from it, so the total is two matches, one start bonus and one run.
    assert.equal(fuzzyMatch("sk", "skills").score, SCORE_MATCH * 2 + SCORE_START + SCORE_RUN);
  });

  test("a very long candidate is only read as far as it is worth reading", () => {
    const long = `${"x".repeat(400)}needle`;
    assert.equal(fuzzyMatch("needle", long), null, "past the cut-off there is nothing to find");
    assert.ok(fuzzyMatch("x", long));
  });

  // ─── several words at once ────────────────────────────────────────────────────

  test("every word in the query has to be in there, and the marks are the union", () => {
    const found = fuzzyTerms("co set", "/set <key> <value> command");
    assert.ok(found, "both words are present");
    assert.ok(found.positions.length >= 4);
    assert.equal(fuzzyTerms("co zzz", "/set command"), null, "one missing word is a miss");
    assert.deepEqual(fuzzyTerms("", "anything"), { score: 0, positions: [] });
  });

  test("two words score more than one, because more of the query was accounted for", () => {
    const one = fuzzyTerms("set", "/set command").score;
    const two = fuzzyTerms("set com", "/set command").score;
    assert.ok(two > one, `${two} should beat ${one}`);
  });

  // ─── rows in, entries out ─────────────────────────────────────────────────────

  test("a row can be a plain string, an object, or nothing at all", () => {
    assert.deepEqual(entryFrom("  src/agent.js  "), {
      id: "src/agent.js", label: "src/agent.js", hint: "", group: "", value: "  src/agent.js  ",
    });
    assert.equal(entryFrom(null), null);
    assert.equal(entryFrom(""), null);
    assert.equal(entryFrom(42), null);
    assert.equal(entryFrom({ hint: "no label here" }), null);
    const entry = entryFrom({ name: "opus", help: "the big one", value: "claude-opus" }, { group: "model" });
    assert.equal(entry.label, "opus");
    assert.equal(entry.hint, "the big one");
    assert.equal(entry.group, "model");
    assert.equal(entry.value, "claude-opus");
  });

  test("a label spread over several lines is collapsed onto one", () => {
    assert.equal(entryFrom({ label: "one\n  two\tthree " }).label, "one two three");
  });

  test("the rows that cannot be used are dropped rather than carried as holes", () => {
    const list = entriesFrom(["a", null, { label: "" }, { label: "b" }, 7], { group: "file" });
    assert.deepEqual(list.map((entry) => entry.label), ["a", "b"]);
    assert.equal(list[0].group, "file");
    assert.deepEqual(entriesFrom(null), []);
  });

  // ─── the order of the list ────────────────────────────────────────────────────

  test("an empty query keeps the order it was given, because that order was chosen", () => {
    const list = entriesFrom(["zebra", "apple", "mango"]);
    assert.deepEqual(fuzzyRank(list, "").map((entry) => entry.label), ["zebra", "apple", "mango"]);
    assert.deepEqual(fuzzyRank(list, "  ").map((entry) => entry.label), ["zebra", "apple", "mango"]);
  });

  test("a match on the label beats a match on the hint, however good the hint match is", () => {
    const list = entriesFrom([
      { label: "/cost", hint: "spending" },
      { label: "/spend", hint: "nothing to do with it" },
    ]);
    const found = fuzzyRank(list, "spend");
    assert.equal(found[0].label, "/spend");
    assert.equal(found[0].where, "label");
    assert.equal(found[1].where, "hint");
    assert.ok(found[1].score < found[0].score);
    assert.deepEqual(found[1].positions, [], "a hint match marks nothing on the label");
  });

  test("the hint penalty is taken off the hint score and not off the label score", () => {
    const only = entriesFrom([{ label: "/cost", hint: "spending" }]);
    const onHint = fuzzyRank(only, "spending")[0];
    assert.equal(onHint.score, fuzzyTerms("spending", "spending").score - PENALTY_HINT);
  });

  test("a match on the group is as good as a match on the hint, so a family can be found", () => {
    const list = entriesFrom([{ label: "opus", hint: "" }], { group: "model" });
    const found = fuzzyRank(list, "model");
    assert.equal(found.length, 1);
    assert.equal(found[0].where, "hint");
  });

  test("ties are broken the same way every time: shorter label, then alphabetical", () => {
    const list = entriesFrom(["set", "sets", "seta"]);
    assert.deepEqual(fuzzyRank(list, "set").map((entry) => entry.label), ["set", "seta", "sets"]);
    assert.deepEqual(fuzzyRank(entriesFrom(["sets", "seta"]), "set").map((entry) => entry.label), ["seta", "sets"]);
  });

  test("a long list is only ranked as far as the caller asked for", () => {
    const list = entriesFrom(Array.from({ length: 500 }, (unused, index) => `file-${index}.js`));
    assert.equal(fuzzyRank(list, "file").length, MAX_SHOWN);
    assert.equal(fuzzyRank(list, "").length, MAX_SHOWN);
    assert.equal(fuzzyRank(list, "file", { limit: 5 }).length, 5);
    assert.equal(fuzzyRank(list, "file", { limit: 0 }).length, 500, "no limit means the whole list");
  });

  // ─── the marked label ─────────────────────────────────────────────────────────

  test("marking a label changes how it looks and never what it says", () => {
    assert.equal(stripAnsi(markLabel("skills", [0, 1])), "skills");
    assert.equal(stripAnsi(markLabel("skills", [])), "skills");
    assert.equal(stripAnsi(markLabel("skills", [0, 1], { active: true })), "skills");
    assert.equal(stripAnsi(markLabel("", [0])), "");
    assert.equal(stripAnsi(markLabel(null, [])), "");
  });

  test("a position past the end of the label is ignored rather than breaking the row", () => {
    assert.equal(stripAnsi(markLabel("ab", [0, 9])), "ab");
  });

  // ─── the commands, as rows ────────────────────────────────────────────────────

  test("a command row shows its whole signature but hands back only the command", () => {
    const list = commandEntries(COMMANDS);
    assert.equal(list.length, 5);
    assert.equal(list[0].label, "/model [name]");
    assert.equal(list[0].value, "/model", "the arguments are for reading, not for typing back");
    assert.equal(list[0].id, "/model");
    assert.equal(list[0].group, "command");
    assert.deepEqual(commandEntries([null, { name: "" }, "  "]), []);
    assert.deepEqual(commandEntries(null), []);
  });

  test("a command is found by its name, its help, or the fact that it is a command", () => {
    const list = commandEntries(COMMANDS);
    assert.equal(fuzzyRank(list, "sk")[0].label, "/skills");
    assert.equal(fuzzyRank(list, "playbook")[0].label, "/skills");
    assert.equal(fuzzyRank(list, "command").length, 5);
  });

  // ─── the files, as rows ───────────────────────────────────────────────────────

  test("a file row is the path someone would type, with its size as the hint", () => {
    const list = fileEntries([
      { rel: "src/agent.js", abs: "/w/src/agent.js", size: 40_960 },
      { rel: "notes.md", abs: "/w/notes.md", size: 12 },
      { rel: "big.bin", abs: "/w/big.bin", size: 8_500_000 },
      "typed/by/hand.txt",
      null,
      { rel: "" },
    ]);
    assert.deepEqual(list.map((entry) => entry.label), ["src/agent.js", "notes.md", "big.bin", "typed/by/hand.txt"]);
    assert.deepEqual(list.map((entry) => entry.hint), ["40 kB", "12 B", "8.1 MB", ""]);
    assert.equal(list[0].value, "src/agent.js");
    assert.equal(list[0].id, "/w/src/agent.js");
    assert.deepEqual(fileEntries(null), []);
  });

  // ─── the six lists ────────────────────────────────────────────────────────────

  test("every picker has a title, a placeholder and something to say when nothing matches", () => {
    assert.deepEqual(PICKER_KINDS, ["command", "file", "model", "skill", "session", "theme"]);
    for (const kind of PICKER_KINDS) {
      const shape = PICKERS[kind];
      assert.ok(shape.title && shape.placeholder && shape.empty, `${kind} is missing a word`);
      assert.ok(/\.$/.test(shape.empty), `${kind}'s empty line should be a sentence`);
    }
  });

  test("an unknown kind falls back to the commands rather than opening a blank list", () => {
    const picker = createPicker({ kind: "nonsense", items: ["a"] });
    assert.equal(picker.title, PICKERS.command.title);
    assert.equal(picker.placeholder, PICKERS.command.placeholder);
  });

  // ─── the picker as a state machine ────────────────────────────────────────────

  test("a new picker shows everything it was given, with the first row under the cursor", () => {
    const picker = createPicker({ items: commandEntries(COMMANDS) });
    assert.equal(picker.total, 5);
    assert.equal(picker.count, 5);
    assert.equal(picker.index, 0);
    assert.equal(picker.top, 0);
    assert.equal(picker.query, "");
    assert.equal(picker.done, "");
    assert.equal(picker.rows, DEFAULT_ROWS);
    assert.equal(picker.selected.label, "/model [name]");
  });

  test("the height asked for is kept inside what a list can usefully be", () => {
    assert.equal(createPicker({ rows: 1 }).rows, MIN_ROWS);
    assert.equal(createPicker({ rows: 99 }).rows, MAX_ROWS);
    assert.equal(createPicker({ rows: 0 }).rows, DEFAULT_ROWS);
    assert.equal(createPicker({ rows: "seven" }).rows, DEFAULT_ROWS);
    assert.equal(createPicker({ rows: 6 }).rows, 6);
  });

  test("typing filters the list and puts the cursor back at the top of it", () => {
    const picker = createPicker({ items: commandEntries(COMMANDS) });
    picker.key({ name: "down" });
    assert.equal(picker.index, 1);
    picker.key({ name: "s", sequence: "s" });
    assert.equal(picker.query, "s");
    assert.equal(picker.index, 0, "a new list needs a new cursor");
    picker.key({ name: "k", sequence: "k" });
    assert.equal(picker.query, "sk");
    assert.deepEqual(labels(picker), ["/skills", "/set <key> <value>"]);
  });

  test("the same query typed twice over is not ranked twice over", () => {
    const picker = createPicker({ items: ["alpha", "beta"] });
    assert.equal(picker.setQuery("al"), true);
    assert.equal(picker.setQuery("al"), false, "nothing changed, so nothing was redone");
  });

  test("a query is only ever as long as it is worth being", () => {
    const picker = createPicker({ items: ["alpha"] });
    picker.setQuery("x".repeat(MAX_QUERY + 40));
    assert.equal(picker.query.length, MAX_QUERY);
  });

  test("backspace, Ctrl+W and Ctrl+U take back a character, a word and the lot", () => {
    const picker = createPicker({ items: ["alpha"] });
    picker.setQuery("one two");
    picker.key({ name: "backspace" });
    assert.equal(picker.query, "one tw");
    picker.key({ name: "w", ctrl: true });
    assert.equal(picker.query, "one");
    picker.key({ name: "u", ctrl: true });
    assert.equal(picker.query, "");
    assert.equal(picker.key({ name: "backspace" }).changed, false, "there is nothing left to take");
  });

  test("the cursor wraps at both ends, so a short list has no dead key", () => {
    const picker = createPicker({ items: ["a", "b", "c"] });
    picker.key({ name: "up" });
    assert.equal(picker.index, 2);
    picker.key({ name: "down" });
    assert.equal(picker.index, 0);
    picker.key({ name: "p", ctrl: true });
    assert.equal(picker.index, 2);
    picker.key({ name: "n", ctrl: true });
    assert.equal(picker.index, 0);
    picker.key({ name: "tab" });
    assert.equal(picker.index, 1);
    picker.key({ name: "tab", shift: true });
    assert.equal(picker.index, 0);
  });

  test("page and home and end move by the height of the list, or to the ends of it", () => {
    const picker = createPicker({ items: Array.from({ length: 30 }, (unused, index) => `row-${index}`), rows: 5 });
    picker.key({ name: "pagedown" });
    assert.equal(picker.index, 5);
    picker.key({ name: "pageup" });
    assert.equal(picker.index, 0);
    picker.key({ name: "end" });
    assert.equal(picker.index, 29);
    picker.key({ name: "home" });
    assert.equal(picker.index, 0);
    picker.last();
    assert.equal(picker.index, 29);
    picker.first();
    assert.equal(picker.index, 0);
  });

  test("moving inside an empty list does nothing rather than pointing at nothing", () => {
    const picker = createPicker({ items: ["alpha"] });
    picker.setQuery("zzzz");
    assert.equal(picker.count, 0);
    assert.equal(picker.selected, null);
    assert.equal(picker.key({ name: "down" }).changed, false);
    assert.equal(picker.last().valueOf(), true);
    assert.equal(picker.index, 0);
  });

  test("Enter hands back the row under the cursor, and hands back nothing when there is none", () => {
    const picker = createPicker({ items: commandEntries(COMMANDS) });
    picker.setQuery("cost");
    const picked = picker.key({ name: "return" });
    assert.equal(picked.done, "pick");
    assert.equal(picked.picked.value, "/cost");
    assert.equal(picker.done, "pick");

    const empty = createPicker({ items: ["alpha"] });
    empty.setQuery("zzz");
    const nothing = empty.key({ name: "enter" });
    assert.equal(nothing.done, "");
    assert.equal(nothing.picked, null);
    assert.equal(empty.done, "", "an Enter with nothing under it does not close the list");
  });

  test("Escape, Ctrl+C and Ctrl+G all close the list without choosing anything", () => {
    for (const key of [{ name: "escape" }, { name: "c", ctrl: true }, { name: "g", ctrl: true }]) {
      const picker = createPicker({ items: ["alpha"] });
      const answer = picker.key(key);
      assert.equal(answer.done, "cancel");
      assert.equal(answer.picked, null);
      assert.equal(picker.done, "cancel");
    }
  });

  test("no key escapes the picker to the prompt line hidden behind it", () => {
    const picker = createPicker({ items: ["alpha"] });
    for (const key of [
      { name: "f5" }, { name: "insert" }, { name: "a", meta: true, sequence: "a" },
      { name: "l", ctrl: true }, { sequence: String.fromCharCode(7) }, { sequence: "abc" }, {},
    ]) {
      const answer = picker.key(key);
      assert.equal(answer.handled, true, `${key.name || "a key"} should be swallowed`);
      assert.equal(answer.done, "");
    }
    assert.equal(picker.query, "", "and none of them was typed into the query");
  });

  test("a space is a character in the query, not a way of choosing a row", () => {
    const picker = createPicker({ items: commandEntries(COMMANDS) });
    picker.key({ name: "s", sequence: "s" });
    picker.key({ name: "space", sequence: " " });
    picker.key({ name: "k", sequence: "k" });
    assert.equal(picker.query, "s k");
    assert.equal(picker.done, "");
    assert.equal(picker.selected.label, "/skills");
  });

  // ─── a list that arrives late ─────────────────────────────────────────────────

  test("a list that arrives while someone is typing is filtered by what they typed", () => {
    const picker = createPicker({ kind: "file", items: [], loading: true });
    assert.equal(picker.loading, true);
    picker.setQuery("agent");
    assert.equal(picker.count, 0);
    const count = picker.setItems(fileEntries([
      { rel: "src/agent.js", abs: "/w/src/agent.js", size: 10 },
      { rel: "src/repl.js", abs: "/w/src/repl.js", size: 10 },
    ]));
    assert.equal(count, 1);
    assert.equal(picker.loading, false);
    assert.equal(picker.selected.label, "src/agent.js");
    assert.equal(picker.query, "agent", "what was typed while it loaded was not thrown away");
  });

  test("a longer list arriving keeps the cursor on the row it was already on", () => {
    const picker = createPicker({ items: ["a.js", "b.js", "c.js"] });
    picker.key({ name: "down" });
    assert.equal(picker.selected.label, "b.js");
    picker.setItems(["z.js", "a.js", "b.js", "c.js"]);
    assert.equal(picker.selected.label, "b.js", "the cursor follows the row, not the number");
    picker.setItems(["nothing", "familiar"]);
    assert.equal(picker.index, 0, "and starts again when that row is gone");
  });

  // ─── the rows it paints ───────────────────────────────────────────────────────

  test("a frame is the query, a rule, the rows, and what each row says", () => {
    const picker = createPicker({ items: commandEntries(COMMANDS), rows: 8 });
    const lines = plain(picker.frame({ columns: 80 }));
    assert.ok(lines[0].includes("type a command"), "an empty query shows the placeholder");
    assert.ok(lines[0].includes("commands"));
    assert.ok(lines[0].includes("5 entries"));
    assert.ok(/^\s+[─-]+$/.test(lines[1]), "the second line is a rule");
    assert.equal(lines.length, 7);
    assert.ok(lines[2].includes("/model [name]"));
    assert.ok(lines[2].includes("choose the model"), "the hint is on the row");
    assert.ok(lines.every((line) => line.length <= 80), "no row is wider than the window");
  });

  test("the tally says how much of the list is left once a query narrows it", () => {
    const picker = createPicker({ items: commandEntries(COMMANDS) });
    picker.setQuery("sk");
    const lines = plain(picker.frame({ columns: 80 }));
    assert.ok(lines[0].includes("sk"));
    assert.ok(lines[0].includes("2 of 5"));
  });

  test("one entry is an entry and not one entries", () => {
    const lines = plain(createPicker({ items: ["only"] }).frame({ columns: 60 }));
    assert.ok(lines[0].includes("1 entry"), lines[0]);
  });

  test("a list nothing matches says so in its own words", () => {
    const picker = createPicker({ kind: "model", items: ["opus", "sonnet"] });
    picker.setQuery("zzz");
    const lines = plain(picker.frame({ columns: 60 }));
    assert.equal(lines.length, 3);
    assert.equal(lines[2].trim(), PICKERS.model.empty);
  });

  test("a list still being walked says it is looking rather than that it is empty", () => {
    const picker = createPicker({ kind: "file", items: [], loading: true });
    const lines = plain(picker.frame({ columns: 60 }));
    assert.ok(lines[0].includes("looking"));
    assert.ok(lines[2].includes("Reading the folder"));
  });

  test("a long list scrolls under the cursor instead of running off the bottom", () => {
    const picker = createPicker({ items: Array.from({ length: 40 }, (unused, index) => `row-${index}`), rows: 5 });
    let lines = plain(picker.frame({ columns: 60 }));
    assert.equal(lines.length, 8, "a query line, a rule, five rows and a footer");
    assert.ok(lines[7].includes("35 more"));
    for (let step = 0; step < 6; step += 1) picker.key({ name: "down" });
    lines = plain(picker.frame({ columns: 60 }));
    assert.equal(picker.index, 6);
    assert.equal(picker.top, 2);
    assert.ok(lines[2].includes("row-2"));
    assert.ok(lines.some((line) => line.includes("⏵ row-6") || line.includes("> row-6")));
    picker.key({ name: "end" });
    lines = plain(picker.frame({ columns: 60 }));
    assert.ok(!lines.some((line) => line.includes("more")), "at the bottom there is nothing below");
  });

  test("the room the caller has beats the height the picker wanted", () => {
    const picker = createPicker({ items: Array.from({ length: 20 }, (unused, index) => `row-${index}`), rows: 12 });
    assert.equal(plain(picker.frame({ columns: 60, rows: 6 })).length, 6, "six lines of room is three rows of list");
    assert.equal(plain(picker.frame({ columns: 60, rows: 2 })).length, 4, "and there is always room for one row");
    assert.equal(plain(picker.frame({ columns: 60 })).length, 12 + 3);
  });

  test("a narrow window shortens what is on the row rather than wrapping it", () => {
    const picker = createPicker({
      items: [{ label: "/an-extremely-long-command-name-that-will-not-fit <argument>", hint: "and a hint that is also far too long to sit beside it" }],
    });
    for (const columns of [40, 30, 20, 12]) {
      const lines = plain(picker.frame({ columns }));
      for (const line of lines) assert.ok(line.length <= columns, `${line.length} > ${columns}: ${line}`);
    }
  });

  test("only one row is ever under the cursor", () => {
    const picker = createPicker({ items: ["a", "b", "c"] });
    picker.key({ name: "down" });
    const marks = plain(picker.frame({ columns: 60 }).slice(2)).filter((line) => /^\s+[⏵>]\s/.test(line));
    assert.equal(marks.length, 1);
    assert.ok(marks[0].includes("b"));
  });

  // ─── the status line while it is open ─────────────────────────────────────────

  test("the hint names the list, counts it, and says which keys work", () => {
    const picker = createPicker({ items: commandEntries(COMMANDS) });
    const wide = stripAnsi(picker.hint({ columns: 90 }));
    assert.ok(wide.includes("commands"));
    assert.ok(wide.includes("5"));
    assert.ok(wide.includes("move"));
    assert.ok(wide.includes("Enter open"));
    assert.ok(wide.includes("Esc cancel"));
    picker.setQuery("sk");
    assert.ok(stripAnsi(picker.hint({ columns: 90 })).includes("2 of 5"));
    const narrow = stripAnsi(picker.hint({ columns: 40 }));
    assert.ok(!narrow.includes("move"), "on a narrow window the keys that are left are the ones that matter");
    assert.ok(narrow.includes("Esc cancel"));
    assert.ok(stripAnsi(createPicker({ kind: "file", loading: true }).hint({ columns: 90 })).includes("looking"));
  });

  test("a title and a placeholder given by the caller win over the kind's own", () => {
    const picker = createPicker({ kind: "session", title: "  last week  ", placeholder: "which one" });
    assert.equal(picker.title, "last week");
    assert.equal(picker.placeholder, "which one");
    assert.ok(stripAnsi(picker.hint({ columns: 90 })).includes("last week"));
    assert.ok(plain(picker.frame({ columns: 60 }))[0].includes("which one"));
  });

  test("a query the picker opened with is already applied", () => {
    const picker = createPicker({ items: commandEntries(COMMANDS), query: "/co" });
    assert.equal(picker.query, "/co");
    assert.equal(picker.count, 1);
    assert.equal(picker.selected.value, "/cost");
  });

  test("the list handed out is a copy, so nobody can reorder the picker from outside", () => {
    const picker = createPicker({ items: ["a", "b"] });
    const taken = picker.shown;
    taken.length = 0;
    assert.equal(picker.count, 2);
  });
}
