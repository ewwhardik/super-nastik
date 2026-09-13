// Sessions: the transcript of a conversation on disk, the cheap writes that keep it current
// while the conversation runs, and the list a person picks from tomorrow. Every case builds a
// fresh temporary folder and points the store at it, so nothing here can read or change the
// real home directory.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MAX,
  TITLE_LIMIT,
  UNTITLED,
  createSessionStore,
  maxOf,
  newSessionId,
  sessionsDirOf,
  textOf,
  titleFrom,
  turnsOf,
} from "../../src/session.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const said = (role, text) => ({ role, content: text });

async function fixture(createWorkspace, { config: extraConfig = {}, coalesceMs } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-session-"));
  const project = path.join(base, "project");
  await fs.mkdir(project, { recursive: true });
  const stateDir = path.join(project, ".super-nastik");
  const sessionsDir = path.join(stateDir, "sessions");
  const workspace = await createWorkspace([project], { stateDir });
  const config = { paths: { projectDir: stateDir, sessions: sessionsDir }, ...extraConfig };
  const store = await createSessionStore({ workspace, config, ...(coalesceMs === undefined ? {} : { coalesceMs }) });
  return {
    base,
    project,
    stateDir,
    sessionsDir,
    workspace,
    config,
    store,
    put: (name, text) => fs.writeFile(path.join(store.dir, name), text, "utf8"),
    cleanup: () => fs.rm(base, { recursive: true, force: true }),
  };
}

export default function register(test, { assert, createWorkspace }) {
  test("a session that has begun writes its messages and its spend where they can be read back", async () => {
    const it = await fixture(createWorkspace);
    try {
      const begun = it.store.begin({});
      assert.ok(begun.id, "a session is given an id of its own");
      assert.equal(it.store.id, begun.id);
      const usage = { promptTokens: 120, completionTokens: 40, turns: 1, toolCalls: 2 };
      const result = await it.store.record({
        messages: [said("user", "What port does the app use?"), said("assistant", "3000.")],
        usage,
        mode: "ask",
        model: "mock:test",
        provider: "ollama",
      });
      assert.equal(result.ok, true);
      assert.equal(result.written, true);
      assert.equal(result.file, path.join(it.sessionsDir, `${begun.id}.json`));
      const loaded = await it.store.load(begun.id);
      assert.equal(loaded.messages.length, 2);
      assert.equal(loaded.messages[0].content, "What port does the app use?");
      assert.deepEqual(loaded.usage, usage);
      assert.equal(loaded.mode, "ask");
      assert.equal(loaded.model, "mock:test");
      assert.equal(loaded.provider, "ollama");
      assert.equal(loaded.title, "What port does the app use?");
      assert.equal(loaded.turns, 1);
    } finally { await it.cleanup(); }
  });

  test("recording the same conversation twice leaves the file exactly as it was", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      it.store.begin({ id: "steady001" });
      const payload = { messages: [said("user", "Say hello.")], usage: { promptTokens: 5 } };
      const first = await it.store.record(payload);
      assert.equal(first.written, true);
      const file = path.join(it.sessionsDir, "steady001.json");
      const before = await fs.stat(file);
      const again = await it.store.record(payload);
      assert.equal(again.written, false);
      assert.equal(again.reason, "unchanged");
      const after = await fs.stat(file);
      assert.equal(after.mtimeMs, before.mtimeMs, "nothing was written a second time");
    } finally { await it.cleanup(); }
  });

  test("a burst of turns becomes one write, and the last one is the one that lands", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 300 });
    try {
      it.store.begin({ id: "burst0001" });
      const first = await it.store.record({ messages: [said("user", "one")] });
      assert.equal(first.written, true, "the first turn is written straight away");
      const second = await it.store.record({ messages: [said("user", "one"), said("assistant", "two")] });
      const third = await it.store.record({ messages: [said("user", "one"), said("assistant", "two"), said("user", "three")] });
      assert.equal(second.written, false);
      assert.equal(second.coalesced, true);
      assert.equal(third.coalesced, true, "a second quick turn joins the write that is already waiting");
      assert.equal((await it.store.load("burst0001")).messages.length, 1, "nothing has been written yet");
      await sleep(600);
      const landed = await it.store.load("burst0001");
      assert.equal(landed.messages.length, 3, "the waiting write happens on its own");
      assert.equal(landed.messages[2].content, "three");
      const nothing = await it.store.flush();
      assert.equal(nothing.written, false);
      assert.equal(nothing.reason, "nothing was waiting to be written");
    } finally { await it.cleanup(); }
  });

  test("a flush writes the waiting turn without waiting for the timer", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 5000 });
    try {
      it.store.begin({ id: "flush0001" });
      await it.store.record({ messages: [said("user", "one")] });
      const held = await it.store.record({ messages: [said("user", "one"), said("assistant", "two")] });
      assert.equal(held.coalesced, true);
      const flushed = await it.store.flush();
      assert.equal(flushed.written, true);
      assert.equal(flushed.id, "flush0001");
      assert.equal((await it.store.load("flush0001")).messages.length, 2);
    } finally { await it.cleanup(); }
  });

  test("the session list is newest first and counts the turns of each one", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      it.store.begin({ id: "older0001" });
      await it.store.record({ messages: [said("user", "the older question")] });
      await sleep(15);
      it.store.begin({ id: "newer0001" });
      await it.store.record({
        messages: [said("user", "the newer question"), said("assistant", "an answer"), said("user", "and again")],
      });
      const rows = await it.store.list();
      assert.deepEqual(rows.map((row) => row.id), ["newer0001", "older0001"]);
      assert.equal(rows[0].turns, 2, "a turn is a thing the user asked for");
      assert.equal(rows[0].messages, 3);
      assert.equal(rows[1].turns, 1);
      assert.equal(rows[0].title, "the newer question");
      assert.ok(rows.every((row) => row.bytes > 0 && row.file));
      assert.deepEqual((await it.store.list({ limit: 1 })).map((row) => row.id), ["newer0001"]);
    } finally { await it.cleanup(); }
  });

  test("a list row carries the tokens spent and admits when the price is unknown", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      it.store.begin({ id: "spend0001" });
      await it.store.record({
        messages: [said("user", "count the tokens")],
        usage: { promptTokens: 1000, completionTokens: 500 },
        model: "a-model-nobody-has-priced",
        provider: "ollama",
      });
      const [row] = await it.store.list();
      assert.equal(row.tokens, 1500);
      assert.equal(row.costKnown, false);
      assert.equal(row.cost, 0);
    } finally { await it.cleanup(); }
  });

  test("the start of an id is enough to load a session, and an unknown one loads nothing", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      it.store.begin({ id: "alpha1234" });
      await it.store.record({ messages: [said("user", "remember me")] });
      const loaded = await it.store.load("alpha");
      assert.equal(loaded.id, "alpha1234");
      assert.equal(loaded.messages[0].content, "remember me");
      assert.equal(await it.store.load("omega"), null);
      assert.equal(await it.store.load(""), null);
    } finally { await it.cleanup(); }
  });

  test("the last session is the one that was written most recently", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      assert.equal(await it.store.loadLast(), null, "an empty folder has no last session");
      it.store.begin({ id: "first0001" });
      await it.store.record({ messages: [said("user", "the first question")] });
      await sleep(15);
      it.store.begin({ id: "second001" });
      await it.store.record({ messages: [said("user", "the second question")] });
      const last = await it.store.loadLast();
      assert.equal(last.id, "second001");
      assert.equal(last.title, "the second question");
    } finally { await it.cleanup(); }
  });

  test("carrying on an old session writes back into the same file", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      it.store.begin({ id: "resume001" });
      await it.store.record({ messages: [said("user", "where were we?")] });
      it.store.begin({ id: "other001" });
      await it.store.record({ messages: [said("user", "somewhere else")] });
      const resumed = await it.store.resume("resume0");
      assert.equal(resumed.ok, true);
      assert.equal(resumed.session.messages.length, 1);
      assert.equal(it.store.id, "resume001");
      await it.store.record({ messages: [said("user", "where were we?"), said("assistant", "right here")] });
      const loaded = await it.store.load("resume001");
      assert.equal(loaded.messages.length, 2);
      assert.equal(loaded.title, "where were we?", "the name it earned is the name it keeps");
      assert.equal((await it.store.list()).length, 2, "no new file was created");
      const missing = await it.store.resume("nothing-like-this");
      assert.equal(missing.ok, false);
      assert.match(missing.error, /No session starts with/);
    } finally { await it.cleanup(); }
  });

  test("a long first prompt becomes a title short enough to sit in a list", async () => {
    const long = "Please refactor the authentication middleware so that every request carries a trace identifier";
    const title = titleFrom([said("user", long)]);
    assert.ok(title.endsWith("..."), "the reader is told the title was cut");
    assert.ok(title.length <= TITLE_LIMIT + 3, `the title should be short, got ${title.length} characters`);
    assert.ok(long.startsWith(title.slice(0, -3)), "what is kept is the beginning of what was asked");
    assert.doesNotMatch(title, /\s\.\.\.$/, "the cut lands on a word, not in the middle of a gap");
    assert.equal(titleFrom([said("user", "Add a test")]), "Add a test", "a short prompt is left as it is");
  });

  test("a title is taken from the first thing the user asked, whatever shape the message is", async () => {
    assert.equal(titleFrom([said("assistant", "hello"), said("user", "  Fix   the   login   bug  ")]), "Fix the login bug");
    assert.equal(titleFrom([{ role: "user", content: [{ type: "text", text: "Add a test" }, { type: "image" }] }]), "Add a test");
    assert.equal(textOf({ content: "plain" }), "plain");
    assert.equal(textOf({ content: 42 }), "", "anything that is not text is ignored rather than stringified");
  });

  test("a session with nothing asked yet still has a name a person can point at", async () => {
    assert.equal(titleFrom([]), UNTITLED);
    assert.equal(titleFrom(null), UNTITLED);
    assert.equal(titleFrom([said("assistant", "I am ready.")]), UNTITLED);
    assert.equal(titleFrom([said("user", "   ")]), UNTITLED);
  });

  test("a session keeps the title it earned rather than renaming itself later", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      it.store.begin({});
      await it.store.record({ messages: [said("user", "Fix the login bug")] });
      // A compacted history can begin with a different prompt; the name must not move.
      await it.store.record({ messages: [said("user", "Summary of earlier work"), said("assistant", "noted")] });
      const loaded = await it.store.loadLast();
      assert.equal(loaded.title, "Fix the login bug");
    } finally { await it.cleanup(); }
  });

  test("a turn is counted as something the user asked for, unless the usage says otherwise", async () => {
    assert.equal(turnsOf([said("user", "one"), said("assistant", "a"), said("user", "two")]), 2);
    assert.equal(turnsOf([]), 0);
    assert.equal(turnsOf(null), 0);
    assert.equal(turnsOf([said("user", "one")], { turns: 9 }), 9, "a recorded count is trusted over a guess");
    assert.equal(turnsOf([said("user", "one")], { turns: 0 }), 1);
    assert.equal(turnsOf([said("user", "one")], { turns: "many" }), 1);
  });

  test("removing a session deletes its transcript and forgets it was the current one", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      it.store.begin({ id: "doomed001" });
      await it.store.record({ messages: [said("user", "delete me")] });
      const file = path.join(it.sessionsDir, "doomed001.json");
      const result = await it.store.remove("doomed");
      assert.equal(result.ok, true);
      assert.equal(result.id, "doomed001");
      assert.equal(result.title, "delete me");
      await assert.rejects(() => fs.access(file));
      assert.deepEqual(await it.store.list(), []);
      assert.equal(it.store.current, null, "the session that was removed is no longer being written to");
    } finally { await it.cleanup(); }
  });

  test("removing a session nobody has says so instead of failing quietly", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      const result = await it.store.remove("nothing");
      assert.equal(result.ok, false);
      assert.match(result.error, /No session starts with "nothing"/);
      const empty = await it.store.remove("  ");
      assert.match(empty.error, /Which session\?/);
    } finally { await it.cleanup(); }
  });

  test("pruning keeps the newest transcripts and removes the rest", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      for (const id of ["one000001", "two000001", "three0001"]) {
        it.store.begin({ id });
        await it.store.record({ messages: [said("user", `question from ${id}`)] });
        await sleep(12);
      }
      const result = await it.store.prune(1);
      assert.equal(result.removed, 2);
      assert.deepEqual(result.ids.sort(), ["one000001", "two000001"]);
      assert.deepEqual((await it.store.list()).map((row) => row.id), ["three0001"]);
    } finally { await it.cleanup(); }
  });

  test("a transcript that cannot be read is skipped and the problem is reported", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      it.store.begin({ id: "good00001" });
      await it.store.record({ messages: [said("user", "a real conversation")] });
      await it.put("broken001.json", "{ this was never valid");
      const rows = await it.store.list();
      assert.deepEqual(rows.map((row) => row.id), ["good00001"], "the good transcript still lists");
      assert.ok(
        it.store.problems.some((problem) => /broken001\.json could not be read, so it was skipped/.test(problem)),
        `the problem should be reported, saw ${JSON.stringify(it.store.problems)}`,
      );
    } finally { await it.cleanup(); }
  });

  test("a file that is not a transcript at all is skipped rather than half believed", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      await it.put("shapeless.json", JSON.stringify({ id: "shapeless", messages: "all of them" }));
      assert.deepEqual(await it.store.list(), []);
      assert.ok(it.store.problems.some((problem) => /shapeless\.json is not a valid transcript/.test(problem)));
    } finally { await it.cleanup(); }
  });

  test("a store that cannot write keeps the conversation going and says why nothing is saved", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-session-off-"));
    try {
      const project = path.join(base, "project");
      await fs.mkdir(project, { recursive: true });
      // The folder is asked for inside a plain file, so it can never be created.
      const blocker = path.join(base, "blocker");
      await fs.writeFile(blocker, "this is a file, not a folder\n", "utf8");
      const workspace = await createWorkspace([project], { stateDir: path.join(project, ".super-nastik") });
      const store = await createSessionStore({ workspace, config: { paths: { sessions: path.join(blocker, "sessions") } } });
      assert.equal(store.enabled, false);
      assert.equal(store.problems.length, 1);
      assert.match(store.problems[0], /Session history is turned off/);
      store.begin({ id: "nowhere01" });
      const result = await store.record({ messages: [said("user", "does this survive?")] });
      assert.equal(result.ok, false);
      assert.equal(result.written, false);
      assert.match(result.error, /the project folder is not writable/);
      assert.deepEqual(await store.list(), []);
      assert.equal(await store.loadLast(), null);
      assert.deepEqual(await store.prune(1), { removed: 0, ids: [] });
      const removed = await store.remove("nowhere01");
      assert.equal(removed.ok, false);
      assert.match(removed.error, /the project folder is not writable/);
    } finally { await fs.rm(base, { recursive: true, force: true }); }
  });

  test("the transcript folder and the limit both follow the configuration", async () => {
    const it = await fixture(createWorkspace);
    try {
      assert.equal(it.store.dir, it.sessionsDir);
      assert.equal(sessionsDirOf(it.workspace, it.config), it.sessionsDir);
      assert.equal(sessionsDirOf(it.workspace, { paths: { projectDir: it.stateDir } }), it.sessionsDir);
      assert.equal(sessionsDirOf(it.workspace, null), it.sessionsDir, "the workspace state folder is the fallback");
      assert.equal(maxOf({}), DEFAULT_MAX);
      assert.equal(maxOf({ maxSessions: "not a number" }), DEFAULT_MAX);
      assert.equal(maxOf({ maxSessions: 0 }), DEFAULT_MAX);
      assert.equal(maxOf({ maxSessions: 12.7 }), 12);
    } finally { await it.cleanup(); }
  });

  test("an id is short, sortable and safe to use as a file name", async () => {
    const early = newSessionId(1_000_000_000_000);
    const later = newSessionId(2_000_000_000_000);
    assert.ok(early < later, `${early} should sort before ${later}`);
    assert.match(newSessionId(), /^[0-9a-z]+$/);
    assert.ok(newSessionId().length <= 12);
  });

  test("recording without beginning a session first starts one rather than losing the turn", async () => {
    const it = await fixture(createWorkspace, { coalesceMs: 0 });
    try {
      const result = await it.store.record({ messages: [said("user", "straight in")] });
      assert.equal(result.ok, true);
      assert.equal(result.written, true);
      assert.ok(it.store.id, "a session was begun on the caller's behalf");
      const loaded = await it.store.loadLast();
      assert.equal(loaded.id, result.id);
      assert.equal(loaded.title, "straight in");
    } finally { await it.cleanup(); }
  });
}

