// The closed learning loop. Every case builds a throwaway project and points the store at
// a folder inside it, so nothing here can read or change the real configuration: a test
// that taught the user's own machine a lesson would be a bug of the worst kind.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MAX_EPISODES,
  MIN_FOR_KNACK,
  beginEpisode,
  bestVerify,
  createLearningStore,
  describeEpisode,
  distil,
  emptyProfile,
  finishEpisode,
  fingerprintScar,
  learnDirOf,
  learningBlock,
  matchScars,
  maxEpisodesOf,
  mergeScar,
  noteTool,
  renderProfile,
  reviveEpisode,
  scarsFrom,
  signatureOf,
  updateProfile,
  verificationFrom,
} from "../../src/learn.js";
import { SKILL_FILE } from "../../src/skills.js";

async function fixture(createWorkspace, extraConfig = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-learn-"));
  const project = path.join(base, "project");
  await fs.mkdir(project, { recursive: true });
  const stateDir = path.join(project, ".super-nastik");
  const workspace = await createWorkspace([project], { stateDir });
  const config = { paths: { projectDir: stateDir }, ...extraConfig };
  const store = await createLearningStore({ workspace, config });
  return {
    base,
    project,
    stateDir,
    workspace,
    config,
    store,
    read: (file) => fs.readFile(file, "utf8"),
    exists: (file) => fs.stat(file).then(() => true).catch(() => false),
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

// One finished task, recorded the way the agent will record it: begin, a tool call per
// step, then finish once. `verify` is the command a run_command step ran, if any.
async function run(store, { request, calls = [], mode = "build", model = "test-model", stopped = false, rounds = 1 }) {
  const episode = store.begin({ request, mode, model });
  for (const call of calls) episode.tool(call);
  return episode.finish({ rounds, stopped });
}

const passing = (command = "npm test") => ({ name: "run_command", ok: true, args: { command }, summary: "0 failures" });

export default function register(test, { assert, createWorkspace }) {
  test("a task nobody checked is recorded as unclear, and a checked one as worked", async () => {
    const it = await fixture(createWorkspace);
    try {
      const quiet = await run(it.store, {
        request: "Rename the config loader",
        calls: [{ name: "read_file", files: ["src/config.js"] }, { name: "edit_file", files: ["src/config.js"] }],
      });
      assert.equal(quiet.ok, true);
      assert.equal(quiet.episode.outcome, "unclear", "no verification ran, so nothing was proven");
      assert.equal(quiet.episode.verified, "not run");

      const checked = await run(it.store, {
        request: "Rename the session store",
        calls: [{ name: "read_file", files: ["src/session.js"] }, { name: "edit_file", files: ["src/session.js"] }, passing()],
      });
      assert.equal(checked.episode.outcome, "worked");
      assert.equal(checked.episode.verified, "passed");
      assert.equal(checked.episode.verifyCommand, "npm test");

      const rows = await it.store.episodes();
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((row) => row.outcome), ["unclear", "worked"]);
    } finally { await it.cleanup(); }
  });

  test("a failed check is a failure, and an interrupted task is neither", async () => {
    const it = await fixture(createWorkspace);
    try {
      const broken = await run(it.store, {
        request: "Add pagination",
        calls: [{ name: "edit_file", files: ["src/api.js"] }, { name: "verify", ok: false, error: "2 tests failed", args: { command: "npm test" } }],
      });
      assert.equal(broken.episode.outcome, "failed");
      assert.equal(broken.episode.verified, "failed");

      const stopped = await run(it.store, {
        request: "Rewrite the parser",
        calls: [{ name: "read_file", files: ["src/parse.js"] }],
        stopped: true,
      });
      assert.equal(stopped.episode.outcome, "abandoned", "a task the user stopped proves nothing either way");
    } finally { await it.cleanup(); }
  });

  test("a shell command counts as a check only when it is the project checking itself", () => {
    assert.equal(verificationFrom({ name: "run_command", args: { command: "npm test" } }).verified, true);
    assert.equal(verificationFrom({ name: "run_command", args: { command: "cargo build" } }).verified, true);
    assert.equal(verificationFrom({ name: "run_command", args: { command: "node test/run.js" } }).verified, true);
    assert.equal(verificationFrom({ name: "run_command", args: { command: "git status" } }).verified, false);
    assert.equal(verificationFrom({ name: "run_command", args: { command: "npm run dev" } }).verified, false);
    assert.equal(verificationFrom({ name: "verify", summary: "the project's own check" }).verified, true);
    assert.equal(verificationFrom({ name: "edit_file" }).verified, false);
  });

  test("an episode keeps the order of its tools, the files once each, and the errors worth keeping", () => {
    const episode = beginEpisode({ request: "Fix the loader" });
    noteTool(episode, { name: "read_file", files: ["src/a.js"] });
    noteTool(episode, { name: "edit_file", files: ["src/a.js"], ok: false, error: "The text to replace was not found in src/a.js." });
    noteTool(episode, { name: "read_file", files: ["src/a.js", "src/b.js"] });
    noteTool(episode, { name: "edit_file", files: ["src/b.js"] });
    noteTool(episode, { name: "run_command", ok: false, error: "Denied by the user." });
    finishEpisode(episode, { rounds: 3, ms: 40 });

    assert.deepEqual(episode.tools.map((entry) => entry.name), ["read_file", "edit_file", "run_command"]);
    assert.equal(episode.tools[0].calls, 2, "a tool used twice is one entry with two calls");
    assert.equal(episode.tools[1].failed, 1);
    assert.deepEqual(episode.files, ["src/a.js", "src/b.js"]);
    assert.equal(episode.errors.length, 1, "a refusal is a fact about this session, not a lesson");
    assert.match(episode.errors[0].error, /text to replace/);
    assert.equal(episode.rounds, 3);
    assert.ok(episode.terms.includes("loader"), "the request's own words are what a scar is matched on");
    assert.match(describeEpisode(episode), /unclear/);
  });

  test("one verified success is an anecdote; two of the same shape is a way of working", async () => {
    const it = await fixture(createWorkspace);
    try {
      const calls = [{ name: "read_file", files: ["src/tools/files.js"] }, { name: "edit_file", files: ["src/tools/files.js"] }, passing()];
      await run(it.store, { request: "Add a copy_file tool to the files group", calls });
      assert.deepEqual(await it.store.propose(), [], "one run is not evidence of a method");

      await run(it.store, { request: "Add a move_file tool to the files group", calls });
      const [knack] = await it.store.propose();
      assert.ok(knack, "the same shape twice is worth offering");
      assert.equal(knack.runs, 2);
      assert.equal(knack.revision, 1);
      assert.equal(knack.signature, "read_file>edit_file>run_command");
      assert.equal(knack.verify, "npm test");
      assert.match(knack.body, /Distilled from 2 verified runs/);
      assert.match(knack.body, /read_file then edit_file then run_command/);
      assert.match(knack.body, /src\/tools\/files\.js \(2\)/);
      assert.ok(knack.terms.includes("tool"), "the words both requests shared say when it applies");
    } finally { await it.cleanup(); }
  });

  test("nothing unverified is ever distilled, however often it happens", async () => {
    const it = await fixture(createWorkspace);
    try {
      const calls = [{ name: "read_file", files: ["src/ui.js"] }, { name: "edit_file", files: ["src/ui.js"] }];
      for (let index = 0; index < 4; index += 1) await run(it.store, { request: `Adjust the header ${index}`, calls });
      assert.equal((await it.store.episodes()).length, 4);
      assert.deepEqual(await it.store.propose(), [], "four unchecked runs are still four unchecked runs");
    } finally { await it.cleanup(); }
  });

  test("accepting a knack writes it as a project skill, and using the shape again revises it", async () => {
    const it = await fixture(createWorkspace);
    try {
      const calls = [{ name: "grep" }, { name: "edit_file", files: ["src/repl.js"] }, passing()];
      await run(it.store, { request: "Add a slash command for themes", calls });
      await run(it.store, { request: "Add a slash command for models", calls });
      const [first] = await it.store.propose();
      const kept = await it.store.accept(first);
      assert.equal(kept.ok, true);
      assert.equal(kept.file, path.join(it.stateDir, "skills", first.name, SKILL_FILE));
      const text = await it.read(kept.file);
      assert.match(text, new RegExp(`name: ${first.name}`));
      assert.match(text, /Checked afterwards with: npm test\./);
      assert.deepEqual((await it.store.knacks()).map((row) => row.name), [first.name]);
      assert.deepEqual(await it.store.propose(), [], "the runs it was distilled from have nothing new to add");

      await run(it.store, { request: "Add a slash command for skills", calls });
      const [again] = await it.store.propose();
      assert.equal(again.name, first.name, "a shape that comes back revises its playbook");
      assert.equal(again.replaces, first.name);
      assert.equal(again.revision, 2);
      assert.equal(again.runs, 3);
      const revised = await it.store.accept(again);
      assert.equal(revised.ok, true);
      assert.equal(revised.revision, 2);
      assert.equal((await it.store.knacks()).length, 1, "a better playbook, not a fuller folder");
      assert.match(await it.read(revised.file), /Distilled from 3 verified runs/);
    } finally { await it.cleanup(); }
  });

  test("a proposal the user turned down is not offered again", async () => {
    const it = await fixture(createWorkspace);
    try {
      const calls = [{ name: "read_file", files: ["README.md"] }, { name: "write_file", files: ["README.md"] }, passing("npm run check")];
      await run(it.store, { request: "Document the audit command", calls });
      await run(it.store, { request: "Document the tune command", calls });
      const [offer] = await it.store.propose();
      assert.ok(offer);

      const declined = await it.store.decline(offer);
      assert.equal(declined.ok, true);
      assert.deepEqual(await it.store.propose(), []);

      await run(it.store, { request: "Document the learn command", calls });
      assert.deepEqual(await it.store.propose(), [], "no still means no when the same shape happens again");
      assert.equal((await it.store.ledger()).declined[0].signature, offer.signature);
    } finally { await it.cleanup(); }
  });

  test("reverting a knack removes the file it wrote and stops it coming straight back", async () => {
    const it = await fixture(createWorkspace);
    try {
      const calls = [{ name: "apply_patch", files: ["src/agent.js"] }, passing()];
      await run(it.store, { request: "Patch the agent loop for hooks", calls });
      await run(it.store, { request: "Patch the agent loop for usage", calls });
      const [offer] = await it.store.propose();
      const kept = await it.store.accept(offer);
      assert.equal(await it.exists(kept.file), true);

      const undone = await it.store.revert(offer.name);
      assert.equal(undone.ok, true);
      assert.equal(undone.removed, true);
      assert.equal(await it.exists(kept.file), false);
      assert.deepEqual(await it.store.knacks(), []);
      assert.deepEqual(await it.store.propose(), [], "undoing an accept is not an invitation to offer it again");
      assert.equal((await it.store.revert(offer.name)).ok, false, "there is nothing left to undo");
    } finally { await it.cleanup(); }
  });

  test("a skill the user wrote by hand is never overwritten by a knack that shares its name", async () => {
    const it = await fixture(createWorkspace);
    try {
      const calls = [{ name: "grep" }, { name: "edit_file", files: ["src/theme.js"] }, passing()];
      await run(it.store, { request: "Change the theme accent", calls });
      await run(it.store, { request: "Change the theme border", calls });
      const [offer] = await it.store.propose();
      const mine = path.join(it.stateDir, "skills", offer.name, SKILL_FILE);
      await fs.mkdir(path.dirname(mine), { recursive: true });
      await fs.writeFile(mine, "---\nname: mine\n---\n\nMy own playbook.\n", "utf8");

      const refused = await it.store.accept(offer);
      assert.equal(refused.ok, false);
      assert.match(refused.error, /already exists/);
      assert.match(await it.read(mine), /My own playbook\./);
    } finally { await it.cleanup(); }
  });

  test("the same failure twice is one scar seen twice, and the repeated one is warned about first", async () => {
    const it = await fixture(createWorkspace);
    try {
      const fail = (file) => ({ name: "edit_file", ok: false, files: [file], error: `The text to replace was not found in ${file} at line 42.` });
      await run(it.store, { request: "Tidy the loader in src/loader.js", calls: [fail("src/loader.js")] });
      await run(it.store, { request: "Tidy the loader again in src/loader.js", calls: [fail("src/other.js")] });
      await run(it.store, { request: "Fetch the changelog", calls: [{ name: "fetch_url", ok: false, error: "The network is unreachable." }] });

      const scars = await it.store.scars();
      assert.equal(scars.length, 2, "the path and the line number are not what makes two failures different");
      const edit = scars.find((scar) => scar.tool === "edit_file");
      assert.equal(edit.seen, 2);
      assert.match(edit.advice, /Read the file again/);

      const warned = matchScars("tidy the loader once more", scars);
      assert.equal(warned[0].tool, "edit_file", "the mistake most likely to be repeated comes first");
      assert.deepEqual(matchScars("something entirely unrelated to any of this", scars), []);
    } finally { await it.cleanup(); }
  });

  test("scars are fingerprinted by shape, not by the words that vary", () => {
    const left = fingerprintScar({ tool: "edit_file", error: "No match for the old text in C:\\work\\src\\a.js at line 12" });
    const right = fingerprintScar({ tool: "edit_file", error: "No match for the old text in /home/me/project/src/b.js at line 987" });
    assert.equal(left, right);
    assert.notEqual(left, fingerprintScar({ tool: "write_file", error: "No match for the old text in src/a.js at line 12" }));

    const episode = finishEpisode(noteTool(beginEpisode({ request: "Edit the theme" }), { name: "edit_file", ok: false, error: "The old text was not found." }));
    const [scar] = scarsFrom(episode);
    assert.equal(scar.seen, 1);
    const { scars, added } = mergeScar([scar], { ...scar, terms: ["theme", "accent"] });
    assert.equal(added, false);
    assert.equal(scars.length, 1);
    assert.equal(scars[0].seen, 2);
    assert.ok(scars[0].terms.includes("accent"), "a repeat widens what the scar answers to");
  });

  test("the profile counts what happened here and names the check that passes", async () => {
    const it = await fixture(createWorkspace);
    try {
      const calls = [{ name: "read_file", files: ["src/config.js"] }, { name: "edit_file", files: ["src/config.js"] }, passing()];
      await run(it.store, { request: "Add a setting for the context window", calls });
      await run(it.store, { request: "Add a setting for the reply cap", calls });
      await run(it.store, { request: "Add a setting nobody checked", calls: calls.slice(0, 2) });

      const profile = await it.store.profile();
      assert.equal(profile.episodes, 3);
      assert.deepEqual(profile.outcomes, { worked: 2, failed: 0, unclear: 1, abandoned: 0 });
      assert.equal(profile.files["src/config.js"], 3);
      assert.equal(profile.tools.edit_file, 3);
      assert.deepEqual(profile.verify["npm test"], { passed: 2, failed: 0 });
      assert.equal(bestVerify(profile).command, "npm test");

      const text = renderProfile(profile);
      assert.match(text, /3 tasks recorded in this project: 2 verified, 0 failed, 1 never checked\./);
      assert.match(text, /The check that passes here: npm test \(2 passed\)/);
      assert.match(text, /src\/config\.js \(3\)/);
    } finally { await it.cleanup(); }
  });

  test("a check that only ever fails is not recommended as the way to check", () => {
    let profile = emptyProfile();
    profile = updateProfile(profile, { ...beginEpisode({ request: "one" }), verified: "failed", verifyCommand: "npm run e2e", outcome: "failed" });
    assert.equal(bestVerify(profile), null, "a check nobody can pass teaches nothing");
    profile = updateProfile(profile, { ...beginEpisode({ request: "two" }), verified: "passed", verifyCommand: "npm test", outcome: "worked" });
    assert.equal(bestVerify(profile).command, "npm test");
  });

  test("the prompt block carries the facts and the matching scars, and says when it cut something", async () => {
    const it = await fixture(createWorkspace);
    try {
      await run(it.store, {
        request: "Rework the wrapping in src/theme.js",
        calls: [{ name: "edit_file", ok: false, files: ["src/theme.js"], error: "The text to replace was not found in src/theme.js." }, passing()],
      });
      const block = await it.store.block("rework the wrapping in src/theme.js again");
      assert.match(block, /1 task recorded in this project/);
      assert.match(block, /What has gone wrong here before/);
      assert.match(block, /edit_file failed/);
      assert.ok(!block.includes("\u001b"), "a prompt block is text, not screen output");

      const tight = await it.store.block("rework the wrapping in src/theme.js again", { budget: 140 });
      assert.ok(tight.length <= 260, `the budget is a ceiling, not a suggestion: ${tight.length}`);
      assert.match(tight, /left out to save room/);
      const wordless = await it.store.block("");
      assert.match(wordless, /1 task recorded/, "the facts about the project hold whatever was asked");
      assert.ok(!wordless.includes("gone wrong"), "but a request with no words to match on is warned about nothing");
    } finally { await it.cleanup(); }
  });

  test("a project with nothing recorded contributes nothing to the prompt", () => {
    assert.equal(learningBlock({ profile: emptyProfile(), scars: [], request: "anything" }), "");
    assert.equal(renderProfile(emptyProfile()), "");
    assert.equal(signatureOf({ tools: [{ name: "update_plan" }] }), "", "keeping a checklist is not a method");
    assert.deepEqual(distil([], {}), []);
  });

  test("the log keeps to its cap and the store keeps to its own folder", async () => {
    const it = await fixture(createWorkspace, { learnMax: 3 });
    try {
      assert.equal(it.store.dir, path.join(it.stateDir, "learn"));
      assert.equal(learnDirOf(it.workspace, it.config), it.store.dir);
      assert.equal(it.store.max, 3);
      assert.equal(maxEpisodesOf({}), DEFAULT_MAX_EPISODES);
      assert.equal(MIN_FOR_KNACK, 2);

      for (let index = 1; index <= 5; index += 1) {
        await run(it.store, { request: `Task number ${index}`, calls: [{ name: "read_file", files: ["src/a.js"] }] });
      }
      const rows = await it.store.episodes();
      assert.equal(rows.length, 3);
      assert.deepEqual(rows.map((row) => row.request), ["Task number 3", "Task number 4", "Task number 5"]);
      const profile = await it.store.profile();
      assert.equal(profile.episodes, 5, "the counts remember what the log had to forget");

      const inside = await fs.readdir(it.store.dir);
      assert.deepEqual(inside.sort(), ["episodes.jsonl", "profile.json"], "nothing is written until there is something to write");
      assert.deepEqual((await fs.readdir(it.base)).sort(), ["project"], "the store never reaches outside the project");
    } finally { await it.cleanup(); }
  });

  test("one unreadable line costs one episode, not the history, and says so", async () => {
    const it = await fixture(createWorkspace);
    try {
      await run(it.store, { request: "The first task", calls: [{ name: "read_file", files: ["src/a.js"] }] });
      const log = path.join(it.store.dir, "episodes.jsonl");
      await fs.appendFile(log, "{ this was never JSON\n\n", "utf8");
      await run(it.store, { request: "The third task", calls: [{ name: "read_file", files: ["src/b.js"] }] });

      const rows = await it.store.episodes();
      assert.deepEqual(rows.map((row) => row.request), ["The first task", "The third task"]);
      assert.ok(it.store.problems.some((line) => /could not be read and were skipped/.test(line)));
      assert.equal(reviveEpisode({ nothing: true }), null);
      assert.equal(reviveEpisode(JSON.parse(JSON.stringify(rows[0]))).id, rows[0].id);
    } finally { await it.cleanup(); }
  });

  test("a folder that cannot be made turns the loop off instead of breaking the session", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-learn-off-"));
    try {
      // A file where the state folder should be: mkdir fails on every platform, which is
      // the honest way to test the read-only case without depending on file modes.
      const blocked = path.join(base, "not-a-folder");
      await fs.writeFile(blocked, "in the way", "utf8");
      const store = await createLearningStore({ config: { paths: { projectDir: blocked } } });
      assert.equal(store.enabled, false);
      assert.ok(store.problems.some((line) => /Nothing can be learned this session/.test(line)));
      assert.deepEqual(await store.episodes(), []);
      assert.equal(await store.block("anything at all"), "");
      const attempt = await run(store, { request: "Try anyway", calls: [{ name: "read_file" }] });
      assert.equal(attempt.ok, false);
      assert.match(attempt.error, /not writable/);
      assert.equal(attempt.episode.outcome, "unclear", "the episode still finished, it simply was not kept");
      assert.equal(await fs.readFile(blocked, "utf8"), "in the way", "and it left the thing in its way alone");
    } finally { await fs.rm(base, { recursive: true, force: true }); }
  });

  test("the report is one read and shows the newest task first", async () => {
    const it = await fixture(createWorkspace);
    try {
      await run(it.store, { request: "The older task", calls: [{ name: "read_file", files: ["src/a.js"] }] });
      await run(it.store, { request: "The newer task", calls: [{ name: "edit_file", files: ["src/b.js"] }, passing()] });
      const report = await it.store.report();
      assert.equal(report.total, 2);
      assert.equal(report.recent[0].request, "The newer task");
      assert.equal(report.enabled, true);
      assert.equal(report.dir, it.store.dir);
      assert.match(report.facts, /2 tasks recorded/);
      assert.deepEqual(report.knacks, []);

      assert.equal((await it.store.forget("scars")).ok, true);
      assert.equal((await it.store.forget("nonsense")).ok, false);
      const cleared = await it.store.forget("all");
      assert.deepEqual(cleared.removed.length, 4);
      assert.equal((await it.store.report()).total, 0);
      assert.equal((await it.store.profile()).episodes, 0);
    } finally { await it.cleanup(); }
  });
}
