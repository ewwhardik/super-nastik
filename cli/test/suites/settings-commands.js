// The settings commands: /config, /set, /tune and /theme. These are how a user makes the
// agent fit their own machine, so the tests are about the promise each one makes —
// nothing is changed silently, nothing invalid is accepted, and nothing is written to
// the user's real config file while the suite runs (every case says --session, or points
// the workspace at a temporary folder and writes there with --project).
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { handleCommand, tuningReport } from "../../src/repl.js";
import { stripAnsi, THEME_NAMES, setTheme, activeTheme, DEFAULT_THEME } from "../../src/theme.js";
import { DEFAULTS, SETTINGS, settingGroups, configFile, readConfigFile } from "../../src/config.js";
import { machineProfile } from "../../src/tune.js";

function commandContext(overrides = {}) {
  const painted = [];
  const measured = [];
  const config = { ...DEFAULTS, provider: "ollama", model: "start", mode: "ask" };
  const agent = {
    messages: [],
    usage: { promptTokens: 0, completionTokens: 0, turns: 0, toolCalls: 0 },
    provider: { label: "Ollama", baseUrl: "http://x", health: async () => ({ ok: true }) },
    buildSystem: async () => "",
    report: () => ({ used: 10, window: 100, budget: 100, percent: 10 }),
    cost: () => ({ usd: 0, known: false, rate: null }),
    activeToolNames: () => ["read_file", "edit_file"],
    contextStats: null,
  };
  const ctx = {
    agent,
    config,
    workspace: { roots: ["/tmp"], primary: "/tmp", display: (p) => p },
    rl: { history: [] },
    screen: { enabled: false, capable: false, reason: "this session is a pipe", refresh: () => {} },
    measure: async () => { measured.push(true); },
    drawStatus: () => { painted.push(true); },
    ...overrides,
  };
  return { ctx, agent, config, painted, measured };
}

// A project of its own for every case that saves something, so --project has a real
// file to write and the user's own folders are never touched.
async function tempProject() {
  return fs.mkdtemp(path.join(os.tmpdir(), "nastik-settings-"));
}

// Enough of a readline to answer one question with a fixed reply.
function fakeReadline(answer = "n") {
  const asked = [];
  return {
    asked,
    history: [],
    getPrompt: () => "> ",
    setPrompt: () => {},
    question: (text, cb) => { asked.push(text); cb(answer); },
  };
}

async function quietly(fn) {
  const real = process.stdout.write.bind(process.stdout);
  const chunks = [];
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  try {
    const value = await fn();
    return { value, output: stripAnsi(chunks.join("")) };
  } finally {
    process.stdout.write = real;
  }
}

export default function register(test, { assert }) {
  // ─── /config ──────────────────────────────────────────────────────────────────

  test("/config lists every setting, in groups, with what each one is for", async () => {
    const { ctx } = commandContext();
    const { output } = await quietly(() => handleCommand("/config", ctx));
    for (const group of settingGroups()) assert.ok(output.includes(group), `the ${group} group is missing`);
    for (const item of SETTINGS) assert.ok(output.includes(item.key), `${item.key} is not listed`);
    assert.ok(output.includes("How many tokens of context to ask for"), "a setting explains itself, it does not just name itself");
  });

  test("/config takes one group when the whole list would be too much", async () => {
    const { ctx } = commandContext();
    const { output } = await quietly(() => handleCommand("/config interface", ctx));
    assert.ok(output.includes("theme"), "an interface setting is shown");
    assert.ok(!output.includes("temperature"), "a model setting is not");
  });

  test("/config says which groups exist rather than showing nothing", async () => {
    const { ctx } = commandContext();
    const { output } = await quietly(() => handleCommand("/config wardrobe", ctx));
    assert.match(output, /no settings group called wardrobe/);
    assert.ok(output.includes("model"), "and it lists the real ones");
  });

  test("/config marks a value the user has changed, and shows what it was", async () => {
    const { ctx, config } = commandContext();
    config.numCtx = 65536;
    const { output } = await quietly(() => handleCommand("/config model", ctx));
    assert.match(output, /65536/);
    assert.match(output, new RegExp(`default ${DEFAULTS.numCtx}`), "the default is shown beside a changed value");
  });

  test("/config never prints a key in full", async () => {
    const { ctx, config } = commandContext();
    config.apiKey = "sk-secret-value-1234567890";
    const { output } = await quietly(() => handleCommand("/config model", ctx));
    assert.ok(!output.includes("sk-secret-value-1234567890"), "the whole key must not be echoed");
    assert.match(output, /characters/, "its length is enough to recognise it by");
  });

  // ─── /set ─────────────────────────────────────────────────────────────────────

  test("/set changes a number at once and reports where it was saved", async () => {
    const { ctx, config, measured, painted } = commandContext();
    const { output } = await quietly(() => handleCommand("/set numCtx 32k --session", ctx));
    assert.equal(config.numCtx, 32768, "32k means 32768, because that is what a window is");
    assert.match(output, /numCtx is now 32768/);
    assert.match(output, /this session only/);
    assert.ok(measured.length >= 1, "the context figure is re-measured, since the window just changed");
    assert.ok(painted.length >= 1, "and the status bar repainted");
  });

  test("/set understands the words people use for a switch", async () => {
    const { ctx, config } = commandContext();
    await quietly(() => handleCommand("/set thinking on --session", ctx));
    assert.equal(config.thinking, true);
    await quietly(() => handleCommand("/set thinking off --session", ctx));
    assert.equal(config.thinking, false);
  });

  test("/set takes a list as commas, and clears it with none", async () => {
    const { ctx, config } = commandContext();
    await quietly(() => handleCommand("/set toolGroups files, git --session", ctx));
    assert.deepEqual(config.toolGroups, ["files", "git"]);
    await quietly(() => handleCommand("/set toolGroups none --session", ctx));
    assert.deepEqual(config.toolGroups, []);
  });

  test("/set refuses a value out of range and says what the range is", async () => {
    const { ctx, config } = commandContext();
    const before = config.numCtx;
    const { output } = await quietly(() => handleCommand("/set numCtx 12 --session", ctx));
    assert.equal(config.numCtx, before, "nothing is changed by a value that was refused");
    assert.match(output, /between 1024 and/);
  });

  test("/set refuses a value outside the choices and lists them", async () => {
    const { ctx, config } = commandContext();
    const { output } = await quietly(() => handleCommand("/set mode sideways --session", ctx));
    assert.equal(config.mode, "ask");
    assert.match(output, /one of/);
  });

  test("/set suggests the key the user probably meant", async () => {
    const { ctx } = commandContext();
    const { output } = await quietly(() => handleCommand("/set ctx 32k --session", ctx));
    assert.match(output, /no setting called ctx/);
    assert.match(output, /numCtx/, "the near miss is offered rather than left to guesswork");
  });

  test("/set with no key explains itself instead of failing", async () => {
    const { ctx } = commandContext();
    const { output } = await quietly(() => handleCommand("/set", ctx));
    assert.match(output, /\/set <key> <value>/);
  });

  test("/set on a switch with no value shows the value it has now", async () => {
    const { ctx, config } = commandContext();
    config.thinking = true;
    const { output } = await quietly(() => handleCommand("/set thinking", ctx));
    assert.match(output, /thinking/);
    assert.equal(config.thinking, true, "asking is not changing");
  });

  test("/set theme applies the theme as well as recording it", async () => {
    const { ctx, config } = commandContext();
    await quietly(() => handleCommand("/set theme matrix --session", ctx));
    assert.equal(config.theme, "matrix");
    assert.ok(["matrix", "mono"].includes(activeTheme().name), "the palette follows the setting, or falls back to mono without colour");
    setTheme(DEFAULT_THEME);
  });

  // ─── /theme ───────────────────────────────────────────────────────────────────

  test("/theme with no argument lists the themes and marks the active one", async () => {
    const { ctx } = commandContext();
    const { output } = await quietly(() => handleCommand("/theme", ctx));
    for (const name of THEME_NAMES) assert.ok(output.includes(name), `${name} is not offered`);
    assert.match(output, /no colour at all/, "each theme says what it looks like");
  });

  test("/theme switches at once and says what changed", async () => {
    const { ctx, config, painted } = commandContext();
    const { output } = await quietly(() => handleCommand("/theme paper --session", ctx));
    assert.equal(config.theme, "paper");
    assert.ok(painted.length >= 1, "the chrome is repainted in the new colours");
    assert.match(output, /Theme is now|no colour support/);
    setTheme(DEFAULT_THEME);
  });

  test("/theme accepts light, dark and auto, because that is how people ask", async () => {
    const { ctx, config } = commandContext();
    for (const word of ["light", "dark", "auto"]) {
      const { output } = await quietly(() => handleCommand(`/theme ${word} --session`, ctx));
      assert.equal(config.theme, word);
      assert.ok(!/no theme called/.test(output), `${word} should be understood`);
    }
    setTheme(DEFAULT_THEME);
  });

  test("/theme refuses a name it does not have and lists the ones it does", async () => {
    const { ctx, config } = commandContext();
    const before = activeTheme().name;
    const { output } = await quietly(() => handleCommand("/theme neon --session", ctx));
    assert.match(output, /no theme called neon/);
    assert.equal(activeTheme().name, before, "a refused theme changes nothing");
    assert.ok(!config.theme || config.theme !== "neon");
  });

  // ─── /about ───────────────────────────────────────────────────────────────────

  test("/about names who built it, under what licence, and what it will not do unasked", async () => {
    const { ctx } = commandContext();
    const { output } = await quietly(() => handleCommand("/about", ctx));
    assert.match(output, /Nastik AI/);
    assert.match(output, /Proprietary/);
    assert.match(output, /approval/);
    assert.match(output, /Super Nastik/);
  });

  // ─── /config on the files themselves ──────────────────────────────────────────

  test("/config path names both files and which one wins", async () => {
    const { ctx } = commandContext();
    const { output } = await quietly(() => handleCommand("/config path", ctx));
    assert.match(output, /global/);
    assert.match(output, /project/);
    assert.match(output, /A project file wins over the global one/);
    assert.match(output, /the environment wins over both/);
  });

  test("/config path answers even when nothing has ever been saved", async () => {
    const dir = await tempProject();
    const { ctx } = commandContext({ workspace: { roots: [dir], primary: dir, display: (p) => p } });
    const { output } = await quietly(() => handleCommand("/config where", ctx));
    assert.match(output, /empty/, "a file that does not exist yet is still a place");
    assert.ok(output.includes(path.basename(dir)) || output.includes("config.json"), "the project path is shown");
  });

  test("/config changed lists only what the user moved, with what it was", async () => {
    const { ctx, config } = commandContext();
    config.sources = { numCtx: "global", temperature: "session" };
    config.numCtx = 65536;
    config.temperature = 0.1;
    const { output } = await quietly(() => handleCommand("/config changed", ctx));
    assert.match(output, /numCtx/);
    assert.match(output, /65536/);
    assert.match(output, new RegExp(`was ${DEFAULTS.numCtx}`), "the default it moved from is named");
    assert.match(output, /temperature/);
    assert.ok(!/\bmode\b/.test(output), "a setting still at its default is not listed as changed");
  });

  test("/config changed says so plainly when nothing has been changed", async () => {
    const { ctx, config } = commandContext();
    config.sources = {};
    const { output } = await quietly(() => handleCommand("/config diff", ctx));
    assert.match(output, /every setting is still the built-in default/);
  });

  test("/config shows where a value came from and the variable that would beat it", async () => {
    const { ctx, config } = commandContext();
    config.sources = { numCtx: "env" };
    config.numCtx = 4096;
    const { output } = await quietly(() => handleCommand("/config model", ctx));
    assert.match(output, /from the environment/);
    assert.match(output, /SUPER_NASTIK_NUM_CTX/, "the environment variable for a setting is printed beside it");
  });

  test("/config reset asks first, and writes nothing when the answer is no", async () => {
    const file = configFile({ scope: "global" });
    const before = await readConfigFile({ scope: "global" });
    const rl = fakeReadline("n");
    const { ctx } = commandContext({ rl });
    const { output } = await quietly(() => handleCommand("/config reset", ctx));
    assert.match(output, /already empty|clears \d+ saved setting/);
    if (Object.keys(before).length) {
      assert.equal(rl.asked.length, 1, "clearing a file that has settings in it must be confirmed");
      assert.match(output, /Left as it was/);
    }
    assert.deepEqual(await readConfigFile({ scope: "global" }), before, `${file} must be untouched by the test suite`);
  });

  // ─── /set provenance and scope ────────────────────────────────────────────────

  test("/set records where the value came from, so tuning knows to leave it alone", async () => {
    const { ctx, config } = commandContext();
    config.sources = {};
    await quietly(() => handleCommand("/set temperature 0.1 --session", ctx));
    assert.equal(config.temperature, 0.1);
    assert.equal(config.sources.temperature, "session", "a session change is provenance too");
  });

  test("/set --project writes a file beside the code, not in the home directory", async () => {
    const dir = await tempProject();
    const { ctx, config } = commandContext({ workspace: { roots: [dir], primary: dir, display: (p) => p } });
    config.sources = {};
    const { output } = await quietly(() => handleCommand("/set numCtx 24576 --project", ctx));
    assert.equal(config.numCtx, 24576);
    assert.equal(config.sources.numCtx, "project");
    assert.match(output, /saved to/);
    assert.deepEqual(await readConfigFile({ scope: "project", cwd: dir }), { numCtx: 24576 });
  });

  test("/set --reset puts a setting back and deletes the key rather than freezing the default", async () => {
    const dir = await tempProject();
    const { ctx, config } = commandContext({ workspace: { roots: [dir], primary: dir, display: (p) => p } });
    config.sources = {};
    await quietly(() => handleCommand("/set numCtx 24576 --project", ctx));
    const { output } = await quietly(() => handleCommand("/set numCtx --project --reset", ctx));
    assert.equal(config.numCtx, DEFAULTS.numCtx, "the value goes back to the built-in default");
    assert.equal(config.sources.numCtx, "default");
    assert.match(output, /is back to/);
    assert.deepEqual(await readConfigFile({ scope: "project", cwd: dir }), {},
      "the key is removed, so a later change to the default is inherited");
  });

  test("/set --reset on its own touches this session only", async () => {
    const dir = await tempProject();
    const { ctx, config } = commandContext({ workspace: { roots: [dir], primary: dir, display: (p) => p } });
    config.sources = { promptStyle: "session" };
    config.promptStyle = "brief";
    const { output } = await quietly(() => handleCommand("/set promptStyle --reset --session", ctx));
    assert.equal(config.promptStyle, DEFAULTS.promptStyle);
    assert.match(output, /for this session only/);
    assert.deepEqual(await readConfigFile({ scope: "project", cwd: dir }), {}, "nothing was written");
  });

  test("/set on a prompt setting throws the cached briefing away", async () => {
    const { ctx, agent, config } = commandContext();
    config.sources = {};
    agent.systemPrompt = "the old briefing";
    await quietly(() => handleCommand("/set promptStyle brief --session", ctx));
    assert.equal(agent.systemPrompt, "", "the model must not be told about a briefing that is no longer in force");
    agent.systemPrompt = "the old briefing";
    await quietly(() => handleCommand("/set temperature 0.3 --session", ctx));
    assert.equal(agent.systemPrompt, "the old briefing", "a setting the prompt is not built from leaves it alone");
  });

  // ─── /tune ────────────────────────────────────────────────────────────────────

  // A provider that answers /api/show the way Ollama does, so the tuner reads real
  // GGUF metadata, and a fixed machine so the answer does not depend on whose computer
  // the suite is running on.
  const SHOW_SMALL = {
    model_info: {
      "general.architecture": "qwen2",
      "general.parameter_count": 1_543_714_304,
      "qwen2.block_count": 28,
      "qwen2.attention.head_count": 12,
      "qwen2.attention.head_count_kv": 2,
      "qwen2.embedding_length": 1536,
      "qwen2.context_length": 32768,
    },
    details: { family: "qwen2", parameter_size: "1.5B", quantization_level: "Q4_K_M" },
    capabilities: ["completion", "tools"],
  };
  const SMALL_LOCAL = {
    label: "Ollama",
    kind: "ollama",
    baseUrl: "http://x",
    health: async () => ({ ok: true }),
    describeModel: async (id) => ({ id, show: SHOW_SMALL, ps: null }),
  };
  const ROOMY = machineProfile({ env: { totalBytes: 32 * 1024 ** 3, freeBytes: 24 * 1024 ** 3, cpus: 16, platform: "linux", arch: "x64" } });

  function tuneContext(overrides = {}) {
    const made = commandContext({ machine: ROOMY, ...overrides });
    made.config.provider = "ollama";
    made.config.model = "qwen2.5-coder:1.5b";
    made.config.sources = {};
    made.agent.provider = SMALL_LOCAL;
    return made;
  }

  test("/tune reports what the model is, what fits, and what it would change", async () => {
    const { ctx, config } = tuneContext();
    const before = { ...config };
    const { output } = await quietly(() => handleCommand("/tune", ctx));
    assert.match(output, /qwen2\.5-coder:1\.5b/);
    assert.match(output, /read from\s+ollama \/api\/show/);
    assert.match(output, /1\.5B parameters/);
    assert.match(output, /32,768 tokens fits, limited by model/, "the window it was trained for is what fits on a roomy machine");
    assert.match(output, /would change/);
    assert.match(output, /\/tune apply/, "the report says how to accept it");
    for (const key of Object.keys(before)) {
      if (key === "sources") continue;
      assert.deepEqual(config[key], before[key], `${key} changed, but /tune on its own is only a proposal`);
    }
  });

  test("/tune apply accepts the proposal for this session and says it did", async () => {
    const dir = await tempProject();
    const { ctx, config, agent, measured, painted } = tuneContext({ workspace: { roots: [dir], primary: dir, display: (p) => p } });
    agent.systemPrompt = "the old briefing";
    const { output } = await quietly(() => handleCommand("/tune apply", ctx));
    assert.match(output, /Applied \d+ settings? to this session/);
    assert.match(output, /\/tune save writes them to your config as well/);
    assert.equal(config.numCtx, 32768, "the window the model was trained for is what fits this one");
    assert.equal(config.sources.numCtx, "auto", "an applied value is marked as tuned, so tuning may revise it later");
    assert.equal(agent.systemPrompt, "", "the briefing is rebuilt, because the tool set and prompt style just moved");
    assert.ok(measured.length >= 1, "the context figure is re-measured");
    assert.ok(painted.length >= 1, "and the status bar repainted");
    assert.deepEqual(await readConfigFile({ scope: "project", cwd: dir }), {}, "apply is not save");
  });

  test("/tune save --project writes the fitted settings to a file", async () => {
    const dir = await tempProject();
    const { ctx, config } = tuneContext({ workspace: { roots: [dir], primary: dir, display: (p) => p } });
    const { output } = await quietly(() => handleCommand("/tune save --project", ctx));
    assert.match(output, /Saved \d+ settings? to/);
    const saved = await readConfigFile({ scope: "project", cwd: dir });
    assert.equal(saved.numCtx, 32768);
    assert.equal(config.sources.numCtx, "project", "a saved value belongs to the file it was saved in");
  });

  test("/tune leaves a setting the user chose alone and says why", async () => {
    const { ctx, config } = tuneContext();
    config.numCtx = 8192;
    config.sources = { numCtx: "flag" };
    const { output } = await quietly(() => handleCommand("/tune", ctx));
    assert.match(output, /left alone, because you chose them/);
    assert.match(output, /a command-line flag/);
    assert.match(output, /tuning would have said 32768/);
    await quietly(() => handleCommand("/tune apply", ctx));
    assert.equal(config.numCtx, 8192, "not even apply overrides a value the user set");
  });

  test("/tune on, off and ask are settings like any other, and --session keeps them here", async () => {
    const dir = await tempProject();
    const { ctx, config } = tuneContext({ workspace: { roots: [dir], primary: dir, display: (p) => p } });
    for (const verb of ["on", "off", "ask"]) {
      const { output } = await quietly(() => handleCommand(`/tune ${verb} --session`, ctx));
      assert.equal(config.autoTune, verb);
      assert.match(output, new RegExp(`autoTune is now ${verb}`));
      assert.match(output, /for this session only/);
    }
    assert.match((await quietly(() => handleCommand("/tune off --session", ctx))).output, /exactly as they are/);
    assert.deepEqual(await readConfigFile({ scope: "project", cwd: dir }), {}, "--session writes nothing");
  });

  test("/tune off is remembered in the config when no flag says otherwise", async () => {
    const dir = await tempProject();
    const { ctx, config } = tuneContext({ workspace: { roots: [dir], primary: dir, display: (p) => p } });
    const { output } = await quietly(() => handleCommand("/tune off --project", ctx));
    assert.match(output, /saved to/);
    assert.equal(config.sources.autoTune, "project");
    assert.deepEqual(await readConfigFile({ scope: "project", cwd: dir }), { autoTune: "off" });
  });

  test("/tune refuses a verb it does not know and lists the ones it does", async () => {
    const { ctx, config } = tuneContext();
    const before = config.numCtx;
    const { output } = await quietly(() => handleCommand("/tune everything", ctx));
    assert.match(output, /\/tune apply/);
    assert.match(output, /\/tune save/);
    assert.match(output, /on, off or ask/);
    assert.equal(config.numCtx, before, "a refused command changes nothing");
  });

  test("/tune survives a provider that cannot describe its model", async () => {
    const { ctx, config } = tuneContext();
    ctx.agent.provider = { label: "Mystery", health: async () => ({ ok: true }) };
    config.model = "some-model-nobody-has-heard-of";
    const { output } = await quietly(() => handleCommand("/tune", ctx));
    assert.match(output, /some-model-nobody-has-heard-of/);
    assert.match(output, /read from\s+the model's name/);
    assert.ok(!/undefined|NaN|\[object/.test(output), "an unknown model is described in words, not in gaps");
  });

  test("tuningReport is printable without a terminal and never leaves a blank field", async () => {
    const { ctx } = tuneContext();
    await quietly(() => handleCommand("/tune", ctx));
    const plan = ctx.agent.tuning;
    assert.ok(plan, "the plan is kept on the agent, so the status bar and /model can read it");
    const lines = tuningReport(plan, ctx.config, { verbose: false });
    const text = stripAnsi(lines.join("\n"));
    assert.match(text, /model/);
    assert.ok(!text.includes("undefined"));
    assert.ok(!/machine/.test(text), "the short form leaves the machine out");
  });
}
