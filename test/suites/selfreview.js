// The self-review pass, on the diffs and the sentences that actually come out of a turn.
// Every case here is a fact the pass claims to know, checked against text a tool really
// leaves behind: a half-applied patch with a conflict marker still in it, an edit that put a
// placeholder where a function should be, a reply saying the tests pass when nothing ran
// them. The rules are cheap; being wrong about them is not, because a model that is told
// something untrue about its own diff learns to ignore the whole report.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCheckpointStore } from "../../src/checkpoints.js";
import { changesSince, reviewTurn, formatReview, reviewSummary } from "../../src/selfreview.js";

const change = (rel, before, after, extra = {}) => ({
  rel, abs: `/repo/${rel}`, before, after, existed: before !== null, ...extra,
});

export default function register(test, { assert, createWorkspace }) {
  const review = (changes, extra = {}) => reviewTurn({ changes, ran: ["edit_file"], ...extra });
  const kinds = (found) => found.findings.map((one) => one.kind);
  const one = async (changes, extra = {}) => {
    const found = await review(changes, extra);
    assert.equal(found.findings.length >= 1, true, "a finding was expected here");
    return found.findings[0];
  };

  test("a change with nothing wrong with it is reported as nothing at all", async () => {
    const found = await review([change("src/a.js", "export const a = 1;\n", "export const a = 2;\n")]);
    assert.deepEqual(found.findings, []);
    assert.equal(found.ok, true);
    assert.equal(formatReview(found), "", "a clean pass must not put a word in front of the model");
    assert.equal(reviewSummary(found), "");
  });

  test("a conflict marker left in a file is the fault, and is not reported twice", async () => {
    const half = "const a = 1;\n<<<<<<< HEAD\nconst b = 2;\n=======\nconst b = 3;\n>>>>>>> theirs\n";
    const found = await review([change("src/a.js", "const a = 1;\n", half)]);
    assert.deepEqual(kinds(found), ["conflict"],
      "a file with a conflict in it does not parse either, and saying so twice buries the reason");
    assert.equal(found.findings[0].line, 2, "the line of the marker, so it can be opened there");
    assert.equal(found.findings[0].level, "must");
  });

  test("a lone equals rule is not read as a conflict", async () => {
    const found = await review([change("doc.md", "# title\n", "# title\n=======\nsome prose\n")]);
    assert.deepEqual(found.findings, [],
      "a row of equals signs is ordinary text; a conflict needs the marker that opens one");
  });

  test("a placeholder where code should be is named with the line it is on", async () => {
    const gutted = `export function total(items) {
  // TODO: work out the tax
  return 0;
}
`;
    const found = await one([change("src/cart.js", "export function total(items) {\n  return sum(items);\n}\n", gutted)]);
    assert.equal(found.kind, "placeholder");
    assert.equal(found.line, 2);
    assert.equal(found.level, "check", "a marker can be deliberate, so the model is asked rather than told");
    assert.match(found.note, /TODO/);
  });

  test("the sentences a model writes instead of code are read as placeholders", async () => {
    const said = [
      "  // ... rest of the implementation unchanged\n",
      "  # keep the existing behaviour here\n",
      "  throw new Error('not implemented');\n",
      "  // your code here\n",
    ];
    for (const line of said) {
      const found = await review([change("src/a.py", "def f():\n    return 1\n", `def f():\n${line}`)]);
      assert.equal(kinds(found).includes("placeholder"), true, `${line.trim()} should be read as a placeholder`);
    }
  });

  test("a breakpoint is a fault wherever it is, and logging only when this change brought it", async () => {
    const stopped = await one([change("src/a.js", "const a = 1;\n", "const a = 1;\ndebugger;\n")]);
    assert.equal(stopped.kind, "breakpoint");
    assert.equal(stopped.level, "must", "no project runs on purpose with a breakpoint in it");

    const noisy = await review([change("src/a.js", "const a = 1;\n", "const a = 1;\nconsole.log(a);\n")]);
    assert.deepEqual(kinds(noisy), ["logging"]);
    const already = await review([change("src/a.js", "console.log(0);\n", "console.log(0);\nconsole.log(1);\n")]);
    assert.deepEqual(already.findings, [],
      "a project that logs by convention must not be nagged about logging");
  });

  test("a credential is reported by its line and never by its value", async () => {
    const key = "sk_test_51H9xQ2eZvKYlo2C0abcdefgh";
    const found = await one([change("src/pay.js", "export const key = read();\n", `export const key = "${key}";\n`)]);
    assert.equal(found.kind, "secret");
    assert.equal(found.level, "must");
    assert.equal(found.note.includes(key), false, "quoting the key would copy it somewhere new");
    assert.match(found.note, /move it to the environment/);
  });

  test("a file left unparsable is reported on one line, with the parser's own complaint", async () => {
    const found = await one([change("src/a.js", "const a = 1;\n", "const a = ;\n")]);
    assert.equal(found.kind, "unparsable");
    assert.equal(found.note.includes("\n"), false, "a list row has no room for a caret diagram");
    assert.match(found.note, /SyntaxError/);
  });

  test("a file emptied by an edit is a fault, and a file that only shrank is a question", async () => {
    const gone = await one([change("src/a.js", "const a = 1;\nconst b = 2;\n", "\n")]);
    assert.equal(gone.kind, "emptied");
    assert.match(gone.note, /2 lines/);

    const rows = (name, count) => `${Array.from({ length: count }, (_, at) => `const ${name}${at} = ${at};`).join("\n")}\n`;
    const small = await review([change("src/a.js", rows("a", 30), "const a = 1;\n")]);
    assert.deepEqual(kinds(small), ["shrunk"]);
    assert.match(small.findings[0].note, /removed 30 lines and added 1/);

    const rewritten = await review([change("src/a.js", rows("a", 30), rows("b", 30))]);
    assert.deepEqual(rewritten.findings, [],
      "a rewrite that kept the file's size is not a deletion, whatever else it is");
  });

  test("a new file is read whole, and nothing in it is called an addition", async () => {
    const found = await review([{ rel: "src/new.js", abs: "/repo/src/new.js", before: null, after: "// TODO: write this\n", existed: false, created: true }]);
    assert.deepEqual(kinds(found), ["placeholder"]);
    assert.equal(found.findings[0].line, 1);
  });

  test("a file deleted this turn has nothing left to review", async () => {
    const found = await review([{ rel: "src/old.js", abs: "/repo/src/old.js", before: "debugger;\n", after: null, existed: true, deleted: true }]);
    assert.deepEqual(found.findings, [], "a breakpoint in a file that no longer exists is not a fault");
  });

  const edited = [change("src/a.js", "const a = 1;\n", "const a = 2;\n")];

  test("a reply that says the tests pass is checked against the runs this turn made", async () => {
    const unrun = await one(edited, { text: "Fixed. All tests pass." });
    assert.equal(unrun.kind, "unrun");
    assert.equal(unrun.level, "must");
    assert.match(unrun.note, /nothing in this turn ran them/);

    const red = await one(edited, {
      text: "Fixed, and the tests pass now.",
      ran: ["edit_file", "run_tests"],
      tests: { ok: false, counts: { failed: 2, passed: 3 } },
    });
    assert.equal(red.kind, "unrun");
    assert.match(red.note, /the last run in this session failed with 2 failing/);

    const green = await review(edited, {
      text: "Fixed, and all tests pass.",
      ran: ["edit_file", "run_tests"],
      tests: { ok: true, counts: { failed: 0, passed: 5 } },
    });
    assert.deepEqual(green.findings, [], "a claim a run supports is not something to answer for");
  });

  test("saying plainly that the tests were not run is not the same as claiming they passed", async () => {
    const honest = await review(edited, { text: "I have not run the tests; the suite needs a database this machine has not got." });
    assert.deepEqual(honest.findings, [],
      "the rule is against an unsupported claim, not against talking about tests");
  });

  test("a build or a lint claimed without verify is a question, tests alone are not enough", async () => {
    const found = await one(edited, { text: "Done, and the build passes cleanly.", ran: ["edit_file", "run_tests"] });
    assert.equal(found.kind, "unchecked");
    assert.match(found.note, /verify is the tool that runs those/);
    const ran = await review(edited, { text: "Done, and the build passes cleanly.", ran: ["edit_file", "verify"] });
    assert.deepEqual(ran.findings, []);
  });

  test("a file the reply says it changed, and the diff does not, is put back to the model", async () => {
    const found = await one(edited, { text: "I updated src/b.js to use the new helper." });
    assert.equal(found.kind, "unclaimed");
    assert.equal(found.file, "src/b.js");
    assert.match(found.note, /no change to it is in this turn's diff/);

    const truthful = await review(edited, { text: "I updated src/a.js and left the rest alone." });
    assert.deepEqual(truthful.findings, [], "the file it did change is not something to answer for");

    const byName = await review([change("packages/app/src/a.js", "const a = 1;\n", "const a = 2;\n")],
      { text: "I edited a.js." });
    assert.deepEqual(byName.findings, [],
      "a file named without its folder is the file that changed, not a second one");
  });

  test("a file the reply says it did not touch is not read as a claim that it did", async () => {
    for (const text of [
      "I did not change src/b.js.",
      "This does not touch src/b.js at all.",
      "I fixed it in the caller instead of editing src/b.js.",
    ]) {
      const found = await review(edited, { text });
      assert.deepEqual(found.findings, [], `"${text}" is a denial, not a claim`);
    }
  });

  test("more findings than the limit are counted, and the count is said in the report", async () => {
    const noisy = Array.from({ length: 8 }, (_, at) => `  // TODO: item ${at}`).join("\n");
    const found = await reviewTurn({
      changes: [change("src/a.js", "const a = 1;\n", `const a = 1;\n${noisy}\n`)],
      ran: ["edit_file"], limit: 3,
    });
    assert.equal(found.findings.length, 3);
    assert.equal(found.hidden, 5);
    assert.equal(found.total, 8);
    assert.match(formatReview(found), /… and 5 more\./);
  });

  test("the report reads as two groups, and says what it cannot see", async () => {
    const found = await review([
      change("src/a.js", "const a = 1;\n", "const a = ;\n"),
      change("src/b.js", "const b = 1;\n", "const b = 1;\n// TODO: later\n"),
    ], { text: "All tests pass." });
    const text = formatReview(found);
    assert.match(text, /Settle these before you tell the user the work is finished:/);
    assert.match(text, /Check these, and say why if they are deliberate:/);
    assert.ok(text.indexOf("Settle these") < text.indexOf("Check these"),
      "what has to be fixed comes before what has to be explained");
    assert.match(text, /not an opinion about it/);
    assert.match(text, /it misses any fault it has no rule for/,
      "a pass that does not say what it cannot see is read as a pass that saw everything");
    assert.equal(reviewSummary(found), "Self-review of 2 files: 2 to settle, 1 to check.");
  });

  // The rules above are about one change. These are about how a turn's change is worked out
  // in the first place: from the checkpoints the turn took, which is the only record of what
  // a file held before the first of several edits landed on it.
  const store = async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-review-"));
    const ws = await createWorkspace([dir], { stateDir: path.join(dir, ".super-nastik") });
    const kept = await createCheckpointStore({ workspace: ws, config: { paths: { projectDir: path.join(dir, ".super-nastik") } } });
    const put = async (rel, text) => {
      const abs = ws.resolve(rel).abs;
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, text, "utf8");
      return abs;
    };
    return { dir, ws, kept, put, done: () => fs.rm(dir, { recursive: true, force: true }) };
  };

  test("two edits to one file are one change, from the bytes the first of them found", async () => {
    const { ws, kept, put, done } = await store();
    await put("src/a.js", "const a = 1;\n");
    const first = await kept.snapshot({ label: "one", tool: "edit_file", files: ["src/a.js"] });
    await put("src/a.js", "const a = 2;\n");
    const second = await kept.snapshot({ label: "two", tool: "edit_file", files: ["src/a.js"] });
    await put("src/a.js", "const a = 3;\n");

    const changes = await changesSince(kept, [first.id, second.id], ws);
    assert.equal(changes.length, 1, "one file edited twice is one entry, not two");
    assert.equal(changes[0].before, "const a = 1;\n",
      "the earliest checkpoint holds what the turn started from; the later one is a step inside it");
    assert.equal(changes[0].after, "const a = 3;\n", "and the newest bytes come off disk");
    assert.equal(changes[0].created, false);
    await done();
  });

  test("a checkpoint the user then declined leaves nothing in the turn's diff", async () => {
    const { ws, kept, put, done } = await store();
    await put("src/a.js", "const a = 1;\n");
    const taken = await kept.snapshot({ label: "asked", tool: "edit_file", files: ["src/a.js"] });
    const changes = await changesSince(kept, [taken.id], ws);
    assert.deepEqual(changes, [],
      "a snapshot is taken before the write, so a refused write leaves a checkpoint and no change");
    await done();
  });

  test("a file created this turn arrives with no before, and one deleted arrives with no after", async () => {
    const { ws, kept, put, done } = await store();
    const made = await kept.snapshot({ label: "new", tool: "write_file", files: ["src/new.js"] });
    await put("src/new.js", "export const b = 2;\n");

    await put("src/old.js", "export const c = 3;\n");
    const removed = await kept.snapshot({ label: "gone", tool: "delete_file", files: ["src/old.js"] });
    await fs.rm(ws.resolve("src/old.js").abs);

    const changes = await changesSince(kept, [made.id, removed.id], ws);
    const byName = new Map(changes.map((one) => [one.rel, one]));
    assert.equal(byName.get("src/new.js").before, null);
    assert.equal(byName.get("src/new.js").created, true);
    assert.equal(byName.get("src/old.js").after, null);
    assert.equal(byName.get("src/old.js").deleted, true);
    await done();
  });

  test("a file no checkpoint covered is still reviewed, and nothing in it is called new", async () => {
    const { ws, kept, put, done } = await store();
    await put("src/a.js", "console.log('always');\n// TODO: finish\n");
    const changes = await changesSince(kept, [], ws, { extra: ["src/a.js"] });
    assert.equal(changes.length, 1);
    assert.equal(changes[0].before, null, "without a checkpoint there is no honest before");
    assert.equal(changes[0].created, false, "and a file with no before is not therefore a new file");

    const found = await review(changes);
    assert.deepEqual(kinds(found), ["placeholder"],
      "a fault the pass can see in the file is still reported; logging it cannot date is not");
    assert.equal(found.findings[0].line, 2);
    await done();
  });
}
