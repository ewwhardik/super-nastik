// Fitting the agent to the model, end to end: a fake Ollama daemon reports real GGUF
// metadata over HTTP, the provider reads it, the tuner works out what would fit, and
// only an explicit acceptance changes anything. The machine is supplied so the answer
// is the same on a laptop and on a build server.
import { describeLoadedModel, machineProfile, tune } from "../../src/tune.js";
import { announceTuning, tuneSession, tuningReport } from "../../src/repl.js";
import { stripAnsi } from "../../src/theme.js";
import { DEFAULTS } from "../../src/config.js";

const GIB = 1024 ** 3;
const box = (totalGb, freeGb) => machineProfile({
  env: { totalBytes: totalGb * GIB, freeBytes: freeGb * GIB, cpus: 8, platform: "linux", arch: "x64" },
});

// A 7B coder at Q4_K_M, as Ollama describes one: architecture-prefixed keys, a
// grouped-query head count, and the window it was trained for.
const SHOW = {
  model_info: {
    "general.architecture": "qwen2",
    "general.parameter_count": 7_615_616_512,
    "qwen2.block_count": 28,
    "qwen2.attention.head_count": 28,
    "qwen2.attention.head_count_kv": 4,
    "qwen2.embedding_length": 3584,
    "qwen2.context_length": 32768,
  },
  details: { family: "qwen2", parameter_size: "7.6B", quantization_level: "Q4_K_M" },
  capabilities: ["completion", "tools"],
  parameters: "num_ctx                        4096\nstop                           \"<|im_end|>\"",
};

const PS = {
  models: [{
    name: "mock:test",
    size: 5_600_000_000,
    size_vram: 5_600_000_000,
    context_length: 4096,
    expires_at: "2026-01-01T00:00:00Z",
  }],
};

export default function register(integration, { assert, mockProvider, scratch, makeAgent }) {
  integration("the loaded model is read from the daemon, not guessed from its name", async () => {
    const mock = await mockProvider([{ content: "ok" }], { show: SHOW, ps: PS });
    const dir = await scratch();
    try {
      const { agent, config } = await makeAgent(dir, mock);
      const profile = await describeLoadedModel({ provider: agent.provider, config });
      assert.equal(profile.source, "ollama /api/show");
      assert.equal(profile.layers, 28, "the block count came over the wire");
      assert.equal(profile.kvHeads, 4, "and so did the grouped-query head count");
      assert.equal(profile.headDim, 128, "3584 / 28 is the head dimension");
      assert.equal(profile.params, 7_615_616_512);
      assert.equal(profile.trainedContext, 32768);
      assert.equal(profile.quant, "Q4_K_M");
      assert.equal(profile.capabilities.tools, true);
      assert.equal(profile.capabilities.thinking, false);
      assert.equal(profile.local, true);
      assert.equal(profile.modelfileContext, 4096, "the Modelfile's own num_ctx is worth knowing about");
      assert.equal(profile.loaded, true, "/api/ps says it is running");
      assert.equal(profile.placement, "gpu", "and that it is entirely on the card");

      // The cache size is measured from that metadata rather than estimated.
      const plan = tune({ profile, config, sources: config.sources, machine: box(32, 24) });
      assert.equal(plan.fit.kvEstimated, false, "nothing here needed guessing");
      assert.equal(plan.fit.kvBytesPerToken, 2 * 28 * 4 * 128 * 2);
      assert.equal(plan.fit.limitedBy, "model", "32 GB is more than this model needs");
      assert.equal(plan.window, 32768);
    } finally {
      await mock.close();
    }
  });

  integration("a machine too small for the window is told so, and offered one that fits", async () => {
    const mock = await mockProvider([{ content: "ok" }], { show: SHOW, ps: null });
    const dir = await scratch();
    try {
      const { agent, config } = await makeAgent(dir, mock);
      // A window that was fitted to a bigger machine, being re-fitted to this one.
      config.numCtx = 32768;
      config.sources.numCtx = "auto";
      const profile = await describeLoadedModel({ provider: agent.provider, config });
      const plan = tune({ profile, config, sources: config.sources, machine: box(8, 6) });
      assert.equal(plan.fit.limitedBy, "memory", "6 GB cannot hold 32k tokens of cache beside the weights");
      assert.equal(plan.fit.affordable, 22_471, "1.29 GB of room at 56 KB per token is what it comes to");
      assert.equal(plan.window, 16384, "and 16k is the largest step that fits inside that");
      const numCtx = plan.changes.find((change) => change.key === "numCtx");
      assert.ok(numCtx, "the window is proposed rather than left wrong");
      assert.equal(numCtx.to, plan.window);
      assert.equal(numCtx.from, 32768, "the report says what it is moving from");
      assert.ok(numCtx.why.length > 20, `a proposal explains itself, got "${numCtx.why}"`);
      const report = stripAnsi(tuningReport(plan, config).join("\n"));
      assert.match(report, /limited by memory/);
      assert.match(report, /per token/, "the cache cost per token is shown, since that is the arithmetic");
    } finally {
      await mock.close();
    }
  });

  integration("a model that does not fit at all is a warning, not a smaller window and silence", async () => {
    const mock = await mockProvider([{ content: "ok" }], { show: SHOW, ps: null });
    const dir = await scratch();
    try {
      const { agent, config } = await makeAgent(dir, mock);
      const profile = await describeLoadedModel({ provider: agent.provider, config });
      const plan = tune({ profile, config, sources: config.sources, machine: box(6, 5) });
      assert.equal(plan.fit.fitsInMemory, false, "4 GB of budget cannot hold 4.6 GB of weights");
      assert.equal(plan.window, 2048, "the smallest window is all that can be offered");
      assert.ok(plan.warnings.some((line) => /paged out/.test(line)), `the paging warning is missing from ${JSON.stringify(plan.warnings)}`);
      assert.ok(plan.warnings.some((line) => /smaller quantisation/.test(line)), "and it says what to do about it");
    } finally {
      await mock.close();
    }
  });

  integration("tuning proposes, and nothing changes until the user accepts", async () => {
    const mock = await mockProvider([{ content: "ok" }], { show: SHOW, ps: null });
    const dir = await scratch();
    try {
      const { agent, config } = await makeAgent(dir, mock);
      const before = JSON.stringify({ ...config, sources: null });
      const proposed = await tuneSession({ agent, config, machine: box(32, 24) });
      assert.ok(proposed.changes.length, "there is something to propose");
      assert.equal(JSON.stringify({ ...config, sources: null }), before, "reading a model is not permission to change settings");
      assert.ok(agent.modelProfile, "the profile is kept for the status bar and /model");
      assert.ok(agent.tuning, "and so is the plan, so /tune apply need not read the daemon again");

      const applied = await tuneSession({ agent, config, machine: box(32, 24), apply: true });
      assert.deepEqual(applied.applied.sort(), applied.changes.map((change) => change.key).sort());
      assert.equal(config.numCtx, 32768);
      assert.equal(config.sources.numCtx, "auto");
      for (const change of applied.changes) assert.deepEqual(config[change.key], change.to, `${change.key} was not applied`);
    } finally {
      await mock.close();
    }
  });

  integration("autoTune off says nothing, ask offers, and on applies at startup", async () => {
    const mock = await mockProvider([{ content: "ok" }], { show: SHOW, ps: null });
    const dir = await scratch();
    try {
      const quiet = async (fn) => {
        const real = process.stdout.write.bind(process.stdout);
        const chunks = [];
        process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
        try { return { value: await fn(), output: stripAnsi(chunks.join("")) }; } finally { process.stdout.write = real; }
      };

      const off = await makeAgent(dir, mock);
      off.config.autoTune = "off";
      const silent = await quiet(() => announceTuning({ agent: off.agent, config: off.config, machine: box(8, 6) }));
      assert.equal(silent.value, null, "off means the daemon is not even asked");
      assert.equal(silent.output.trim(), "", "and nothing is printed");
      assert.equal(off.config.numCtx, DEFAULTS.numCtx);

      const ask = await makeAgent(dir, mock);
      ask.config.autoTune = "ask";
      const offered = await quiet(() => announceTuning({ agent: ask.agent, config: ask.config, machine: box(8, 6) }));
      assert.match(offered.output, /would suit/);
      assert.match(offered.output, /\/tune explains why/);
      assert.equal(ask.config.numCtx, DEFAULTS.numCtx, "an offer is not a change");

      const on = await makeAgent(dir, mock);
      on.config.autoTune = "on";
      const fitted = await quiet(() => announceTuning({ agent: on.agent, config: on.config, machine: box(8, 6) }));
      assert.match(fitted.output, /Fitted to mock:test/);
      assert.ok(fitted.value.applied.length, "on means the proposal is taken");
      for (const change of fitted.value.changes) {
        assert.deepEqual(on.config[change.key], change.to, `${change.key} was announced but not applied`);
        assert.equal(on.config.sources[change.key], "auto", `${change.key} should be marked as tuned, so tuning may revise it later`);
      }
    } finally {
      await mock.close();
    }
  });

  integration("a daemon that will not answer says so rather than pretending to know", async () => {
    const mock = await mockProvider([{ content: "ok" }], { show: SHOW, ps: null });
    const dir = await scratch();
    const { agent, config } = await makeAgent(dir, mock);
    await mock.close(); // the daemon goes away before anything is profiled
    const before = JSON.stringify(config);
    const plan = await tuneSession({ agent, config, machine: box(32, 24) });
    assert.ok(plan.profile, "a profile is still produced, from the model's name alone");
    assert.equal(plan.profile.source, "the model's name");
    assert.equal(plan.profile.trainedContext, 0, "nothing stated the trained length, so nothing is claimed");
    assert.equal(plan.fit.limitedBy, "caution", "an unknown window is capped rather than guessed upwards");
    assert.equal(plan.fit.kvEstimated, true);
    assert.ok(plan.warnings.some((line) => /estimate/.test(line)), "and the estimate is declared");
    assert.equal(JSON.stringify(config), before, "reading a model, or failing to, changes nothing on its own");
  });
}
