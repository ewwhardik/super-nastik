// Fitting the agent to the model that is loaded, and to the machine it is loaded on.
//
// Everything under test here is arithmetic and reading: a model name, a GGUF metadata
// block, a memory budget. So the tests state the numbers rather than trusting the code
// to agree with itself, and the ones that matter most are the two promises the feature
// makes to the user — nothing is applied without being asked for, and a setting the
// user chose is never quietly overwritten.
import {
  QUANT_BITS, FAMILY_TRAITS, WINDOW_STEPS, RULES, UNKNOWN_TRAINED,
  quantBits, parseModelId, traitsFor, kvBytesPerToken, weightBytes, machineProfile,
  roundWindow, fitContext, formatBytes, isLocalProvider, readOllamaShow, readOllamaPs,
  readOpenAIModel, modelProfile, describeLoadedModel, tierOf, isTunable, tune, applyTuning,
} from "../../src/tune.js";
import { DEFAULTS } from "../../src/config.js";
import { LEAN_GROUPS } from "../../src/tools/index.js";
import { buildSystemPrompt, PROMPT_STYLES } from "../../src/prompt.js";
import { toolNames } from "../../src/tools/index.js";

const GIB = 1024 ** 3;

// Two machines, stated rather than measured, so the same run gives the same answer on
// a laptop and on a build server.
const LAPTOP = { totalBytes: 8 * GIB, freeBytes: 6 * GIB, cpus: 8, platform: "linux", arch: "x64" };
const WORKSTATION = { totalBytes: 32 * GIB, freeBytes: 24 * GIB, cpus: 16, platform: "linux", arch: "x64" };

// What Ollama's /api/show actually returns, trimmed to the keys that decide anything.
const SHOW_QWEN = {
  model_info: {
    "general.architecture": "qwen2",
    "general.parameter_count": 14770033664,
    "qwen2.block_count": 48,
    "qwen2.attention.head_count": 40,
    "qwen2.attention.head_count_kv": 8,
    "qwen2.embedding_length": 5120,
    "qwen2.context_length": 32768,
  },
  details: { family: "qwen2", parameter_size: "14.8B", quantization_level: "Q4_K_M" },
  capabilities: ["completion", "tools"],
  parameters: "num_ctx                        8192\nstop                           \"<|im_end|>\"",
};

const SHOW_LLAMA = {
  model_info: {
    "general.architecture": "llama",
    "general.parameter_count": 8030261248,
    "llama.block_count": 32,
    "llama.attention.head_count": 32,
    "llama.attention.head_count_kv": 8,
    "llama.embedding_length": 4096,
    "llama.context_length": 131072,
  },
  details: { family: "llama", parameter_size: "8.0B", quantization_level: "Q4_K_M" },
  capabilities: ["completion", "tools"],
};

export default function register(test, { assert }) {
  // ─── quantisation and names ───────────────────────────────────────────────────

  test("a quantisation label is read at its measured size, however it is spelled", () => {
    assert.equal(quantBits("Q4_K_M"), 4.85, "a k-quant costs more than its nominal four bits");
    assert.equal(quantBits("q4_k_m"), 4.85);
    assert.equal(quantBits("model-iq4_xs.gguf"), 4.35, "the longest matching name wins");
    assert.equal(quantBits("F16"), 16);
    assert.equal(quantBits(""), null, "a hosted model has no quantisation, and saying none is the honest answer");
    assert.equal(quantBits("crayon"), null);
    for (const [name, bits] of Object.entries(QUANT_BITS)) {
      assert.ok(bits > 0 && bits <= 32, `${name} should be a believable width`);
    }
  });

  test("a model name is read for family, size and quantisation", () => {
    const qwen = parseModelId("qwen2.5-coder:14b-instruct-q4_K_M");
    assert.equal(qwen.family, "qwen2.5-coder");
    assert.equal(qwen.params, 14e9);
    assert.equal(qwen.quant, "q4_k_m");
    assert.equal(qwen.bits, 4.85);
    // A repository path is a route to the weights; only the last segment names the model,
    // and neither the size nor the role suffix belongs in a family name.
    const gemma = parseModelId("hf.co/unsloth/gemma-3-270m-it:Q8_0");
    assert.equal(gemma.family, "gemma-3");
    assert.equal(gemma.params, 270e6);
    assert.equal(gemma.bits, 8.5);
  });

  test("a mixture is counted as what it keeps resident, not as experts times size", () => {
    const mixtral = parseModelId("mixtral:8x7b");
    assert.equal(mixtral.experts, 8);
    assert.equal(mixtral.activeParams, 7e9);
    assert.equal(mixtral.params, 47_600_000_000, "8x7B is 46.7B in practice, not 56B");
    const qwen = parseModelId("qwen3:30b-a3b-q4_K_M");
    assert.equal(qwen.params, 30e9, "the whole model has to fit in memory");
    assert.equal(qwen.activeParams, 3e9, "only this much is routed through per token");
  });

  test("a name that says nothing says null rather than guessing", () => {
    const plain = parseModelId("my-finetune:latest");
    assert.equal(plain.params, null);
    assert.equal(plain.bits, null);
    assert.equal(plain.family, "my-finetune");
    assert.deepEqual(parseModelId("").params, null);
  });

  test("sampling advice is matched by family, longest name first", () => {
    assert.equal(traitsFor({ id: "qwen2.5-coder:14b" }).temperature, 0.15);
    assert.equal(traitsFor({ id: "deepseek-r1:8b" }).reasoning, true, "a reasoning model wants room, not precision");
    assert.equal(traitsFor({ id: "deepseek-r1:8b" }).temperature, 0.6);
    assert.equal(traitsFor({ family: "gemma-3", id: "gemma-3:12b" }).topP, 0.95);
    assert.equal(traitsFor({ id: "some-unknown-model" }), null, "an unrecognised family is left alone");
    for (const [name, traits] of Object.entries(FAMILY_TRAITS)) {
      assert.ok(traits.why && traits.why.length > 20, `${name} needs a reason a user can weigh`);
    }
  });

  // ─── what a token of context costs ────────────────────────────────────────────

  test("the cache size is arithmetic when the shape is known", () => {
    // Two tensors per layer, sized by the key/value heads rather than the attention
    // heads, at two bytes an element: 2 x 48 x 8 x 128 x 2.
    const measured = kvBytesPerToken({ layers: 48, kvHeads: 8, headDim: 128 });
    assert.equal(measured.bytes, 196_608);
    assert.equal(measured.estimated, false, "a measurement must not be reported as a guess");
    // A cache kept at eight bits halves the bill for the same window.
    assert.equal(kvBytesPerToken({ layers: 48, kvHeads: 8, headDim: 128, cacheBytes: 1 }).bytes, 98_304);
  });

  test("an unreported shape is estimated from the size, and says that it was", () => {
    const seven = kvBytesPerToken({ params: 7e9 });
    assert.equal(seven.bytes, 2 * 28 * 8 * 128 * 2);
    assert.equal(seven.estimated, true);
    const nothing = kvBytesPerToken({});
    assert.equal(nothing.bytes, 64 * 1024, "with nothing to go on, a middling figure beats a crash");
    assert.equal(nothing.estimated, true);
  });

  test("the weights are measured where the server said so and calculated where it did not", () => {
    assert.equal(weightBytes({ params: 14e9, bits: 4.85 }), 8_487_500_000);
    assert.equal(weightBytes({ params: 14e9, bits: 4.85, fileBytes: 9e9 }), 9e9, "a reported file size is the truth");
    assert.equal(weightBytes({ params: 1e9 }), 2e9, "an unstated quantisation is assumed to be sixteen bits");
    assert.equal(weightBytes({}), 0, "an unknown model is not pretended to be a size");
  });

  test("the machine is planned against total memory less a reserve, not against free memory", () => {
    const laptop = machineProfile({ env: LAPTOP });
    assert.equal(laptop.reserveBytes, 2 * GIB, "a fifth of eight gigabytes is less than the two-gigabyte floor");
    assert.equal(laptop.budgetBytes, 6 * GIB);
    assert.equal(laptop.where, "ram");
    assert.equal(laptop.freeBytes, 6 * GIB, "free memory is reported, but it is not the budget");

    const big = machineProfile({ env: WORKSTATION });
    assert.equal(big.reserveBytes, Math.round(32 * GIB * 0.2), "on a large machine the fifth is the larger reserve");

    const card = machineProfile({ vramGb: 12, env: LAPTOP });
    assert.equal(card.budgetBytes, 12 * GIB - 512 * 1024 * 1024, "half a gigabyte of a card is gone before a model loads");
    assert.equal(card.where, "gpu");

    const chosen = machineProfile({ ramReserveGb: 4, env: WORKSTATION });
    assert.equal(chosen.budgetBytes, 28 * GIB, "a reserve the user set is the reserve that is used");
  });

  // ─── the window that fits ─────────────────────────────────────────────────────

  const SEVEN_B = { params: 7e9, bits: 4.85, layers: 28, kvHeads: 8, headDim: 128 };

  test("a window the whole of which fits is capped by the model, and says so", () => {
    const fit = fitContext({ profile: { ...SEVEN_B, trainedContext: 32768 }, machine: machineProfile({ env: WORKSTATION }) });
    assert.equal(fit.limitedBy, "model", "on a large machine the weights are what run out first, and they do not");
    assert.equal(fit.tokens, 32768);
    assert.ok(fit.affordable > 100_000, "memory would have allowed far more than the model was trained for");
    assert.equal(fit.kvEstimated, false);
    assert.equal(fit.fitsInMemory, true);
  });

  test("a window memory cannot afford is cut to one it can, and says which limit bit", () => {
    const fit = fitContext({ profile: { ...SEVEN_B, trainedContext: 131072 }, machine: machineProfile({ env: LAPTOP }) });
    assert.equal(fit.limitedBy, "memory");
    assert.equal(fit.affordable, 14_490, "six gigabytes less four of weights and half of overhead, at 112 KB a token");
    assert.equal(fit.tokens, 12288, "rounded down to a number somebody would have chosen");
    assert.ok(WINDOW_STEPS.includes(fit.tokens));
  });

  test("a model that never said what it was trained for stops at a cautious window", () => {
    const fit = fitContext({ profile: { params: 3e9, bits: 4.85 }, machine: machineProfile({ env: WORKSTATION }) });
    assert.equal(fit.limitedBy, "caution");
    assert.equal(fit.tokens, UNKNOWN_TRAINED, "memory would allow a quarter of a million tokens the model cannot use");
    assert.equal(fit.trained, 0);
    assert.equal(fit.kvEstimated, true, "the shape was not reported, so the cache figure is an estimate");
  });

  test("a window the user asked for wins when it is the smallest of the three", () => {
    const fit = fitContext({
      profile: { ...SEVEN_B, trainedContext: 131072 },
      machine: machineProfile({ env: WORKSTATION }),
      wanted: 8192,
    });
    assert.equal(fit.limitedBy, "your setting");
    assert.equal(fit.tokens, 8192);
  });

  test("weights that do not fit at all are reported rather than rounded away", () => {
    const fit = fitContext({ profile: SEVEN_B, machine: machineProfile({ env: { totalBytes: 4 * GIB, freeBytes: 1 * GIB } }) });
    assert.equal(fit.fitsInMemory, false);
    assert.equal(fit.exact, 0, "there is no room for a single token of cache");
    assert.equal(fit.tokens, WINDOW_STEPS[0], "a window is never proposed as zero");
  });

  test("a fitted window is always one of the steps, and never zero", () => {
    assert.equal(roundWindow(30_000), 24576);
    assert.equal(roundWindow(32_768), 32768);
    assert.equal(roundWindow(9e9), WINDOW_STEPS[WINDOW_STEPS.length - 1]);
    assert.equal(roundWindow(0), WINDOW_STEPS[0]);
    assert.equal(roundWindow(-5), WINDOW_STEPS[0]);
    for (let index = 1; index < WINDOW_STEPS.length; index += 1) {
      assert.ok(WINDOW_STEPS[index] > WINDOW_STEPS[index - 1], "the ladder has to climb");
    }
  });

  test("sizes are printed the way a person would say them", () => {
    assert.equal(formatBytes(2 * GIB), "2 GB");
    assert.equal(formatBytes(1.55 * GIB), "1.6 GB");
    assert.equal(formatBytes(196_608), "192 KB");
    assert.equal(formatBytes(0), "0 bytes");
  });

  test("a local provider is recognised by name or by kind", () => {
    assert.equal(isLocalProvider({ provider: "ollama" }), true);
    assert.equal(isLocalProvider({ provider: "lmstudio" }), true);
    assert.equal(isLocalProvider({ kind: "ollama", provider: "custom" }), true);
    assert.equal(isLocalProvider({ provider: "openai" }), false);
    assert.equal(isLocalProvider({}), false);
  });

  // ─── reading what the server said ─────────────────────────────────────────────

  test("Ollama's description is read down to the numbers the cache depends on", () => {
    const read = readOllamaShow(SHOW_QWEN, "qwen2.5-coder:14b");
    assert.equal(read.layers, 48);
    assert.equal(read.kvHeads, 8, "eight key/value heads to forty attention heads: grouped-query, and far cheaper");
    assert.equal(read.headDim, 128, "no key length was given, so it comes from the embedding over the heads");
    assert.equal(read.trainedContext, 32768);
    assert.equal(read.params, 14770033664, "the exact count beats the one in the name");
    assert.equal(read.bits, 4.85);
    assert.equal(read.capabilities.tools, true);
    assert.equal(read.capabilities.thinking, false);
    assert.equal(read.modelfileContext, 8192, "the model's own file pins a window, which is worth knowing about");
    assert.equal(read.source, "ollama /api/show");
    // The shape is real, so the cache figure that follows from it is not an estimate.
    assert.equal(kvBytesPerToken(read).estimated, false);
  });

  test("an older Ollama that lists no capabilities is read from its chat template", () => {
    const withTools = readOllamaShow({ details: { family: "llama" }, template: "{{ if .Tools }}{{ end }}" }, "llama3.1:8b");
    assert.equal(withTools.capabilities.tools, true, "a template that iterates the tools can call them");
    assert.equal(withTools.capabilities.completion, true);
    const without = readOllamaShow({ details: { family: "llama" }, template: "{{ .Prompt }}" }, "llama3.1:8b");
    assert.equal(without.capabilities.tools, false, "and one that does not, cannot");
  });

  test("what is running now is read for where it sits and the window it was given", () => {
    const list = { models: [{ name: "qwen2.5-coder:14b", size: 10e9, size_vram: 10e9, context_length: 16384 }] };
    const onCard = readOllamaPs(list, "qwen2.5-coder:14b");
    assert.equal(onCard.loaded, true);
    assert.equal(onCard.placement, "gpu");
    assert.equal(onCard.loadedContext, 16384);

    const split = readOllamaPs({ models: [{ name: "m:1", size: 10e9, size_vram: 5e9 }] }, "m:1");
    assert.equal(split.placement, "split", "half on the card is the case worth telling the user about");
    const cpu = readOllamaPs({ models: [{ name: "m:1", size: 10e9, size_vram: 0 }] }, "m:1");
    assert.equal(cpu.placement, "cpu");

    assert.equal(readOllamaPs({ models: [] }, "m:1").loaded, false, "nothing loaded is an answer, not an error");
    assert.equal(readOllamaPs(null, "m:1").loaded, false);
    const tagged = readOllamaPs({ models: [{ name: "qwen2.5-coder:latest", size: 1e9, size_vram: 1e9 }] }, "qwen2.5-coder:14b");
    assert.equal(tagged.loaded, true, "a different tag of the same model is still the model in memory");
  });

  test("every OpenAI-shaped server hides its window under a different key", () => {
    assert.equal(readOpenAIModel({ max_model_len: 131072 }, "llama-3.1-8b").trainedContext, 131072, "vLLM");
    const studio = readOpenAIModel({ max_context_length: 32768, loaded_context_length: 8192, quantization: "Q4_K_M" }, "qwen2.5-coder-14b");
    assert.equal(studio.trainedContext, 32768, "LM Studio");
    assert.equal(studio.loadedContext, 8192);
    assert.equal(studio.bits, 4.85);
    assert.match(studio.source, /LM Studio/);
    const llamacpp = readOpenAIModel({ meta: { n_ctx_train: 4096, n_ctx: 2048, n_params: 8030261248, size: 4661211808 } }, "local");
    assert.equal(llamacpp.trainedContext, 4096, "llama.cpp buries it in a meta object");
    assert.equal(llamacpp.loadedContext, 2048);
    assert.equal(llamacpp.params, 8030261248);
    assert.equal(llamacpp.fileBytes, 4661211808, "a reported file size is the honest weight figure");
    assert.equal(readOpenAIModel({ context_length: 200000 }, "openrouter/model").trainedContext, 200000, "OpenRouter");
  });

  // ─── one profile, from whatever answered ──────────────────────────────────────

  test("a profile is assembled from the description and from what is running", () => {
    const profile = modelProfile({
      id: "qwen2.5-coder:14b",
      config: { provider: "ollama" },
      show: SHOW_QWEN,
      ps: { models: [{ name: "qwen2.5-coder:14b", size: 10e9, size_vram: 5e9, context_length: 16384 }] },
    });
    assert.equal(profile.layers, 48, "the static description survives");
    assert.equal(profile.placement, "split", "and what is running now is layered on top");
    assert.equal(profile.local, true);
    assert.equal(profile.tier, "medium");
    assert.ok(profile.tierNote.length > 20, "a tier that cannot explain itself is a label, not advice");
    assert.equal(profile.reasoning, false, "a coder model does not think before it answers");
  });

  test("a provider's own capability list has the last word over a name and a template", () => {
    const profile = modelProfile({
      id: "qwen2.5-coder:14b",
      show: SHOW_QWEN,
      capabilities: ["completion", "tools", "thinking"],
    });
    assert.equal(profile.capabilities.thinking, true);
    assert.equal(profile.reasoning, true, "what the server says it will send beats what the name suggests");
  });

  test("a model nobody has heard of still produces a usable profile", () => {
    const profile = modelProfile({ id: "deepseek-r1:8b", config: { provider: "ollama" } });
    assert.equal(profile.source, "the model's name");
    assert.equal(profile.params, 8e9);
    assert.equal(profile.reasoning, true, "the family is known well enough to act on");
    assert.equal(profile.capabilities.tools, false, "nothing said it could call tools, so nothing is assumed");
    assert.equal(profile.trainedContext, 0, "an unknown window is zero, not a guess");
    assert.equal(modelProfile({ id: "x", config: { provider: "openai" } }).local, false);
  });

  test("a size is turned into a tier, and no size into no claim", () => {
    assert.equal(tierOf(1e9).tier, "tiny");
    assert.equal(tierOf(3e9).tier, "small");
    assert.equal(tierOf(14e9).tier, "medium");
    assert.equal(tierOf(32e9).tier, "large");
    assert.equal(tierOf(70e9).tier, "huge");
    assert.equal(tierOf(0).tier, "unknown");
    assert.match(tierOf(null).about, /not stated/);
  });

  test("describeLoadedModel asks the provider, and survives every way it can fail", async () => {
    const good = await describeLoadedModel({
      provider: { describeModel: async () => ({ show: SHOW_QWEN }) },
      config: { provider: "ollama", model: "qwen2.5-coder:14b" },
    });
    assert.equal(good.layers, 48);
    assert.equal(good.id, "qwen2.5-coder:14b");

    const thrown = await describeLoadedModel({
      provider: { describeModel: async () => { throw new Error("connect ECONNREFUSED"); } },
      config: { provider: "ollama", model: "qwen2.5-coder:14b" },
    });
    assert.equal(thrown.id, "qwen2.5-coder:14b", "an unreachable server still leaves us a name to work from");
    assert.equal(thrown.params, 14e9, "which is more than nothing");

    const bare = await describeLoadedModel({ provider: {}, config: { provider: "openai", model: "gpt-4o-mini" } });
    assert.equal(bare.source, "the model's name");
    assert.equal(bare.local, false);
  });

  // ─── what the rules propose, and what they refuse to touch ────────────────────

  const laptop = () => machineProfile({ env: LAPTOP });
  const workstation = () => machineProfile({ env: WORKSTATION });
  const keysOf = (list) => list.map((item) => item.key);

  test("a small local model on a small machine is fitted end to end", () => {
    const config = { ...DEFAULTS, provider: "ollama", model: "qwen2.5-coder:1.5b" };
    const profile = modelProfile({ id: config.model, config });
    const plan = tune({ profile, config, machine: laptop() });

    assert.deepEqual(
      keysOf(plan.changes),
      ["numCtx", "temperature", "toolGroups", "promptStyle", "maxAgentDepth", "memoryBudget"],
      "each of these has a reason on a 1.5B model in six gigabytes",
    );
    const by = new Map(plan.changes.map((change) => [change.key, change]));
    assert.equal(by.get("numCtx").to, UNKNOWN_TRAINED, "nothing said what it was trained for, so the cautious window");
    assert.equal(by.get("temperature").to, 0.15, "a coder model is being asked for exact syntax");
    assert.deepEqual(by.get("toolGroups").to, LEAN_GROUPS, "eight thousand tokens of schema is the file it is editing");
    assert.equal(by.get("promptStyle").to, "brief");
    assert.equal(by.get("maxAgentDepth").to, 0, "a model this size loses the thread of a task handed on");
    assert.equal(by.get("memoryBudget").to, 2500);
    assert.equal(by.get("topP"), undefined, "a value already at what the family wants is not a change");
    for (const change of plan.changes) {
      assert.ok(change.why && change.why.length > 30, `${change.key} must say why, in words`);
      assert.notDeepEqual(change.from, change.to, `${change.key} was proposed without changing anything`);
    }
  });

  test("nothing is applied by tuning alone: the plan is a proposal", () => {
    const config = { ...DEFAULTS, provider: "ollama", model: "qwen2.5-coder:1.5b" };
    const before = { ...config };
    const plan = tune({ profile: modelProfile({ id: config.model, config }), config, machine: laptop() });
    assert.ok(plan.changes.length > 0);
    assert.deepEqual(config, before, "reading the model must not change a single setting");
  });

  test("a setting the user chose is left alone and listed as such", () => {
    const config = { ...DEFAULTS, provider: "ollama", model: "qwen2.5-coder:1.5b", numCtx: 8192 };
    const sources = { numCtx: "flag", temperature: "project" };
    const plan = tune({ profile: modelProfile({ id: config.model, config }), config, sources, machine: laptop() });

    assert.deepEqual(keysOf(plan.locked).sort(), ["numCtx", "temperature"]);
    assert.ok(!keysOf(plan.changes).includes("numCtx"), "a window given on the command line is the window");
    assert.equal(plan.locked.find((item) => item.key === "numCtx").source, "flag", "and /tune says where it came from");
    assert.equal(plan.window, 8192, "every other rule reasons about the window the turn will run in");
    // Which is a smaller window than would have fitted, so more economies follow.
    const keys = keysOf(plan.changes);
    for (const key of ["compactAt", "contextTree", "memoryBudget"]) {
      assert.ok(keys.includes(key), `${key} should be proposed for an eight-thousand-token window`);
    }
  });

  test("a locked setting that will actually break the run becomes a warning", () => {
    // Ollama refuses a request that asks a model without a thinking capability to think,
    // so this one is not a matter of taste: the user has to be told.
    const config = { ...DEFAULTS, provider: "ollama", model: "llama3.1:8b", thinking: true };
    const profile = modelProfile({ id: config.model, config, show: SHOW_LLAMA });
    const plan = tune({ profile, config, sources: { thinking: "global" }, machine: workstation() });
    assert.ok(keysOf(plan.locked).includes("thinking"));
    assert.match(plan.warnings.join("\n"), /thinking is true because you set it/);
    assert.match(plan.warnings.join("\n"), /refuses a request/);
  });

  test("a model with room to spare is left with the whole tool set and the full briefing", () => {
    const config = { ...DEFAULTS, provider: "ollama", model: "llama3.1:8b" };
    const profile = modelProfile({ id: config.model, config, show: SHOW_LLAMA });
    const plan = tune({ profile, config, machine: workstation() });
    assert.equal(plan.fit.limitedBy, "model", "128k fits in twenty-five gigabytes at 128 KB a token");
    assert.equal(plan.window, 131072);
    const keys = keysOf(plan.changes);
    assert.ok(!keys.includes("toolGroups"), "there is no reason to economise on tools here");
    assert.ok(!keys.includes("promptStyle"), "nor on the briefing");
    assert.ok(!keys.includes("contextTree"));
  });

  test("a hosted model is left entirely alone, because none of it is ours to fit", () => {
    const config = { ...DEFAULTS, provider: "openai", model: "gpt-4o-mini" };
    const profile = modelProfile({ id: config.model, config, trainedContext: 128_000 });
    const plan = tune({ profile, config, machine: workstation() });
    assert.equal(plan.local, false);
    assert.deepEqual(plan.changes, [], "the window is the provider's business, and this machine's memory is beside the point");
    assert.deepEqual(plan.warnings, []);
  });

  test("a hosted model that can reason is offered as a choice, not turned on", () => {
    const config = { ...DEFAULTS, provider: "openai", model: "o3-mini" };
    const profile = modelProfile({ id: config.model, config, capabilities: ["completion", "thinking"], trainedContext: 200_000 });
    const plan = tune({ profile, config, machine: workstation() });
    assert.ok(!keysOf(plan.changes).includes("thinking"), "reasoning is billed like any other output, so it stays off");
    assert.equal(plan.hints.length, 1);
    assert.match(plan.hints[0], /\/set thinking true/, "and the way to turn it on is named");
  });

  test("the machine's own problems are reported even when there is nothing to change", () => {
    const config = { ...DEFAULTS, provider: "ollama", model: "llama3.1:70b", numCtx: 200_000 };
    const profile = modelProfile({ id: config.model, config, show: { ...SHOW_LLAMA, model_info: { ...SHOW_LLAMA.model_info, "general.parameter_count": 70e9 } } });
    const plan = tune({ profile, config, sources: { numCtx: "global" }, machine: laptop() });
    const text = plan.warnings.join("\n");
    assert.match(text, /Expect the model to be paged out/, "a 70B at four bits does not fit in six gigabytes");
    assert.match(text, /trained for/, "and 200,000 tokens is past what the weights were trained for");
  });

  test("applying a plan writes the values and records that tuning wrote them", () => {
    const config = { ...DEFAULTS };
    const sources = { numCtx: "default" };
    const applied = applyTuning(config, [{ key: "numCtx", to: 32768 }, { key: "promptStyle", to: "brief" }], sources);
    assert.deepEqual(applied, ["numCtx", "promptStyle"]);
    assert.equal(config.numCtx, 32768);
    assert.equal(config.promptStyle, "brief");
    assert.equal(sources.numCtx, "auto");
    assert.equal(isTunable("numCtx", sources), true, "a tuned value stays open to being tuned again on the next model");
    assert.deepEqual(applyTuning(config, []), [], "an empty plan is a no-op, not an error");
  });

  test("provenance decides what may be tuned", () => {
    assert.equal(isTunable("numCtx", null), true, "with nothing recorded, everything is open");
    assert.equal(isTunable("numCtx", { numCtx: "default" }), true);
    assert.equal(isTunable("numCtx", { numCtx: "auto" }), true);
    for (const from of ["global", "project", "env", "flag", "session"]) {
      assert.equal(isTunable("numCtx", { numCtx: from }), false, `a value from ${from} is the user's`);
    }
  });

  test("every rule has a name and every one of them is safe to call on nothing", () => {
    for (const rule of RULES) {
      assert.ok(rule.name && rule.name.length > 2, "a rule with no name cannot be argued with");
      const out = rule({ profile: {}, config: {}, machine: workstation(), fit: fitContext({}), window: 0, local: false });
      for (const item of Array.isArray(out) ? out : [out]) {
        if (!item) continue;
        assert.ok(item.key || item.hint, "a rule returns a proposal, a hint, or nothing");
        if (item.key) assert.ok(item.why, `${item.key} was proposed with no reason`);
      }
    }
  });

  // ─── the brief briefing ───────────────────────────────────────────────────────

  const briefing = (style) => buildSystemPrompt({
    roots: ["/tmp/project"], mode: "ask", model: "qwen2.5-coder:1.5b",
    providerLabel: "Ollama", toolNames: toolNames(), style,
  });

  test("the brief briefing is materially shorter, and still says who made this", () => {
    const full = briefing("full");
    const brief = briefing("brief");
    assert.ok(brief.length < full.length * 0.8, `brief should be well under the full ${full.length} characters, got ${brief.length}`);
    assert.match(brief, /Nastik AI/, "attribution is not a taste rule");
    assert.match(brief, /Permission mode: ask/, "nor is the permission mode");
    assert.deepEqual(PROMPT_STYLES, ["full", "brief"]);
  });

  test("the brief briefing keeps every rule that stops code being destroyed", () => {
    const brief = briefing("brief");
    // These four are the difference between a small model editing a file and wrecking it.
    assert.match(brief, /Never write a placeholder where code belongs/);
    assert.match(brief, /Write complete code/);
    assert.match(brief, /Continue from the last line you wrote/);
    assert.match(brief, /Read before you write/);
    assert.match(brief, /Never invent file contents/);
  });

  test("the brief briefing drops the rules that only improve taste", () => {
    const brief = briefing("brief");
    const full = briefing("full");
    for (const dropped of ["Match the surrounding code", "large tables and heavy formatting", "Finish what you start"]) {
      assert.ok(full.includes(dropped), `the full briefing should still say "${dropped}"`);
      assert.ok(!brief.includes(dropped), `the brief briefing should have dropped "${dropped}"`);
    }
  });

  test("both briefings number their rules from one, with none missing", () => {
    for (const style of PROMPT_STYLES) {
      const numbers = briefing(style).split("\n").filter((line) => /^\d+\. /.test(line)).map((line) => Number(line.split(".")[0]));
      assert.ok(numbers.length >= 8, `${style} should carry numbered rules`);
      // Two numbered lists in the prompt, each restarting at 1 and never skipping.
      let previous = 0;
      for (const value of numbers) {
        assert.ok(value === previous + 1 || value === 1, `${style} jumped from ${previous} to ${value}`);
        previous = value;
      }
    }
  });

  test("an unknown style is treated as the full briefing rather than refused", () => {
    assert.equal(briefing("verbose").length, briefing("full").length);
    assert.equal(briefing(undefined).length, briefing("full").length);
  });
}
