// The settings schema and the configuration layers: what a user may change, how the
// text they type is understood, and which file wins when two of them disagree.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULTS,
  MODES,
  PRESETS,
  SETTINGS,
  SETTING_GROUPS,
  UNLIMITED,
  coerceSetting,
  describeSetting,
  formatSettingValue,
  isUnlimited,
  loadConfig,
  parseCount,
  providerOptions,
  settingGroups,
  settingNumber,
  settingsSnapshot,
} from "../../src/config.js";
import { PROTOCOLS } from "../../src/providers.js";

// A temporary home and a temporary project, so both configuration layers can be
// written and read without going anywhere near the real home directory. The module is
// imported afresh under a query string, because it reads the home directory once when
// it loads, and the environment variables the config layer honours are cleared for
// the duration so the machine running the test cannot change the answer.
const ENV_KEYS = [
  "HOME", "USERPROFILE", "SUPER_NASTIK_PROVIDER", "SUPER_NASTIK_MODEL", "NASTIK_MODEL",
  "SUPER_NASTIK_BASE_URL", "SUPER_NASTIK_API_KEY", "SUPER_NASTIK_API_VERSION",
  "AZURE_OPENAI_API_VERSION", "OLLAMA_HOST",
];

async function withFakeHome(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nastik-config-"));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(path.join(project, ".super-nastik"), { recursive: true });
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const config = await import(`../../src/config.js?home=${encodeURIComponent(root)}`);
    return await fn({ config, home, project });
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}

const writeJson = async (file, value) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
};

export default function register(test, { assert }) {
  // ─── the schema describes every key, once ─────────────────────────────────────

  test("every setting the agent has a default for is described in the schema", () => {
    const described = new Set(SETTINGS.map((item) => item.key));
    const missing = Object.keys(DEFAULTS).filter((key) => !described.has(key));
    assert.deepEqual(missing, [], "a key with a default but no description would be invisible in /config");
  });

  test("the schema describes nothing the agent does not actually have a default for", () => {
    const orphans = SETTINGS.filter((item) => !(item.key in DEFAULTS)).map((item) => item.key);
    assert.deepEqual(orphans, [], "a described key with no default would read as unset forever");
  });

  test("each setting explains in a sentence why it exists", () => {
    for (const item of SETTINGS) {
      assert.equal(typeof item.about, "string");
      assert.ok(item.about.trim().length > 20, `${item.key} needs a real explanation, got "${item.about}"`);
      assert.match(item.about.trim(), /\.$/, `${item.key} should read as a sentence`);
      assert.ok(["string", "number", "boolean", "enum", "list", "object"].includes(item.type), `${item.key} has an odd type`);
      if (item.type === "enum") assert.ok(item.choices?.length, `${item.key} is an enum with no choices`);
      assert.ok(SETTING_GROUPS.includes(item.group), `${item.key} belongs to no known group`);
    }
  });

  test("every group that has settings in it is one the settings screen will draw", () => {
    const used = [...new Set(SETTINGS.map((item) => item.group))];
    const listed = settingGroups();
    for (const group of used) assert.ok(listed.includes(group), `${group} would never be shown`);
    assert.deepEqual(listed, SETTING_GROUPS.filter((group) => used.includes(group)), "the order stays the one the schema declares");
  });

  test("a setting can be looked up by name, and an unknown name comes back as nothing", () => {
    assert.equal(describeSetting("numCtx").type, "number");
    assert.equal(describeSetting("numCtx").default, DEFAULTS.numCtx);
    assert.equal(describeSetting("no-such-setting"), null);
  });

  test("the settings that hold a secret are the ones marked secret", () => {
    assert.equal(describeSetting("apiKey").secret, true);
    assert.ok(!describeSetting("model").secret, "a model name is not a secret");
  });

  // ─── counts people actually type ──────────────────────────────────────────────

  test("a count can be written the short way, the long way or with separators", () => {
    assert.equal(parseCount("32k"), 32_768);
    assert.equal(parseCount("128,000"), 128_000);
    assert.equal(parseCount("1m"), 1_048_576);
    assert.equal(parseCount("2048"), 2048);
    assert.equal(parseCount(" 8K "), 8192, "spaces and capitals are forgiven");
    assert.equal(parseCount("1_000"), 1000);
    assert.equal(parseCount("-1"), -1, "minus one is how a limit is switched off");
    assert.equal(parseCount(1024), 1024, "a number needs no parsing");
  });

  test("something that is not a count is refused rather than guessed at", () => {
    for (const raw of ["", "   ", "lots", "12kk", "3 apples", "k", null, undefined, {}]) {
      assert.equal(parseCount(raw), null, `${JSON.stringify(raw)} is not a number`);
    }
  });

  // ─── understanding what the user typed ────────────────────────────────────────

  test("a switch can be turned on with any of the words people use for yes", () => {
    for (const raw of ["on", "yes", "y", "true", "1", "enable", "enabled", true]) {
      const result = coerceSetting("thinking", raw);
      assert.equal(result.ok, true, `${raw} should turn it on`);
      assert.equal(result.value, true);
    }
  });

  test("a switch can be turned off with any of the words people use for no", () => {
    for (const raw of ["off", "no", "n", "false", "0", "disable", "disabled", false]) {
      const result = coerceSetting("thinking", raw);
      assert.equal(result.ok, true, `${raw} should turn it off`);
      assert.equal(result.value, false);
    }
  });

  test("a switch given a word that means neither says what it would have taken", () => {
    const result = coerceSetting("thinking", "maybe");
    assert.equal(result.ok, false);
    assert.match(result.error, /thinking is on or off/);
    assert.match(result.error, /on, off, true or false/);
  });

  test("a list can be typed with commas, on separate lines, or as JSON", () => {
    assert.deepEqual(coerceSetting("alwaysAllow", "read_file, grep").value, ["read_file", "grep"]);
    assert.deepEqual(coerceSetting("alwaysAllow", "read_file\ngrep\n").value, ["read_file", "grep"]);
    assert.deepEqual(coerceSetting("alwaysAllow", '["read_file","grep"]').value, ["read_file", "grep"]);
    assert.deepEqual(coerceSetting("toolGroups", ["files", " git "]).value, ["files", "git"], "an array is tidied, not rejected");
    assert.deepEqual(coerceSetting("toolGroups", "none").value, [], "saying none empties the list");
    assert.deepEqual(coerceSetting("toolGroups", "").value, []);
  });

  test("a list written as broken JSON falls back to reading it as plain text", () => {
    assert.deepEqual(coerceSetting("alwaysAllow", "[read_file, grep").value, ["[read_file", "grep"]);
  });

  test("an object setting takes JSON, and an object straight through", () => {
    const parsed = coerceSetting("pricing", '{"gpt-4o-mini": {"in": 0.15, "out": 0.6}}');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.value["gpt-4o-mini"].in, 0.15);
    assert.deepEqual(coerceSetting("mcpServers", { docs: { command: "node" } }).value, { docs: { command: "node" } });
    assert.deepEqual(coerceSetting("pricing", "").value, {}, "clearing it is allowed");
  });

  test("an object setting given something that is not an object shows the shape it wanted", () => {
    for (const raw of ["not json", "[1,2]", "42"]) {
      const result = coerceSetting("pricing", raw);
      assert.equal(result.ok, false, `${raw} is not an object`);
      assert.match(result.error, /takes a JSON object/);
      assert.match(result.error, /gpt-4o-mini/, "the message shows an example that works");
    }
  });

  test("an enum takes only its own members, and lists them when it refuses", () => {
    assert.equal(coerceSetting("mode", "plan").value, "plan");
    assert.equal(coerceSetting("toolMode", "native").value, "native");
    const refused = coerceSetting("mode", "sideways");
    assert.equal(refused.ok, false);
    assert.match(refused.error, /mode is one of/);
    for (const mode of MODES) assert.ok(refused.error.includes(mode), `${mode} should be offered`);
  });

  test("a setting nobody has heard of is refused by name, with somewhere to look", () => {
    const result = coerceSetting("turboMode", "on");
    assert.equal(result.ok, false);
    assert.match(result.error, /There is no setting called turboMode/);
    assert.match(result.error, /\/config/);
  });

  test("a context window is taken in the sizes a machine can really hold", () => {
    const schema = describeSetting("numCtx");
    assert.equal(coerceSetting("numCtx", "1024").value, 1024, "the smallest window the schema allows");
    assert.equal(coerceSetting("numCtx", "16m").value, 16_777_216, "and the largest, which is 16m in the shorthand");
    assert.equal(coerceSetting("numCtx", "32k").value, 32_768);
    assert.equal(schema.max, 16_777_216, "the ceiling is high enough that a big machine is never the thing held back");
  });

  test("a context window outside what the schema allows is refused with both bounds and the number given", () => {
    const schema = describeSetting("numCtx");
    const tooSmall = coerceSetting("numCtx", "512");
    assert.equal(tooSmall.ok, false);
    // The bounds are read from the schema rather than written out here, so raising the
    // ceiling is a one-line change instead of a change and a stale assertion.
    assert.match(tooSmall.error, new RegExp(`between ${schema.min} and ${schema.max}`));
    assert.match(tooSmall.error, /You asked for 512/);
    assert.equal(coerceSetting("numCtx", "32m").ok, false, "thirty-two million tokens is not a window anyone has");
    assert.match(coerceSetting("numCtx", "plenty").error, /takes a number/);
  });

  test("a window can be asked for as a word, and comes back as one settled spelling", () => {
    for (const word of ["max", "maximum", "unlimited", "infinite", "infinity", "MAX", " max "]) {
      const taken = coerceSetting("numCtx", word);
      assert.equal(taken.ok, true, `${word} is a way of asking for an unlimited window`);
      assert.equal(taken.value, UNLIMITED, `${word} is stored as the one spelling that survives a JSON round trip`);
    }
    assert.equal(coerceSetting("maxTokens", "max").value, UNLIMITED, "a reply cap can be unlimited too");
    assert.equal(coerceSetting("temperature", "max").ok, false, "a setting that has no unlimited still refuses the word");
    assert.equal(JSON.parse(JSON.stringify({ numCtx: UNLIMITED })).numCtx, UNLIMITED,
      "Infinity would have come back as null and silently lost the setting");
  });

  test("everything that means unlimited is recognised, and nothing else is", () => {
    for (const value of ["max", "unlimited", "inf", 0, "0", Infinity]) {
      assert.equal(isUnlimited(value), true, `${String(value)} asks for no limit`);
    }
    for (const value of [-1, 1024, "32k", "", null, undefined, "maximal", {}]) {
      assert.equal(isUnlimited(value), false, `${String(value)} is not a way of asking for no limit`);
    }
  });

  test("a setting read as a number gives Infinity for unlimited and never NaN", () => {
    assert.equal(settingNumber("max", 16_384), Infinity, "unlimited is a real value in arithmetic, unlike NaN");
    assert.equal(settingNumber(32_768, 16_384), 32_768);
    assert.equal(settingNumber("32k", 16_384), 32_768, "the shorthand a person types is read, not coerced to NaN");
    assert.equal(settingNumber("nonsense", 16_384), 16_384, "and anything unreadable falls back rather than poisoning the sum");
    assert.equal(settingNumber(undefined, 4096), 4096);
    assert.ok(!Number.isNaN(settingNumber("max")), "NaN is the one answer that must never come out of here");
  });

  test("minus one is accepted where it means let the provider decide", () => {
    assert.equal(coerceSetting("maxTokens", "-1").value, -1);
    assert.equal(coerceSetting("thinkingBudget", "-1").value, -1);
    assert.equal(coerceSetting("maxTokens", "-2").ok, false, "any other negative number is a mistake");
  });

  // ─── what the settings screen shows ───────────────────────────────────────────

  test("the snapshot marks the values this machine has changed and leaves the rest alone", () => {
    const rows = settingsSnapshot({ ...DEFAULTS, numCtx: 32_768, alwaysAllow: ["read_file"] });
    const byKey = new Map(rows.map((row) => [row.key, row]));
    assert.equal(byKey.get("numCtx").changed, true);
    assert.equal(byKey.get("numCtx").value, 32_768);
    assert.equal(byKey.get("numCtx").default, DEFAULTS.numCtx);
    assert.equal(byKey.get("alwaysAllow").changed, true, "a list that gained an entry counts as changed");
    assert.equal(byKey.get("temperature").changed, false);
    assert.equal(byKey.get("mode").changed, false);
    assert.equal(rows.length, SETTINGS.length, "every setting appears, changed or not");
  });

  test("a setting the config never mentions falls back to its default and reads as unchanged", () => {
    const rows = settingsSnapshot({});
    for (const row of rows) {
      assert.deepEqual(row.value, row.default, `${row.key} should show its default`);
      assert.equal(row.changed, false, `${row.key} was never touched`);
      assert.ok(row.about.length > 20);
      assert.equal(row.secret, Boolean(describeSetting(row.key).secret));
    }
  });

  test("a secret is shown as a stub with its length, never in full", () => {
    const item = describeSetting("apiKey");
    const shown = formatSettingValue(item, "sk-proj-abcdefghijklmnop");
    assert.ok(!shown.includes("abcdefghijklmnop"), "the key itself must not be echoed");
    assert.ok(shown.startsWith("sk-p"), "just enough to recognise which key it is");
    assert.match(shown, /24 characters/);
  });

  test("an empty value reads as unset rather than as a blank line", () => {
    const item = describeSetting("baseUrl");
    assert.equal(formatSettingValue(item, ""), "unset");
    assert.equal(formatSettingValue(item, null), "unset");
    assert.equal(formatSettingValue(item, undefined), "unset");
    assert.equal(formatSettingValue(describeSetting("apiKey"), ""), "unset", "an unset secret says so too");
  });

  test("lists, objects, switches and numbers each read the way a person would say them", () => {
    assert.equal(formatSettingValue(describeSetting("alwaysAllow"), ["read_file", "grep"]), "read_file, grep");
    assert.equal(formatSettingValue(describeSetting("alwaysAllow"), []), "none");
    assert.equal(formatSettingValue(describeSetting("pricing"), {}), "none");
    assert.match(formatSettingValue(describeSetting("pricing"), { "gpt-4o": {}, "gpt-5": {} }), /2 entries: gpt-4o, gpt-5/);
    assert.equal(formatSettingValue(describeSetting("thinking"), true), "on");
    assert.equal(formatSettingValue(describeSetting("thinking"), false), "off");
    assert.equal(formatSettingValue(describeSetting("numCtx"), 16_384), "16384");
    // Zero is a value, not a blank. On a setting that can be unlimited, zero *is* the
    // request for no limit — the Unix spelling of it — so the claim is made against a
    // setting that has no unlimited to be confused with.
    assert.equal(formatSettingValue(describeSetting("maxRounds"), 0), "0", "zero is a value, not a blank");
    assert.equal(formatSettingValue(describeSetting("numCtx"), 0), "unlimited", "on a window, zero is how Unix spells no limit");
    assert.equal(formatSettingValue(describeSetting("numCtx"), UNLIMITED), "unlimited");
    assert.equal(formatSettingValue(describeSetting("maxTokens"), UNLIMITED), "unlimited");
    assert.equal(formatSettingValue(describeSetting("maxTokens"), -1), "-1", "minus one still means let the provider decide");
  });

  // ─── which file wins ──────────────────────────────────────────────────────────

  test("a project setting beats the same setting set globally, and a flag beats them both", async () => {
    await withFakeHome(async ({ config, home, project }) => {
      assert.ok(config.GLOBAL_CONFIG.startsWith(home), "this test must never write to the real home directory");
      await writeJson(config.GLOBAL_CONFIG, { temperature: 0.5, maxRounds: 11 });
      await writeJson(path.join(project, ".super-nastik", "config.json"), { temperature: 0.9 });

      const merged = await config.loadConfig({ cwd: project });
      assert.equal(merged.temperature, 0.9, "the project decides what the project uses");
      assert.equal(merged.maxRounds, 11, "and a global setting the project is silent about still applies");
      assert.equal(merged.historyLimit, DEFAULTS.historyLimit, "anything neither file mentions keeps its default");

      const overridden = await config.loadConfig({ cwd: project, overrides: { temperature: 0.1, maxRounds: 2 } });
      assert.equal(overridden.temperature, 0.1, "a command-line flag is the last word");
      assert.equal(overridden.maxRounds, 2);
    });
  });

  test("a saved project setting is read back from the project folder, not from the home directory", async () => {
    await withFakeHome(async ({ config, home, project }) => {
      const saved = await config.saveConfig({ maxRounds: 7 }, { scope: "project", cwd: project });
      assert.ok(saved.file.startsWith(project), `the project file should live in the project, got ${saved.file}`);
      assert.ok(!saved.file.startsWith(home));
      assert.equal((await config.loadConfig({ cwd: project })).maxRounds, 7);
    });
  });

  test("an override nobody gave is dropped, and an empty one clears the setting", async () => {
    await withFakeHome(async ({ config, project }) => {
      await writeJson(path.join(project, ".super-nastik", "config.json"), { maxRounds: 5, baseUrl: "http://box:11434", keepAlive: "10m" });
      const merged = await config.loadConfig({ cwd: project, overrides: { maxRounds: undefined, keepAlive: "" } });
      assert.equal(merged.maxRounds, 5, "a flag that was not passed must not erase the file");
      // Every override comes from something the user typed on this run, so --keep-alive=
      // is a deliberate "clear this" rather than an accident.
      assert.equal(merged.keepAlive, "", "an empty flag clears the configured value");
      assert.equal(merged.sources.keepAlive, "flag");
      assert.equal(merged.sources.maxRounds, "project");
    });
  });

  test("clearing baseUrl on the command line falls back to the provider's own endpoint", async () => {
    await withFakeHome(async ({ config, project }) => {
      await writeJson(path.join(project, ".super-nastik", "config.json"), { provider: "ollama", baseUrl: "http://box:11434" });
      const merged = await config.loadConfig({ cwd: project, overrides: { baseUrl: "" } });
      assert.equal(merged.baseUrl, PRESETS.ollama.baseUrl, "an emptied endpoint returns to the preset instead of being blank");
    });
  });

  test("the loaded config names the protocol, the label and the paths the session will use", async () => {
    await withFakeHome(async ({ config, project }) => {
      await writeJson(path.join(project, ".super-nastik", "config.json"), { provider: "anthropic" });
      const merged = await config.loadConfig({ cwd: project });
      assert.equal(merged.kind, "anthropic");
      assert.equal(merged.providerLabel, "Anthropic");
      assert.equal(merged.keyEnv, "ANTHROPIC_API_KEY", "so a missing key can be reported by name");
      assert.equal(merged.model, PRESETS.anthropic.model, "an unset model falls back to the preset");
      assert.equal(merged.baseUrl, PRESETS.anthropic.baseUrl);
      assert.equal(merged.paths.projectDir, path.join(project, ".super-nastik"));
      assert.equal(merged.paths.sessions, path.join(project, ".super-nastik", "sessions"));
    });
  });

  test("a mode that is not a mode is quietly corrected rather than carried into the session", async () => {
    await withFakeHome(async ({ config, project }) => {
      await writeJson(path.join(project, ".super-nastik", "config.json"), { mode: "sideways", alwaysAllow: "not a list" });
      const merged = await config.loadConfig({ cwd: project });
      assert.equal(merged.mode, "ask");
      assert.deepEqual(merged.alwaysAllow, [], "and a malformed allow list cannot crash the approval check");
    });
  });

  // ─── the presets ──────────────────────────────────────────────────────────────

  test("every preset speaks one of the protocols the provider layer implements", () => {
    for (const [id, preset] of Object.entries(PRESETS)) {
      assert.ok(PROTOCOLS.includes(preset.kind), `${id} claims the unknown protocol ${preset.kind}`);
      assert.ok(preset.label && preset.label.length > 1, `${id} needs a name to show the user`);
      assert.equal(typeof preset.model, "string");
      assert.equal(typeof preset.baseUrl, "string");
    }
  });

  test("every hosted preset names the environment variable its key comes from", () => {
    for (const [id, preset] of Object.entries(PRESETS)) {
      const local = /^https?:\/\/(127\.0\.0\.1|localhost)/.test(preset.baseUrl);
      if (local) {
        assert.equal(preset.keyEnv, null, `${id} runs on this machine and needs no key`);
        continue;
      }
      assert.ok(preset.keyEnv, `${id} is hosted, so a missing key must be reportable by name`);
      assert.match(preset.keyEnv, /^[A-Z][A-Z0-9_]*_API_KEY$/, `${id} should name a plain environment variable`);
    }
  });

  test("the provider list the settings screen draws carries the id alongside each preset", () => {
    const options = providerOptions();
    assert.equal(options.length, Object.keys(PRESETS).length);
    const ollama = options.find((option) => option.id === "ollama");
    assert.equal(ollama.kind, "ollama");
    assert.equal(ollama.label, "Ollama");
    assert.deepEqual(coerceSetting("provider", "openrouter"), { ok: true, value: "openrouter" });
    assert.match(coerceSetting("provider", "not-a-provider").error, /provider is one of/);
  });

  test("Azure is left without defaults on purpose, because only the user knows its deployment", () => {
    assert.equal(PRESETS.azure.baseUrl, "");
    assert.equal(PRESETS.azure.model, "", "the model name on Azure is the deployment name");
    assert.equal(PRESETS.azure.keyEnv, "AZURE_OPENAI_API_KEY");
    assert.equal(describeSetting("apiVersion").group, "model", "and the api-version Azure needs is settable");
  });



}

