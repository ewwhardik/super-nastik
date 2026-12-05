// The soul: SOUL.md, user.md and project.md, and the rule that nothing reaches them
// without the user seeing the exact line first. Every case builds a throwaway project and
// points both the project and the global scope inside it, so the real home folder is never
// read or written here.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_BUDGET,
  PROJECT_FILE,
  SECTIONS,
  SOUL_FILE,
  USER_FILE,
  appendUnder,
  budgetOf,
  createSoulStore,
  describeProposal,
  fileFor,
  fit,
  hasLine,
  keyOfLine,
  linesUnder,
  makeProposal,
  normalizeLine,
  proposalsFromProfile,
  soulBlock,
  soulDirOf,
  stripHeadings,
  templateFor,
} from "../../src/soul.js";
import { emptyProfile, updateProfile, beginEpisode } from "../../src/learn.js";

async function fixture(createWorkspace, extraConfig = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-soul-"));
  const project = path.join(base, "project");
  const home = path.join(base, "home");
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(home, { recursive: true });
  const stateDir = path.join(project, ".super-nastik");
  const workspace = await createWorkspace([project], { stateDir });
  const config = { paths: { projectDir: stateDir, globalDir: home }, ...extraConfig };
  const store = await createSoulStore({ workspace, config });
  return {
    base,
    project,
    home,
    stateDir,
    workspace,
    config,
    store,
    read: (file) => fs.readFile(file, "utf8"),
    exists: (file) => fs.stat(file).then(() => true).catch(() => false),
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

// A profile that has earned the right to suggest something: five tasks, a check that keeps
// passing, and one file the work keeps coming back to.
function busyProfile() {
  let profile = emptyProfile();
  for (let index = 0; index < 4; index += 1) {
    profile = updateProfile(profile, {
      ...beginEpisode({ request: `task ${index}`, model: "test-model" }),
      files: ["src/agent.js"],
      tools: [{ name: "edit_file", calls: 1, failed: 0 }],
      verified: "passed",
      verifyCommand: "npm test",
      outcome: "worked",
    });
  }
  return profile;
}

export default function register(test, { assert, createWorkspace }) {
  test("each document is written where it belongs, and only when asked for", async () => {
    const it = await fixture(createWorkspace);
    try {
      assert.equal(it.store.dir, path.join(it.stateDir, "soul"));
      assert.equal(it.store.globalDir, path.join(it.home, "soul"));
      assert.equal(it.store.fileFor("project"), path.join(it.stateDir, "soul", PROJECT_FILE));
      assert.equal(it.store.fileFor("user"), path.join(it.home, "soul", USER_FILE), "the person is the same in every folder");
      assert.equal(it.store.fileFor("soul"), path.join(it.stateDir, "soul", SOUL_FILE));
      assert.equal(it.store.fileFor("soul", "global"), path.join(it.home, "soul", SOUL_FILE));
      assert.equal(soulDirOf(it.workspace, it.config, "global"), it.store.globalDir);

      const docs = await it.store.documents();
      assert.deepEqual(docs.map((doc) => `${doc.target}:${doc.scope}`), ["soul:global", "soul:project", "user:global", "project:project"]);
      assert.deepEqual(docs.map((doc) => doc.exists), [false, false, false, false], "an empty project has nothing to say yet");
      assert.equal(await it.store.block(), "", "and contributes nothing to the prompt");
    } finally { await it.cleanup(); }
  });

  test("init writes the template once and never over an existing file", async () => {
    const it = await fixture(createWorkspace);
    try {
      const made = await it.store.init("soul");
      assert.equal(made.ok, true);
      const text = await it.read(made.file);
      assert.match(text, /# SOUL\.md/);
      assert.match(text, /This file is yours/);
      assert.ok(text.includes(SECTIONS.soul));

      await fs.writeFile(made.file, "# Mine\n\n## How to work here\n\n- My own rule.\n", "utf8");
      const again = await it.store.init("soul");
      assert.equal(again.ok, false);
      assert.match(again.error, /already exists/);
      assert.match(await it.read(made.file), /My own rule\./);
      assert.equal((await it.store.init("nonsense")).ok, false);
      assert.match(templateFor("project", { project: "widgets" }), /# widgets/);
    } finally { await it.cleanup(); }
  });

  test("a line is appended under its heading, and the same line is never added twice", async () => {
    const it = await fixture(createWorkspace);
    try {
      const first = await it.store.add({ target: "project", text: "Every change ships with a test." });
      assert.equal(first.ok, true);
      assert.equal(first.created, true, "the document is made on the first line written to it");
      const text = await it.read(first.file);
      assert.ok(text.includes(`${SECTIONS.project}\n\n- Every change ships with a test.`));

      const second = await it.store.add({ target: "project", text: "  every change ships with a test  " });
      assert.equal(second.already, true, "case and spacing are not new information");
      assert.equal(linesUnder(await it.read(first.file), SECTIONS.project).length, 1);

      const more = await it.store.add({ target: "project", text: "The tests live in test/run.js." });
      assert.equal(more.ok, true);
      assert.deepEqual(linesUnder(await it.read(more.file), SECTIONS.project), [
        "Every change ships with a test.",
        "The tests live in test/run.js.",
      ]);
      assert.equal((await it.store.add({ target: "project", text: "   " })).ok, false);
      assert.equal((await it.store.add({ target: "elsewhere", text: "no" })).ok, false);
    } finally { await it.cleanup(); }
  });

  test("appending leaves the rest of the user's file exactly as it was", () => {
    const document = [
      "# About you",
      "",
      "Some prose the user wrote.",
      "",
      "## What is known about you",
      "",
      "- You prefer plain English.",
      "",
      "## Something else entirely",
      "",
      "- Left alone.",
      "",
    ].join("\n");
    const next = appendUnder(document, SECTIONS.user, "You work on Windows.");
    assert.deepEqual(next.split("\n").slice(0, 4), ["# About you", "", "Some prose the user wrote.", ""]);
    assert.deepEqual(linesUnder(next, SECTIONS.user), ["You prefer plain English.", "You work on Windows."]);
    assert.deepEqual(linesUnder(next, "## Something else entirely"), ["Left alone."]);
    assert.match(next, /## Something else entirely/);

    const missing = appendUnder("# Only a title\n", SECTIONS.user, "A new fact.");
    assert.match(missing, /## What is known about you\n\n- A new fact\.\n$/);
    assert.equal(appendUnder("", SECTIONS.user, "First of all."), `${SECTIONS.user}\n\n- First of all.\n`);
  });

  test("a line is one sentence, and a very long one is cut rather than refused", () => {
    assert.equal(normalizeLine("- \n  Keep   the  spacing sane. \n"), "Keep the spacing sane.");
    assert.equal(keyOfLine("Run `npm test`!"), "run npm test");
    assert.equal(keyOfLine("run npm test"), keyOfLine("Run npm test."));
    const long = normalizeLine("x".repeat(500));
    assert.equal(long.length, 240);
    assert.ok(long.endsWith("…"), "a cut line says it was cut");
    assert.equal(hasLine("- Already known.\n", "already known"), true);
    assert.equal(hasLine("- Already known.\n", "something new"), false);
    assert.equal(hasLine("anything", "   "), true, "an empty line counts as already there, so nothing is written");
  });

  test("the prompt block puts who you are first, then the person, then the project", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.store.add({ target: "soul", text: "Explain the reasoning behind a recommendation." });
      await it.store.add({ target: "user", text: "You publish as Nastik AI." });
      await it.store.add({ target: "project", text: "The check that passes here is npm test." });

      const block = await it.store.block();
      const order = ["how to work in this project", "person you are working with", "known about this project"];
      let last = -1;
      for (const heading of order) {
        const found = block.indexOf(heading);
        assert.ok(found > last, `${heading} comes after the one before it`);
        last = found;
      }
      assert.match(block, /Explain the reasoning/);
      assert.match(block, /Nastik AI/);
      assert.match(block, /npm test/);
      assert.ok(!block.includes("# About you"), "the prose that explains the file to the user is not worth a token");
      assert.equal(budgetOf({}), DEFAULT_BUDGET);
      assert.equal(budgetOf({ soulBudget: 500 }), 500);
    } finally { await it.cleanup(); }
  });

  test("the budget is a ceiling and says when it cut something", () => {
    const long = ["## How to work here", ...Array.from({ length: 40 }, (_, index) => `- Rule number ${index} about how to work here.`)].join("\n");
    const trimmed = fit(long, 300);
    assert.ok(trimmed.length <= 420, `${trimmed.length} is not a ceiling`);
    assert.match(trimmed, /left out to save room/);
    assert.equal(fit("- Short enough.", 300), "- Short enough.");
    assert.equal(stripHeadings("# Title\n\nProse about the file.\n\n## Real content\n\n- A rule.\n"), "## Real content\n\n- A rule.");

    const documents = [{ target: "soul", scope: "project", text: long }, { target: "project", scope: "project", text: long }];
    const block = soulBlock(documents, { budget: 600 });
    assert.ok(block.length <= 1100, `${block.length} characters is not a budget`);
    assert.equal(soulBlock([], { budget: 600 }), "");
  });

  test("what the project has counted becomes a suggestion, never a line", async () => {
    const it = await fixture(createWorkspace);
    try {
      const fresh = await it.store.propose({ profile: busyProfile() });
      assert.equal(fresh.length, 2, "the check that passes, and the file the work keeps touching");
      assert.deepEqual(fresh.map((row) => row.target), ["project", "project"]);
      assert.match(fresh[0].text, /The check that passes here is npm test/);
      assert.match(fresh[0].why, /passed 4 times/);
      assert.match(fresh[1].text, /src\/agent\.js/);
      assert.match(describeProposal(fresh[0]), /project {2}The check that passes/);

      assert.equal(await it.exists(it.store.fileFor("project")), false, "a suggestion is not a change");
      assert.equal(await it.store.block(), "", "and it is not in the prompt either");
      assert.equal((await it.store.pending()).length, 2);
      assert.deepEqual(await it.store.propose({ profile: busyProfile() }), [], "the same suggestion is not raised twice");
    } finally { await it.cleanup(); }
  });

  test("accepting writes the line the user saw, and declining means it is not raised again", async () => {
    const it = await fixture(createWorkspace);
    try {
      const [check, hot] = await it.store.propose({ profile: busyProfile() });
      const written = await it.store.accept(check.id);
      assert.equal(written.ok, true);
      assert.equal(written.line, check.text, "what was written is what was shown");
      assert.deepEqual(linesUnder(await it.read(written.file), SECTIONS.project), [check.text]);
      assert.deepEqual((await it.store.pending()).map((row) => row.id), [hot.id]);

      const refused = await it.store.decline(hot.id);
      assert.equal(refused.ok, true);
      assert.deepEqual(await it.store.pending(), []);
      assert.deepEqual(await it.store.propose({ profile: busyProfile() }), [], "no is remembered");
      assert.equal((await it.store.suggest(hot)).skipped, "declined");
      assert.equal((await it.store.suggest(check)).skipped, "known", "and so is what the file already says");
      assert.equal((await it.store.accept("s000000")).ok, false);
      assert.equal((await it.store.decline("s000000")).ok, false);
    } finally { await it.cleanup(); }
  });

  test("a suggestion is identified by what it says, so the same one is one row", async () => {
    const it = await fixture(createWorkspace);
    try {
      const first = await it.store.suggest({ target: "user", text: "You prefer plain English.", why: "you said so" });
      assert.equal(first.ok, true);
      const again = await it.store.suggest({ target: "user", text: "you prefer plain english", why: "said again" });
      assert.equal(again.skipped, "pending");
      assert.equal((await it.store.pending()).length, 1);
      assert.equal(makeProposal({ target: "user", text: "A fact." }).id, makeProposal({ target: "user", text: "a fact" }).id);
      assert.notEqual(makeProposal({ target: "user", text: "A fact." }).id, makeProposal({ target: "project", text: "A fact." }).id);

      const written = await it.store.accept(first.proposal.id);
      assert.equal(written.file, path.join(it.home, "soul", USER_FILE), "a fact about the person is written where the person is");
      assert.deepEqual(linesUnder(await it.read(written.file), SECTIONS.user), ["You prefer plain English."]);
      assert.equal((await it.store.suggest({ target: "user", text: "You prefer plain English." })).skipped, "known");
    } finally { await it.cleanup(); }
  });

  test("a quiet project is not told what it has learned, because it has not learned it yet", () => {
    assert.deepEqual(proposalsFromProfile(emptyProfile()), []);
    assert.deepEqual(proposalsFromProfile(null), []);
    let thin = emptyProfile();
    thin = updateProfile(thin, { ...beginEpisode({ request: "one" }), verified: "passed", verifyCommand: "npm test", outcome: "worked", files: ["src/a.js"] });
    assert.deepEqual(proposalsFromProfile(thin), [], "one pass is not a habit worth writing down");
  });

  test("a project that never checks itself is told so, with the count", () => {
    let profile = emptyProfile();
    for (let index = 0; index < 6; index += 1) {
      profile = updateProfile(profile, { ...beginEpisode({ request: `task ${index}` }), outcome: "unclear", files: ["src/ui.js"] });
    }
    const [hot, unchecked] = proposalsFromProfile(profile, { limit: 3 });
    assert.match(hot.text, /src\/ui\.js/);
    assert.match(unchecked.text, /Run the project's own check/);
    assert.match(unchecked.why, /6 of 6 tasks were never checked/);
  });

  test("forgetting removes the file it names and says whether there was one", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.store.add({ target: "project", text: "Something to forget." });
      await it.store.suggest({ target: "user", text: "Something else." });
      const gone = await it.store.forget("project");
      assert.equal(gone.ok, true);
      assert.equal(gone.removed, true);
      assert.equal(await it.exists(it.store.fileFor("project")), false);
      assert.equal((await it.store.forget("project")).removed, false, "the second time there is nothing to remove");

      assert.equal((await it.store.forget("suggestions")).ok, true);
      assert.deepEqual(await it.store.pending(), []);
      assert.equal((await it.store.forget("everything")).ok, false);
    } finally { await it.cleanup(); }
  });

  test("the report counts the lines in each document and names where they live", async () => {
    const it = await fixture(createWorkspace);
    try {
      await it.store.add({ target: "soul", text: "Say what was checked." });
      await it.store.add({ target: "soul", text: "Say what was not." });
      await it.store.add({ target: "user", text: "You publish as Nastik AI." });
      await it.store.suggest({ target: "project", text: "Still undecided." });

      const report = await it.store.report();
      assert.equal(report.enabled, true);
      // The template arrives with one rule already in it, so a soul with two lines added
      // to it holds three.
      assert.deepEqual(report.lines, { soul: 3, user: 1, project: 0 });
      assert.equal(report.pending.length, 1);
      assert.equal(report.documents.filter((doc) => doc.exists).length, 2);
      assert.ok(report.documents.every((doc) => doc.rel), "every document says where it lives");
      assert.deepEqual(report.problems, []);
    } finally { await it.cleanup(); }
  });

  test("a folder that cannot be made turns the suggestions off and leaves the way in its way", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-soul-off-"));
    try {
      const blocked = path.join(base, "not-a-folder");
      await fs.writeFile(blocked, "in the way", "utf8");
      const store = await createSoulStore({ config: { paths: { projectDir: blocked, globalDir: blocked } } });
      assert.equal(store.enabled, false);
      assert.ok(store.problems.some((line) => /could not be created/.test(line)));
      assert.equal((await store.suggest({ target: "project", text: "Anything." })).ok, false);
      assert.deepEqual(await store.propose({ profile: busyProfile() }), []);
      assert.equal(await store.block(), "");
      assert.equal(await fs.readFile(blocked, "utf8"), "in the way");
    } finally { await fs.rm(base, { recursive: true, force: true }); }
  });

  test("fileFor answers for every document and refuses anything it does not know", () => {
    assert.equal(fileFor("nonsense", {}), "");
    assert.match(fileFor("soul", { config: { paths: { projectDir: "/tmp/state" } } }), /soul[/\\]SOUL\.md$/);
    assert.match(fileFor("user", { config: { paths: { globalDir: "/tmp/home" } } }), /soul[/\\]user\.md$/);
  });
}
