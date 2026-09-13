// The five parts of the agent that outlive a turn, driven through the commands a person
// actually types. Each store is built the way the REPL builds it, handed to handleCommand
// in the same ctx shape, and the assertion is what the command printed plus what is on
// disk afterwards. Nothing here mocks a store: the point of the suite is the wiring.
import fs from "node:fs/promises";
import path from "node:path";
import { handleCommand } from "../../src/repl.js";
import { stripAnsi } from "../../src/theme.js";
import * as ui from "../../src/ui.js";
import { createLearningStore } from "../../src/learn.js";
import { createSoulStore } from "../../src/soul.js";
import { createRecallStore } from "../../src/recall.js";
import { createJobRunner, builtinJobs } from "../../src/jobs.js";
import { createSoma } from "../../src/soma.js";
import { knowledgeTools } from "../../src/tools/knowledge.js";

function capture() {
  const lines = [];
  ui.setSink((text) => { lines.push(stripAnsi(text)); });
  return { text: () => lines.join(""), done: () => ui.setSink(null) };
}

// What one command printed, with the sink always released even when the command threw.
async function say(command, ctx) {
  const heard = capture();
  try { await handleCommand(command, ctx); } finally { heard.done(); }
  return heard.text();
}

// One saved transcript, in the shape session.js writes and recall.js reads.
async function writeSession(dir, id, title, said) {
  const file = path.join(dir, ".super-nastik", "sessions", `${id}.json`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify({
    v: 1,
    id,
    at: "2026-08-01T09:00:00.000Z",
    updatedAt: "2026-08-01T09:30:00.000Z",
    title,
    turns: said.length,
    messages: said.map((text, index) => ({ role: index % 2 ? "assistant" : "user", content: text })),
  })}\n`, "utf8");
  return file;
}

export default function register(integration, { assert, mockProvider, scratch, makeAgent }) {
  // A ctx with all five stores, built exactly as startRepl builds them so a change to one
  // of those constructors breaks this suite rather than only breaking a real session.
  async function fixture(overrides = {}) {
    const mock = await mockProvider([{ content: "Nothing to do." }]);
    const dir = await scratch();
    const { agent, config, workspace } = await makeAgent(dir, mock, { mode: "yolo", ...overrides });
    const learning = await createLearningStore({ workspace, config });
    const soul = await createSoulStore({ workspace, config });
    const recall = await createRecallStore({ workspace, config });
    const soma = await createSoma({ workspace, config });
    const jobs = await createJobRunner({
      workspace,
      config,
      jobs: builtinJobs({ recall, learning, soul }),
      idle: () => 10 * 60_000,
      busy: () => false,
    });
    agent.attach({ learning, soul, recall, soma });
    const ctx = {
      agent, config, workspace, rl: null, learning, soul, recall, soma, jobs,
      measure: async () => {},
      drawStatus: () => {},
    };
    return {
      dir,
      ctx,
      agent,
      learning,
      soul,
      recall,
      soma,
      jobs,
      cleanup: async () => {
        jobs.stop();
        await mock.close();
        await fs.rm(dir, { recursive: true, force: true });
      },
    };
  }

  integration("/learn reports what the project has taught it, and accepting writes a skill", async () => {
    const it = await fixture();
    try {
      const empty = await say("/learn", it.ctx);
      assert.match(empty, /Nothing has been noticed yet/);

      // Three runs of the same shape is what the loop is looking for, so three episodes are
      // recorded the way the agent records them: begin, one call per tool, then finish. The
      // verify call is what makes each one a *verified* success, which is the only kind the
      // loop is willing to distil.
      for (let round = 0; round < 3; round += 1) {
        const run = it.learning.begin({ request: "run the checks after editing the parser", mode: "auto", model: "test" });
        run.tool({ name: "read_file", ok: true, files: ["src/parser.js"] });
        run.tool({ name: "edit_file", ok: true, files: ["src/parser.js"] });
        run.tool({ name: "verify", ok: true, args: { command: "node test/check.js" }, summary: "passed" });
        const saved = await run.finish({ rounds: 3, ms: 1200 });
        assert.equal(saved.ok, true);
        assert.equal(saved.episode.outcome, "worked", "a run that ended in a passing check is a verified success");
      }

      const offered = await say("/learn", it.ctx);
      assert.match(offered, /waiting for you/);
      const proposals = await it.learning.propose({});
      assert.ok(proposals.length >= 1, "three runs of one shape should be worth offering");

      const shown = await say(`/learn show ${proposals[0].name}`, it.ctx);
      assert.match(shown, /when/i);

      const kept = await say(`/learn accept ${proposals[0].name}`, it.ctx);
      assert.match(kept, /Wrote /);
      const ledger = await it.learning.knacks();
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].name, proposals[0].name);
      assert.ok(await fs.stat(ledger[0].file).then(() => true).catch(() => false), "the skill file should be on disk");

      const undone = await say(`/learn revert ${proposals[0].name}`, it.ctx);
      assert.match(undone, /Removed /);
      assert.equal((await it.learning.knacks()).length, 0);
    } finally { await it.cleanup(); }
  });

  integration("/soul writes a standing instruction and offers it to the prompt", async () => {
    const it = await fixture();
    try {
      const empty = await say("/soul", it.ctx);
      assert.match(empty, /No documents yet/);

      const written = await say("/soul add project this project ships as a single zero-dependency package", it.ctx);
      assert.match(written, /Added to|Started/);
      assert.match(await it.soul.textOf("project"), /zero-dependency package/);

      const again = await say("/soul add project this project ships as a single zero-dependency package", it.ctx);
      assert.match(again, /already says that/);

      const listed = await say("/soul", it.ctx);
      assert.match(listed, /project/);
      assert.match(listed, /Every session begins with these/);

      // A suggestion is not a write: it waits until it is accepted, and then it is one.
      const offered = await it.soul.suggest({ target: "soul", text: "always run the project's own check before saying a change works", why: "it has been asked for twice" });
      assert.equal(offered.ok, true);
      const waiting = await say("/soul pending", it.ctx);
      assert.match(waiting, /always run the project's own check/);
      const accepted = await say(`/soul accept ${offered.proposal.id}`, it.ctx);
      assert.match(accepted, /Added to/);
      assert.match(await it.soul.textOf("soul"), /always run the project's own check/);
      assert.equal((await it.soul.pending()).length, 0);

      // The block that goes into the prompt is built from those documents, which is the
      // only reason any of this matters.
      assert.match(await it.soul.block(), /zero-dependency package/);
    } finally { await it.cleanup(); }
  });

  integration("/recall searches what was said in past sessions, once it has been indexed", async () => {
    const it = await fixture();
    try {
      await writeSession(it.dir, "s-one", "the websocket retry loop", [
        "why does the websocket reconnect twice on a dropped frame",
        "because the retry timer is not cleared when the socket closes; we settled on clearing it in the close handler",
      ]);
      await writeSession(it.dir, "s-two", "picking a database", [
        "postgres or sqlite for this",
        "sqlite, because the product has to run with no server at all",
      ]);

      const cold = await say("/recall websocket retry", it.ctx);
      assert.match(cold, /Nothing in 0 indexed sessions|behind/);

      const built = await say("/recall index", it.ctx);
      assert.match(built, /2 sessions read/);

      const found = await say("/recall websocket retry", it.ctx);
      assert.match(found, /the websocket retry loop/);
      assert.match(found, /retry timer/);

      const status = await say("/recall", it.ctx);
      assert.match(status, /2 of 2 sessions indexed/);
      assert.match(status, /picking a database/);

      const missing = await say("/recall kubernetes ingress", it.ctx);
      assert.match(missing, /Nothing in 2 indexed sessions matches/);

      const gone = await say("/recall forget", it.ctx);
      assert.match(gone, /Removed/);
      // Forgetting the index must not touch the transcripts it was built from.
      assert.ok(await fs.stat(path.join(it.dir, ".super-nastik", "sessions", "s-one.json")).then(() => true).catch(() => false));
    } finally { await it.cleanup(); }
  });

  integration("/jobs lists the upkeep, runs one when asked, and switches one off", async () => {
    const it = await fixture();
    try {
      const listed = await say("/jobs", it.ctx);
      assert.match(listed, /recall-index/);
      assert.match(listed, /learn-review/);

      const ran = await say("/jobs run recall-index", it.ctx);
      assert.match(ran, /recall-index|up to date|covers every session/i);
      const after = await it.jobs.report({});
      assert.equal(after.jobs.find((job) => job.name === "recall-index").runs, 1);

      const off = await say("/jobs off recall-index", it.ctx);
      assert.match(off, /switched off/);
      const quiet = await it.jobs.tick({ idleMs: 60 * 60_000, busy: false });
      assert.ok(!quiet.ran.some((row) => row.name === "recall-index"), "a job switched off should not run on a tick");

      const on = await say("/jobs on recall-index", it.ctx);
      assert.match(on, /switched on/);

      const wrong = await say("/jobs run nothing-by-that-name", it.ctx);
      assert.match(wrong, /no job by that name/i);
    } finally { await it.cleanup(); }
  });

  integration("/soma explains how the session is going and what it is holding back", async () => {
    const it = await fixture();
    try {
      const calm = await say("/soma", it.ctx);
      assert.match(calm, /Nothing is being held back/);
      assert.match(calm, /temperature/);

      // Three failed tool calls is enough strain to move a dial, and the point of the
      // command is that it says which one moved and why in plain words.
      for (let round = 0; round < 3; round += 1) it.soma.knock({});
      const strained = await say("/soma", it.ctx);
      assert.doesNotMatch(strained, /Nothing is being held back/);
      assert.match(strained, /gone wrong/);

      const rested = await say("/soma rest", it.ctx);
      assert.match(rested, /Rested/);
      const report = await it.soma.report({});
      assert.ok(report.strain < 3, "resting should leave the next stretch nearer the middle");

      const gone = await say("/soma forget", it.ctx);
      assert.match(gone, /Forgot every reading|nothing recorded/i);
    } finally { await it.cleanup(); }
  });

  integration("a command whose feature is switched off says which setting turns it on", async () => {
    const it = await fixture();
    try {
      // This is what startRepl hands over when the setting is false: null, not a store that
      // quietly does nothing. The command has to be readable in that state.
      const dark = { ...it.ctx, learning: null, soul: null, recall: null, soma: null, jobs: null };
      assert.match(await say("/learn", dark), /learn is off.*\/set learn true/s);
      assert.match(await say("/soul", dark), /soul is off.*\/set soul true/s);
      assert.match(await say("/recall anything", dark), /recall is off.*\/set recall true/s);
      assert.match(await say("/jobs", dark), /jobs is off.*\/set jobs true/s);
      assert.match(await say("/soma", dark), /soma is off.*\/set soma true/s);
    } finally { await it.cleanup(); }
  });

  integration("the model reaches the same stores through its own tools", async () => {
    const it = await fixture();
    try {
      await writeSession(it.dir, "s-three", "the retry decision", [
        "should the uploader retry forever",
        "no, we settled on three attempts and then a plain error",
      ]);
      await it.recall.refresh({});

      const context = it.agent.toolContext(undefined);
      assert.equal(context.recall, it.recall, "a tool must read the index the session is using");
      assert.equal(context.soul, it.soul);

      const search = knowledgeTools.find((tool) => tool.name === "recall_sessions");
      const found = await search.run({ query: "uploader retry" }, context);
      assert.equal(found.ok, true);
      assert.match(found.output, /three attempts/);
      assert.match(found.output, /not from this one/, "a recovered passage must be labelled as an earlier conversation");

      const status = await search.run({}, context);
      assert.match(status.output, /1 past session/);

      const suggest = knowledgeTools.find((tool) => tool.name === "suggest_standing");
      const offered = await suggest.run({ text: "retry three times, then report a plain error", target: "soul", reason: "it was settled once already" }, context);
      assert.equal(offered.ok, true);
      assert.match(offered.output, /waiting on \/soul pending/);
      // The tool offers; it does not write. That is the whole distinction from remember.
      assert.equal((await it.soul.textOf("soul")).trim(), "");
      assert.equal((await it.soul.pending()).length, 1);

      const twice = await suggest.run({ text: "retry three times, then report a plain error", target: "soul" }, context);
      assert.equal(twice.data.skipped, "pending");

      const accepted = await it.soul.accept((await it.soul.pending())[0]);
      assert.equal(accepted.ok, true);
      assert.match(await it.soul.textOf("soul"), /retry three times/);
    } finally { await it.cleanup(); }
  });

  integration("a tool that reaches a switched-off store says so instead of failing", async () => {
    const it = await fixture();
    try {
      const context = { ...it.agent.toolContext(undefined), recall: null, soul: null };
      const search = knowledgeTools.find((tool) => tool.name === "recall_sessions");
      const answer = await search.run({ query: "anything" }, context);
      assert.equal(answer.ok, false);
      assert.match(answer.output, /switched off/);

      const suggest = knowledgeTools.find((tool) => tool.name === "suggest_standing");
      const offered = await suggest.run({ text: "something worth keeping" }, context);
      assert.equal(offered.ok, false);
      assert.match(offered.output, /switched off/);
    } finally { await it.cleanup(); }
  });
}
