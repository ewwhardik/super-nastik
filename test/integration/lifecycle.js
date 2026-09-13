// Hooks, checkpoints and session history driven through the real agent loop. These
// three only earn their keep when they are wired to something, so every case here goes
// the long way round: a scripted model asks for a tool, and the file system afterwards
// is the assertion.
import fs from "node:fs/promises";
import path from "node:path";
import { touchedFiles } from "../../src/agent.js";
import { createSessionStore } from "../../src/session.js";
import { handleCommand } from "../../src/repl.js";
import { stripAnsi } from "../../src/theme.js";
import * as ui from "../../src/ui.js";

// A hook is a shell command, and the only interpreter this repository can rely on being
// present is the one running the test. `node -e` therefore stands in for the formatter
// or the guard a user would really write.
const node = (body) => `node -e ${JSON.stringify(body)}`;

async function writeHooks(dir, hooks) {
  const file = path.join(dir, ".super-nastik", "hooks.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(hooks, null, 2)}\n`, "utf8");
  return file;
}

// What the REPL prints, captured. ui.setSink observes every line the product writes,
// so listening there reads a command's whole answer back without a terminal.
function capture() {
  const lines = [];
  ui.setSink((text) => { lines.push(stripAnsi(text)); });
  return {
    text: () => lines.join(""),
    done: () => ui.setSink(null),
  };
}

// A readline stand-in for the one question /rewind asks. It records what was asked and
// answers immediately, which is what a person pressing y does.
function fakeReadline(answer) {
  const asked = [];
  let prompt = "";
  return {
    asked,
    getPrompt: () => prompt,
    setPrompt: (text) => { prompt = text; },
    question: (text, done) => { asked.push(stripAnsi(text)); done(answer); },
  };
}

export default function register(integration, { assert, mockProvider, scratch, makeAgent }) {
  integration("a pre-tool hook can refuse a tool, and the model is told why", async () => {
    const mock = await mockProvider([
      { content: "", toolCalls: [{ name: "write_file", args: { path: "src/new.js", content: "export const ok = 1;\n" } }] },
      { content: "The hook would not let me write that file." },
    ]);
    const dir = await scratch();
    try {
      await writeHooks(dir, [
        { event: "pre-tool", name: "no-writes", match: "write_file", run: node("console.log('this tree is read-only today'); process.exit(1)") },
      ]);
      const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
      await agent.send("add src/new.js");
      await assert.rejects(() => fs.readFile(path.join(dir, "src", "new.js"), "utf8"), "the file must not have been written");
      const told = agent.messages.filter((message) => message.role === "tool").map((message) => message.content).join("\n");
      assert.match(told, /no-writes/, "the model is told which hook stopped it");
      assert.match(told, /read-only today/, "and what the hook said");
      assert.match(told, /did not run/);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("a post-edit hook runs after the write it was waiting for", async () => {
    const mock = await mockProvider([
      { content: "", toolCalls: [{ name: "edit_file", args: { path: "src/app.js", old_string: "port = 3000", new_string: "port = 4000" } }] },
      { content: "Port changed." },
    ]);
    const dir = await scratch();
    try {
      await writeHooks(dir, [
        {
          event: "post-edit",
          name: "record",
          // No backtick and no dollar sign: the command reaches a real shell, and this
          // test would otherwise be testing the shell's expansion rather than the hook.
          run: node("require('fs').appendFileSync('hook.log', [process.env.NASTIK_EVENT, process.env.NASTIK_TOOL, process.env.NASTIK_FILE].join(' ') + String.fromCharCode(10))"),
        },
      ]);
      const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
      await agent.send("change the port to 4000");
      assert.match(await fs.readFile(path.join(dir, "src", "app.js"), "utf8"), /port = 4000/);
      const log = await fs.readFile(path.join(dir, "hook.log"), "utf8");
      assert.match(log, /^post-edit edit_file src[\\/]app\.js$/m, "the hook is told the event, the tool and the file");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("a hook is never handed the prompt on its command line", async () => {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    try {
      await writeHooks(dir, [
        { event: "user-prompt", name: "seen", run: node("require('fs').writeFileSync('prompt.txt', process.env.NASTIK_PROMPT || '')") },
      ]);
      const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
      // A prompt that would end the command and start another one if it were ever
      // interpolated. It has to arrive as data, whole, or this hook system is a way to
      // run anything a pasted message asks for.
      const nasty = "hello\"; touch pwned; echo \"";
      await agent.send(nasty);
      assert.equal(await fs.readFile(path.join(dir, "prompt.txt"), "utf8"), nasty);
      await assert.rejects(() => fs.stat(path.join(dir, "pwned")), "the prompt must not reach the shell as code");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("an edit is checkpointed first, and /rewind puts the file back", async () => {
    const mock = await mockProvider([
      { content: "", toolCalls: [{ name: "edit_file", args: { path: "src/app.js", old_string: "port = 3000", new_string: "port = 9999" } }] },
      { content: "Done." },
    ]);
    const dir = await scratch();
    const before = "export const port = 3000;\nexport const name = \"demo\";\n";
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      await agent.send("set the port to 9999");
      assert.match(await fs.readFile(path.join(dir, "src", "app.js"), "utf8"), /port = 9999/);

      const records = await agent.checkpoints.list();
      assert.ok(records.length >= 1, "a checkpoint is taken before the edit");
      assert.equal(records[0].tool, "edit_file");
      assert.ok(records[0].paths.some((rel) => rel.endsWith("src/app.js")));

      const rows = await agent.checkpoints.diff(records[0].id);
      assert.ok(rows.some((row) => row.changed), "the diff shows the file has moved on");

      // /rewind asks first, so the confirmation is answered here the way a person would.
      const shown = capture();
      const rl = fakeReadline("y");
      try {
        await handleCommand(`/rewind ${records[0].id}`, { agent, config, workspace, rl });
      } finally { shown.done(); }

      assert.match(rl.asked.join("\n"), /put 1 file back/);
      assert.match(shown.text(), /Rewound to/);
      assert.equal(await fs.readFile(path.join(dir, "src", "app.js"), "utf8"), before, "the file is exactly as the checkpoint found it");
      assert.equal(agent.messages.length, records[0].messages, "and the conversation is cut back to that moment");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("a session is written as it happens and /resume brings it back", async () => {
    const mock = await mockProvider([{ content: "The port is 3000." }, { content: "Still 3000." }]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const sessions = await createSessionStore({ workspace, config, coalesceMs: 0 });
      sessions.begin({});
      await agent.send("what port does the app use?");
      await sessions.record({ messages: agent.messages, usage: agent.usage, mode: config.mode, model: config.model, provider: agent.provider.kind });
      await sessions.flush();

      const listed = await sessions.list();
      assert.equal(listed.length, 1);
      assert.match(listed[0].title, /what port/i);
      assert.ok(listed[0].turns >= 1);

      // A fresh agent with an empty transcript, as a new window would have.
      const second = await makeAgent(dir, mock, { mode: "yolo" });
      const store = await createSessionStore({ workspace: second.workspace, config: second.config, coalesceMs: 0 });
      store.begin({});
      const shown = capture();
      try {
        await handleCommand(`/resume ${listed[0].id}`, {
          agent: second.agent, config: second.config, workspace: second.workspace, rl: null, sessions: store,
        });
      } finally { shown.done(); }

      assert.match(shown.text(), /Resumed/);
      assert.deepEqual(
        second.agent.messages.map((message) => message.role),
        agent.messages.map((message) => message.role),
        "the whole transcript comes back",
      );
      assert.equal(store.id, listed[0].id, "and the resumed session keeps writing to the same file");

      await second.agent.send("and now?");
      await store.record({ messages: second.agent.messages, usage: second.agent.usage, mode: second.config.mode, model: second.config.model, provider: second.agent.provider.kind });
      await store.flush();
      const after = await store.list();
      assert.equal(after.length, 1, "resuming does not leave a second transcript behind");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("the commands that report on all of this answer without a screen", async () => {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    try {
      await writeHooks(dir, [{ event: "post-edit", name: "fmt", run: "npm run format" }]);
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const ctx = { agent, config, workspace, rl: null };

      const hooks = capture();
      try { await handleCommand("/hooks", ctx); } finally { hooks.done(); }
      assert.match(hooks.text(), /fmt\s+post-edit/);
      assert.match(hooks.text(), /npm run format/);

      const checkpoints = capture();
      try { await handleCommand("/checkpoints", ctx); } finally { checkpoints.done(); }
      assert.match(checkpoints.text(), /Nothing has been snapshotted yet/);

      const memory = capture();
      try { await handleCommand("/memory add the port is 3000 in development", ctx); } finally { memory.done(); }
      assert.match(memory.text(), /Remembered/);

      const search = capture();
      try { await handleCommand("/memory search port", ctx); } finally { search.done(); }
      assert.match(search.text(), /the port is 3000/);

      const forgotten = capture();
      try { await handleCommand("/memory forget the port is 3000", ctx); } finally { forgotten.done(); }
      assert.match(forgotten.text(), /Forgot 1 note/);

      const skills = capture();
      try { await handleCommand("/skills", ctx); } finally { skills.done(); }
      assert.match(skills.text(), /No skills found/);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("the files a call is about are read from the arguments it really has", () => {
    assert.deepEqual(touchedFiles({ path: "src/a.js" }), ["src/a.js"]);
    assert.deepEqual(touchedFiles({ from: "a.js", to: "b.js" }), ["a.js", "b.js"]);
    assert.deepEqual(touchedFiles({ paths: ["a.js", "b.js", "a.js"] }), ["a.js", "b.js"]);
    assert.deepEqual(touchedFiles({ command: "rm -rf /" }), [], "an exec tool names no file");
    assert.deepEqual(touchedFiles(null), []);
  });
}
