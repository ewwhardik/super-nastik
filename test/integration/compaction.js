// Compaction and the team, driven through the real thing: a scripted model, a real
// agent, and the real /compact and /team commands. The unit suite proves where the cut
// lands; these cases prove the cut is actually taken, that what the model is then sent
// is legal, and that a team's findings come back into the conversation rather than
// scrolling past.
import fs from "node:fs/promises";
import { handleCommand } from "../../src/repl.js";
import { stripAnsi } from "../../src/theme.js";
import * as ui from "../../src/ui.js";

// What the command printed. ui.setSink observes every line the product writes, so this
// reads a whole answer back without a terminal anywhere near it. The wrapping is
// collapsed on the way out: the product folds a long line to the terminal width, and a
// case asserting on a sentence should not fail because the sentence folded elsewhere.
function capture() {
  const lines = [];
  ui.setSink((text) => { lines.push(stripAnsi(text)); });
  return {
    text: () => lines.join("").replace(/\s+/g, " "),
    done: () => ui.setSink(null),
  };
}

// A conversation long enough to be worth summarising. Each message is deliberately fat,
// because the automatic pass is triggered by tokens rather than by turns.
function longHistory(count = 12, filler = 200) {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 ? "assistant" : "user",
    content: `turn ${index}: ${"filler ".repeat(filler)}`,
  }));
}

export default function register(integration, { assert, mockProvider, scratch, makeAgent }) {
  integration("a full window is summarised before the turn goes out, not after it fails", async () => {
    const mock = await mockProvider([
      { content: "We read src/app.js, found the port was 3000, and changed it to 4000. Nothing is outstanding." },
      { content: "The port is 4000." },
    ]);
    const dir = await scratch();
    try {
      const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.config.numCtx = 4096;
      agent.messages = longHistory();
      const result = await agent.send("what is the port now?");

      assert.equal(agent.compactions, 1, "the history should have been summarised exactly once");
      assert.match(agent.messages[0].content, /^Summary of the earlier part of this session:/);
      assert.ok(agent.messages.length < 13, `the history should be shorter than it was, got ${agent.messages.length}`);
      assert.match(result.text, /4000/, "and the turn the user asked for still answers");

      // The first request is the summary request: one message, no tools, nothing else.
      assert.equal(mock.seen[0].messages.length, 1);
      assert.match(mock.seen[0].messages[0].content, /Summarise this coding session/);
      assert.match(mock.seen[0].messages[0].content, /turn 0:/, "the summariser is shown the part being replaced");

      // The turn itself carries the summary and not the messages it replaced.
      const wire = JSON.stringify(mock.seen[1].messages);
      assert.match(wire, /Summary of the earlier part of this session/);
      assert.ok(!wire.includes("turn 0:"), "the summarised messages must not still be on the wire");
      assert.ok(!wire.includes("turn 1:"));
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("autoCompact false leaves a full window alone, because the user said to", async () => {
    const mock = await mockProvider([{ content: "Answered without summarising anything." }]);
    const dir = await scratch();
    try {
      const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.config.numCtx = 4096;
      agent.config.autoCompact = false;
      agent.messages = longHistory();
      await agent.send("answer anyway");

      assert.equal(agent.compactions, 0, "nothing should have been summarised");
      assert.equal(mock.seen.length, 1, "only the turn itself should have gone out");
      assert.match(agent.messages[0].content, /^turn 0:/, "the oldest message is still the oldest message");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("a short conversation is not summarised, however small the window is", async () => {
    const mock = await mockProvider([{ content: "Nothing to summarise." }]);
    const dir = await scratch();
    try {
      const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.config.numCtx = 2048; // smaller than the system prompt alone
      await agent.send("hello");
      assert.equal(agent.compactions, 0, "summarising two messages costs more than it saves");
      assert.equal(mock.seen.length, 1);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("/compact summarises the older half and says what it kept", async () => {
    const mock = await mockProvider([
      { content: "We read src/app.js, found the port was 3000 and changed it to 4000." },
    ]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.messages = longHistory(8, 4);
      const shown = capture();
      try {
        await handleCommand("/compact", { agent, config, workspace, rl: null });
      } finally { shown.done(); }

      const output = shown.text();
      assert.match(output, /Summarised 2 messages into 13 words/);
      assert.match(output, /keeping the last 6 messages as they were/);
      assert.match(output, /\/compact all summarises the recent turns too/, "the fuller option is offered rather than hidden");
      assert.equal(agent.messages.length, 7, "one summary plus the six kept turns");
      assert.match(agent.messages[0].content, /port was 3000/);
      assert.match(agent.messages[1].content, /^turn 2:/, "the kept tail starts where the cut was");
      assert.equal(agent.compactions, 1);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("/compact all replaces the recent turns too, and does not offer what it just did", async () => {
    const mock = await mockProvider([{ content: "The whole session, in one line." }]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.messages = longHistory(8, 4);
      const shown = capture();
      try {
        await handleCommand("/compact all", { agent, config, workspace, rl: null });
      } finally { shown.done(); }

      const output = shown.text();
      assert.match(output, /Summarised 8 messages into 6 words/);
      assert.ok(!/keeping the last/.test(output), "there is no tail left to mention");
      assert.ok(!/\/compact all summarises/.test(output), "the hint is pointless once it has been taken");
      assert.equal(agent.messages.length, 1, "the summary is the whole history now");
      assert.match(agent.messages[0].content, /in one line/);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("/compact on a short conversation says so instead of spending a request", async () => {
    const mock = await mockProvider([{ content: "should never be asked for" }]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.messages = longHistory(2, 2);
      const shown = capture();
      try {
        await handleCommand("/compact", { agent, config, workspace, rl: null });
      } finally { shown.done(); }
      assert.match(shown.text(), /not enough history to compact yet/);
      assert.equal(mock.seen.length, 0, "no request should have been made");
      assert.equal(agent.messages.length, 2, "and nothing should have been touched");
      assert.equal(agent.compactions, 0);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // ─── an unlimited window ──────────────────────────────────────────────────────
  //
  // The promise is that nothing is rewritten behind the user's back and nothing is
  // invented on the way to the provider. Both are only really provable here, with a
  // server on a socket reading the body that actually arrived.

  integration("an unlimited window is never summarised behind the user's back", async () => {
    const mock = await mockProvider([{ content: "Answered with the whole transcript." }]);
    const dir = await scratch();
    try {
      const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.config.numCtx = "max";
      agent.messages = longHistory();
      await agent.send("answer with all of it");

      assert.equal(agent.compactions, 0, "there is no fraction of an unlimited window to be past");
      assert.equal(mock.seen.length, 1, "so no summary request should have gone out either");
      const wire = JSON.stringify(mock.seen[0].messages);
      assert.match(wire, /turn 0:/, "the oldest message is still on the wire, in full");
      assert.match(wire, /turn 11:/);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("the window on the wire is a measured integer, never Infinity or null", async () => {
    // The failure this catches is silent: Number("max") is NaN, JSON.stringify(NaN) is
    // null, and an Ollama server reading a null num_ctx quietly uses its own default.
    //
    // What the measured figure comes out as depends on the machine running the suite, so
    // the guarded case asserts the shape and the guard-off case asserts the number: with
    // the guard off nothing is measured, and the model's stated length is the answer
    // wherever this runs.
    const mock = await mockProvider([{ content: "Fine." }, { content: "Fine again." }], {
      show: {
        capabilities: ["tools"],
        details: { family: "llama", parameter_size: "7B", quantization_level: "Q4_K_M" },
        model_info: {
          "general.architecture": "llama",
          "llama.context_length": 32768,
          "llama.block_count": 32,
          "llama.embedding_length": 4096,
          "llama.attention.head_count": 32,
          "llama.attention.head_count_kv": 8,
        },
      },
    });
    const dir = await scratch();
    try {
      const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.config.numCtx = "max";
      await agent.send("hello");

      const guarded = mock.seen[0].options || {};
      assert.equal(typeof guarded.num_ctx, "number", `num_ctx arrived as ${JSON.stringify(guarded.num_ctx)}`);
      assert.ok(Number.isInteger(guarded.num_ctx), "a window has to be a whole number of tokens");
      assert.ok(guarded.num_ctx >= 1024, `a window has to be usable, got ${guarded.num_ctx}`);
      assert.ok(guarded.num_ctx <= 32_768, "and never more than the length the model states");
      const body = JSON.stringify(mock.seen[0]);
      assert.ok(!body.includes("null"), "a null anywhere in the body is a number that failed to resolve");
      assert.ok(!body.includes("Infinity"), "and Infinity is not something a server can read");

      agent.config.contextGuard = false;
      await agent.send("hello again");
      assert.equal(mock.seen[1].options.num_ctx, 32_768, "with nothing measuring, the model's own length is what is asked for");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("an unlimited reply cap is spelled the way the server understands it", async () => {
    const mock = await mockProvider([{ content: "Keeping going until done." }]);
    const dir = await scratch();
    try {
      const { agent } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.config.maxTokens = "max";
      await agent.send("write me a long answer");
      assert.equal(mock.seen[0].options.num_predict, -1, "Ollama spells no reply cap as minus one");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("a hand-run /compact under an unlimited window reports tokens, not a percentage", async () => {
    // The window it was a percentage *of* does not exist, so the sentence has to change
    // rather than print the null that a missing percentage would leave behind.
    const mock = await mockProvider([{ content: "The earlier turns, in one line." }]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      agent.config.numCtx = "max";
      agent.messages = longHistory(8, 4);
      const shown = capture();
      try {
        await handleCommand("/compact", { agent, config, workspace, rl: null });
      } finally { shown.done(); }

      const output = shown.text();
      assert.match(output, /Summarised 2 messages into 6 words/, "asking for it by hand still works");
      assert.match(output, /tokens smaller/, "and it says what it actually saved");
      assert.ok(!output.includes("null"), "a percentage that is not there must not be printed as null");
      assert.ok(!/% of the window/.test(output), "there is no window to be a percentage of");
      assert.equal(agent.compactions, 1);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // ─── /team ────────────────────────────────────────────────────────────────────

  integration("/team runs real teammates and brings their reports back into the conversation", async () => {
    const mock = await mockProvider([
      { content: "src/app.js line 1 sets the port, and nothing else reads it." },
      { content: "Nothing wrong with it; the name export is unused though." },
    ]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const shown = capture();
      try {
        await handleCommand("/team explorer,reviewer where is the port set", { agent, config, workspace, rl: null });
      } finally { shown.done(); }

      const output = shown.text();
      assert.match(output, /2 teammates on: where is the port set/);
      assert.match(output, /2 of 2 teammates finished/);
      assert.match(output, /explorer/);
      assert.match(output, /reviewer/);

      assert.equal(agent.blackboard.size, 2, "every report is posted to the shared board");
      assert.deepEqual(
        new Set(agent.blackboard.read({ limit: 10 }).map((note) => note.role)),
        new Set(["explorer", "reviewer"]),
      );

      // The reports have to reach the model, or the user has to summarise them by hand.
      const injected = agent.messages[agent.messages.length - 2];
      const acknowledged = agent.messages[agent.messages.length - 1];
      assert.equal(injected.role, "user");
      assert.equal(acknowledged.role, "assistant", "the roles have to stay alternating for the next turn");
      assert.match(injected.content, /I ran a team of sub-agents on: where is the port set/);
      assert.match(injected.content, /sets the port/);
      assert.match(injected.content, /name export is unused/);
      assert.match(injected.content, /Work from these reports/);

      assert.ok(agent.usage.promptTokens > 0, "the teammates' spend is folded into the session bill");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("/team --pipeline hands each teammate the report before it", async () => {
    const mock = await mockProvider([
      { content: "The status bar is repainted from drawStatus in repl.js." },
      { content: "Step one: move the repaint behind a resize listener." },
    ]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const shown = capture();
      try {
        await handleCommand("/team explorer,planner --pipeline why does the status bar flicker", { agent, config, workspace, rl: null });
      } finally { shown.done(); }

      assert.match(shown.text(), /one after another, each briefed with the reports before it/);
      assert.equal(mock.seen.length, 2, "a pipeline is one request per teammate, in order");

      // The point of a pipeline: the second teammate is briefed with the first one's
      // finding, without either of them holding the other's transcript.
      const briefed = JSON.stringify(mock.seen[1].messages);
      assert.match(briefed, /repainted from drawStatus/, "the planner should have been shown what the explorer found");
      assert.match(briefed, /Notes your teammates have already posted/);
      assert.match(briefed, /working towards: why does the status bar flicker/);

      const first = JSON.stringify(mock.seen[0].messages);
      assert.ok(!first.includes("move the repaint behind"), "the first teammate cannot have seen a report that did not exist yet");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("/team with nothing after it explains the roles and the board", async () => {
    const mock = await mockProvider([]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const shown = capture();
      try {
        await handleCommand("/team", { agent, config, workspace, rl: null });
      } finally { shown.done(); }

      const output = shown.text();
      for (const role of ["explorer", "planner", "coder", "reviewer", "tester", "security", "docs"]) {
        assert.ok(output.includes(role), `${role} should be offered`);
      }
      assert.match(output, /The shared board is empty/);
      assert.match(output, /3 at a time/, "the concurrency in force is named, not left to be guessed at");
      assert.match(output, /--pipeline/);
      assert.equal(mock.seen.length, 0, "asking what a team is must not run one");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("/team refuses a role it does not have, and a task it was not given", async () => {
    const mock = await mockProvider([]);
    const dir = await scratch();
    try {
      const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo" });
      const ctx = { agent, config, workspace, rl: null };

      const wrong = capture();
      try { await handleCommand("/team wizard find the bug", ctx); } finally { wrong.done(); }
      assert.match(wrong.text(), /No role called wizard/);
      assert.match(wrong.text(), /The roles are explorer, planner, coder/);

      const empty = capture();
      try { await handleCommand("/team explorer", ctx); } finally { empty.done(); }
      assert.match(empty.text(), /Say what the team should work on: \/team explorer/);

      assert.equal(mock.seen.length, 0, "neither mistake should have spawned anyone");
      assert.equal(agent.messages.length, 0, "and neither should have touched the conversation");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}



