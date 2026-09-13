// The pickers, driven through the real command handlers. The picker widget itself is
// covered by its own unit suite; what is checked here is the other half of the deal —
// that four commands offer a list when they are given no argument, that what comes back
// is acted on, and that cancelling leaves the session exactly as it was.
//
// The keyboard never appears. `ctx.pick` is the seam: in the product it is the closure
// that captures keys and paints an overlay, and here it is a stub that records what it
// was asked for and answers at once. That is the whole point of the seam.
import fs from "node:fs/promises";
import path from "node:path";
import { handleCommand } from "../../src/repl.js";
import { createSessionStore } from "../../src/session.js";
import { stripAnsi, activeTheme, setTheme } from "../../src/theme.js";
import * as ui from "../../src/ui.js";

function capture() {
  const lines = [];
  ui.setSink((text) => { lines.push(stripAnsi(text)); });
  return { text: () => lines.join(""), done: () => ui.setSink(null) };
}

// A stand-in for the overlay. `answer` is what the person chose: a label to look for, or
// null for Esc. Every call is recorded, so a test can assert on the rows that were
// offered as well as on what the command did with the one that was taken.
function stubPick(answer) {
  const calls = [];
  const pick = async (kind, items, options = {}) => {
    calls.push({ kind, items, options });
    if (answer === null || answer === undefined) return null;
    return items.find((item) => item.label === answer) || null;
  };
  return { calls, pick, last: () => calls[calls.length - 1] };
}

async function writeSkill(dir, name, when, body) {
  const folder = path.join(dir, ".super-nastik", "skills", name);
  await fs.mkdir(folder, { recursive: true });
  const text = `---\nname: ${name}\ndescription: the ${name} playbook\nwhen: ${when}\n---\n\n${body}\n`;
  await fs.writeFile(path.join(folder, "SKILL.md"), text, "utf8");
}

export default function register(integration, { assert, mockProvider, scratch, makeAgent }) {
  integration("/model with nothing after it offers the provider's list and loads what is chosen", async () => {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      // The fake daemon reports one model, which would make the list pointless. The
      // provider is asked directly here so there is a real choice to make.
      agent.provider.listModels = async () => ["mock:test", "mock:other"];
      config.autoTune = "off"; // fitting is the tuning suite's business, not this one
      const chooser = stubPick("mock:other");
      const shown = capture();
      try {
        await handleCommand("/model", { agent, config, workspace, rl: null, pick: chooser.pick });
      } finally { shown.done(); }

      assert.equal(chooser.calls.length, 1, "the command should have opened one list");
      assert.equal(chooser.last().kind, "model");
      assert.deepEqual(chooser.last().items.map((item) => item.label), ["mock:test", "mock:other"]);
      assert.equal(
        chooser.last().items.find((item) => item.label === "mock:test").hint,
        "loaded now",
        "the model already in use should say so, so the list is readable at a glance",
      );
      assert.equal(agent.model, "mock:other", "the chosen model should be the one loaded");
      assert.match(shown.text(), /Model set to mock:other/);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("cancelling the model list changes nothing at all", async () => {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.provider.listModels = async () => ["mock:test", "mock:other"];
      const before = agent.model;
      const chooser = stubPick(null);
      const shown = capture();
      try {
        await handleCommand("/model", { agent, config, workspace, rl: null, pick: chooser.pick });
      } finally { shown.done(); }

      assert.equal(chooser.calls.length, 1);
      assert.equal(agent.model, before, "Esc must not switch models");
      assert.doesNotMatch(shown.text(), /Model set to/, "and it must not claim to have switched one");
      assert.doesNotMatch(shown.text(), /Current model/, "nor fall through to the message for a terminal with no list");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("/theme offers the themes with the one in use marked, and applies the choice", async () => {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    const before = activeTheme().name;
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const chooser = stubPick("midnight");
      const shown = capture();
      try {
        // --session, always: without it the handler saves to the global config file,
        // which belongs to whoever is running the tests, not to the test.
        await handleCommand("/theme --session", { agent, config, workspace, rl: null, pick: chooser.pick });
      } finally { shown.done(); }

      assert.equal(chooser.last().kind, "theme");
      const labels = chooser.last().items.map((item) => item.label);
      assert.ok(labels.includes("nastik") && labels.includes("midnight"), "every theme should be in the list");
      assert.equal(labels.at(-1), "auto", "with auto last, because it is a rule rather than a theme");
      assert.match(
        chooser.last().items.find((item) => item.label === before).hint,
        /in use/,
        "the theme already on should be marked",
      );
      assert.equal(config.theme, "midnight", "the choice should be the theme in force");
      // A terminal with no colour draws mono whatever is chosen, and says so. Both
      // sentences are the command reporting the choice, so either one satisfies this.
      assert.match(shown.text(), /Theme is now|mono is drawn instead of midnight/);
    } finally {
      setTheme(before); // the theme is process-wide, so put it back for the suites after this one
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("cancelling the theme list falls through to the printed list", async () => {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    const before = activeTheme().name;
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const chooser = stubPick(null);
      const shown = capture();
      try {
        await handleCommand("/theme --session", { agent, config, workspace, rl: null, pick: chooser.pick });
      } finally { shown.done(); }

      // Esc here means "I was only looking", and the answer to that is the list of
      // choices — not silence, and not a changed theme.
      assert.equal(activeTheme().name, before, "the theme must not have moved");
      assert.match(shown.text(), /themes/);
      assert.match(shown.text(), /\/theme <name>/);
    } finally {
      setTheme(before);
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("/skills offers the playbooks and shows the one chosen in full", async () => {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    try {
      await writeSkill(dir, "release", "cutting a release", "Tag it, then push the tag.");
      await writeSkill(dir, "review", "reading a diff", "Read the test first, then the change.");
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const chooser = stubPick("review");
      const shown = capture();
      try {
        await handleCommand("/skills", { agent, config, workspace, rl: null, pick: chooser.pick });
      } finally { shown.done(); }

      assert.equal(chooser.last().kind, "skill");
      assert.deepEqual(chooser.last().items.map((item) => item.label).sort(), ["release", "review"]);
      assert.match(chooser.last().items.find((item) => item.label === "review").hint, /reading a diff/);
      const text = shown.text();
      assert.match(text, /Read the test first/, "the chosen playbook should be shown whole");
      assert.doesNotMatch(text, /Tag it, then push the tag/, "and only the chosen one");
      assert.doesNotMatch(text, /when to use it/, "a choice answers the question, so the table is not printed as well");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("one playbook is named rather than offered as a list of one", async () => {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    try {
      await writeSkill(dir, "release", "cutting a release", "Tag it, then push the tag.");
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const chooser = stubPick("release");
      const shown = capture();
      try {
        await handleCommand("/skills", { agent, config, workspace, rl: null, pick: chooser.pick });
      } finally { shown.done(); }

      assert.equal(chooser.calls.length, 0, "a list with one row in it is a worse answer than the row");
      assert.match(shown.text(), /release/);
      assert.match(shown.text(), /when to use it/, "so the table is printed instead");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("/resume offers the earlier sessions and loads the one chosen", async () => {
    const mock = await mockProvider([{ content: "The port is 3000." }, { content: "It is a demo." }]);
    const dir = await scratch();
    try {
      // Two past sessions, written the way the product writes them: one store per run.
      const first = await makeAgent(dir, mock, { mode: "yolo" });
      const older = await createSessionStore({ workspace: first.workspace, config: first.config, coalesceMs: 0 });
      older.begin({});
      await first.agent.send("what port does the app use?");
      await older.record({ messages: first.agent.messages, usage: first.agent.usage, mode: "yolo", model: first.config.model, provider: first.agent.provider.kind });
      await older.flush();

      const second = await makeAgent(dir, mock, { mode: "yolo" });
      const newer = await createSessionStore({ workspace: second.workspace, config: second.config, coalesceMs: 0 });
      newer.begin({});
      await second.agent.send("what is this project?");
      await newer.record({ messages: second.agent.messages, usage: second.agent.usage, mode: "yolo", model: second.config.model, provider: second.agent.provider.kind });
      await newer.flush();

      // A third run, with an empty transcript, is what a new window has.
      const third = await makeAgent(dir, mock, { mode: "yolo" });
      const store = await createSessionStore({ workspace: third.workspace, config: third.config, coalesceMs: 0 });
      store.begin({});
      const chooser = stubPick(older.id);
      const shown = capture();
      // Read now, not after: resuming makes this store carry on under the id it loaded,
      // so its own id afterwards is the one that was chosen.
      const askingId = store.id;
      try {
        await handleCommand("/resume", {
          agent: third.agent, config: third.config, workspace: third.workspace, rl: null, sessions: store, pick: chooser.pick,
        });
      } finally { shown.done(); }

      assert.equal(chooser.last().kind, "session");
      const offered = chooser.last().items.map((item) => item.label);
      assert.ok(offered.includes(older.id) && offered.includes(newer.id), "both earlier sessions should be offered");
      assert.ok(!offered.includes(askingId), "and the session doing the asking should not be");
      assert.match(chooser.last().items.find((item) => item.label === older.id).hint, /turn/, "the rows should say how much is in each one");
      assert.match(shown.text(), new RegExp(`Resumed ${older.id}`), "the older session is the one that came back, not the most recent");
      assert.deepEqual(
        third.agent.messages.map((message) => message.role),
        first.agent.messages.map((message) => message.role),
        "and its whole transcript came with it",
      );
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("cancelling the session list resumes nothing", async () => {
    const mock = await mockProvider([{ content: "One." }, { content: "Two." }]);
    const dir = await scratch();
    try {
      for (const question of ["what port does the app use?", "what is this project?"]) {
        const run = await makeAgent(dir, mock, { mode: "yolo" });
        const store = await createSessionStore({ workspace: run.workspace, config: run.config, coalesceMs: 0 });
        store.begin({});
        await run.agent.send(question);
        await store.record({ messages: run.agent.messages, usage: run.agent.usage, mode: "yolo", model: run.config.model, provider: run.agent.provider.kind });
        await store.flush();
      }
      const fresh = await makeAgent(dir, mock, { mode: "yolo" });
      const store = await createSessionStore({ workspace: fresh.workspace, config: fresh.config, coalesceMs: 0 });
      store.begin({});
      const chooser = stubPick(null);
      const shown = capture();
      try {
        await handleCommand("/resume", {
          agent: fresh.agent, config: fresh.config, workspace: fresh.workspace, rl: null, sessions: store, pick: chooser.pick,
        });
      } finally { shown.done(); }

      assert.equal(chooser.calls.length, 1);
      assert.equal(fresh.agent.messages.length, 0, "Esc must not load a transcript");
      assert.doesNotMatch(shown.text(), /Resumed/, "nor pick the most recent one as a consolation");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("a terminal with no keyboard still gets an answer from every one of them", async () => {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    const before = activeTheme().name;
    try {
      await writeSkill(dir, "release", "cutting a release", "Tag it.");
      await writeSkill(dir, "review", "reading a diff", "Read the test first.");
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      // No pick in the context at all: a piped session, a script, a --print run. Every
      // one of these commands has to answer in words rather than wait for a key.
      const ctx = { agent, config, workspace, rl: null };

      const model = capture();
      try { await handleCommand("/model", ctx); } finally { model.done(); }
      assert.match(model.text(), /Current model: mock:test/);

      const theme = capture();
      try { await handleCommand("/theme --session", ctx); } finally { theme.done(); }
      assert.match(theme.text(), /themes/);

      const skills = capture();
      try { await handleCommand("/skills", ctx); } finally { skills.done(); }
      assert.match(skills.text(), /when to use it/);
    } finally {
      setTheme(before);
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
