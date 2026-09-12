// Configuration: defaults <- global config <- project config <- env <- CLI flags.
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { INDEXED_LANGUAGES } from "./language.js";

export const GLOBAL_DIR = path.join(os.homedir(), ".super-nastik");
export const GLOBAL_CONFIG = path.join(GLOBAL_DIR, "config.json");
export const PROJECT_DIR_NAME = ".super-nastik";

// Every provider is one of four wire protocols: ollama, openai-compatible,
// anthropic, gemini. A preset is only a starting point: baseUrl, model and apiKey
// can each be overridden, so an endpoint we have never heard of still works as long
// as it speaks one of the four.
export const PRESETS = {
  ollama: { kind: "ollama", label: "Ollama", baseUrl: "http://127.0.0.1:11434", model: "nastik-pico:base", keyEnv: null },
  lmstudio: { kind: "openai", label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1", model: "local-model", keyEnv: null },
  llamacpp: { kind: "openai", label: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1", model: "local-model", keyEnv: null },
  vllm: { kind: "openai", label: "vLLM", baseUrl: "http://127.0.0.1:8000/v1", model: "local-model", keyEnv: null },
  nvidia: { kind: "openai", label: "NVIDIA NIM", baseUrl: "https://integrate.api.nvidia.com/v1", model: "minimaxai/minimax-m3", keyEnv: "NVIDIA_API_KEY" },
  openai: { kind: "openai", label: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", keyEnv: "OPENAI_API_KEY" },
  openrouter: { kind: "openai", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "qwen/qwen3-coder", keyEnv: "OPENROUTER_API_KEY" },
  groq: { kind: "openai", label: "Groq", baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.3-70b-versatile", keyEnv: "GROQ_API_KEY" },
  deepseek: { kind: "openai", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", keyEnv: "DEEPSEEK_API_KEY" },
  mistral: { kind: "openai", label: "Mistral", baseUrl: "https://api.mistral.ai/v1", model: "mistral-large-latest", keyEnv: "MISTRAL_API_KEY" },
  together: { kind: "openai", label: "Together", baseUrl: "https://api.together.xyz/v1", model: "Qwen/Qwen2.5-Coder-32B-Instruct", keyEnv: "TOGETHER_API_KEY" },
  xai: { kind: "openai", label: "xAI", baseUrl: "https://api.x.ai/v1", model: "grok-4-fast", keyEnv: "XAI_API_KEY" },
  fireworks: { kind: "openai", label: "Fireworks", baseUrl: "https://api.fireworks.ai/inference/v1", model: "accounts/fireworks/models/qwen3-coder-480b-a35b-instruct", keyEnv: "FIREWORKS_API_KEY" },
  cerebras: { kind: "openai", label: "Cerebras", baseUrl: "https://api.cerebras.ai/v1", model: "qwen-3-coder-480b", keyEnv: "CEREBRAS_API_KEY" },
  // Azure serves each model from its own deployment, so baseUrl must be the resource
  // endpoint and model must be the deployment name. There is no sensible default.
  azure: { kind: "openai", label: "Azure OpenAI", baseUrl: "", model: "", keyEnv: "AZURE_OPENAI_API_KEY" },
  gemini: { kind: "gemini", label: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-flash", keyEnv: "GEMINI_API_KEY" },
  // The compatibility layer is kept for anyone who needs an OpenAI-shaped Gemini.
  "gemini-openai": { kind: "openai", label: "Gemini (OpenAI layer)", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "gemini-2.0-flash", keyEnv: "GEMINI_API_KEY" },
  anthropic: { kind: "anthropic", label: "Anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-5", keyEnv: "ANTHROPIC_API_KEY" },
};

export const MODES = ["ask", "auto-edit", "yolo", "plan", "hack"];

export const DEFAULTS = {
  provider: "ollama",
  model: "",
  baseUrl: "",
  apiKey: "",
  temperature: 0.25,
  topP: 0.9,
  numCtx: 16384,
  maxTokens: -1,
  keepAlive: "10m",
  thinking: false,
  thinkingBudget: -1,
  requestTimeoutMs: 600_000,
  apiVersion: "",
  appTitle: "Super Nastik",
  appUrl: "https://github.com/nastik-ai",
  mode: "ask",
  toolMode: "auto", // auto | native | text
  maxRounds: 30,
  maxFileBytes: 1_000_000,
  maxOutputChars: 30_000,
  commandTimeoutMs: 120_000,
  retryAttempts: 3,
  autoContinue: 2,
  repairArgs: true,
  rejectPlaceholders: true,
  postEditCheck: true,
  postEditCallers: true,
  selfReview: true,
  testCommand: "",
  optimizeContext: true,
  contextGuard: true,
  memory: true,
  memoryBudget: 8000,
  skills: true,
  hooks: {},
  hookBudgetMs: 30_000,
  maxHooksPerEvent: 10,
  checkpoints: true,
  maxCheckpoints: 50,
  maxSessions: 100,
  maxAgentDepth: 1,
  teamConcurrency: 3,
  autoCompact: true,
  compactAt: 0.8,
  theme: "nastik",
  toolGroups: [],
  screen: true,
  window: true,
  historyLimit: 500,
  contextTree: true,
  alwaysAllow: [],
  pricing: {},
  showCost: true,
  mcpServers: {},
  searchProvider: "duckduckgo",
  searchUrl: "",
  searchApiKey: "",
  researchRounds: 0,
  researchPages: 0,
  researchDepth: "standard",
  parallelTools: true,
  promptCache: true,
  vim: false,
  mouse: true,
  ghost: true,
  // Fitting the agent to the model and the machine. autoTune stays at "ask" because a
  // model being loaded is not permission to rewrite the user's settings.
  autoTune: "ask",
  vramGb: 0,
  ramReserveGb: 0,
  promptStyle: "full",
  // What the agent keeps from working here: the episodes it learned from, the standing
  // instructions it was given, the past sessions it can search, and the quiet work it
  // does between turns. All on by default, all off with one word.
  learn: true,
  learnMax: 200,
  soul: true,
  soulBudget: 1400,
  recall: true,
  recallPassage: 900,
  recallMaxSessions: 400,
  jobs: true,
  jobsIdleMs: 0,
  jobsOff: [],
  // The body layer. Each dial is separate, because someone who wants the temperature
  // left alone may still want to be asked before a write.
  soma: true,
  somaFloor: 0.05,
  somaHeat: true,
  somaGuard: true,
  somaBreath: true,
  somaReach: true,
  somaReflex: true,
  somaWard: true,
};

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; }
}

// ─── the environment ────────────────────────────────────────────────────────────

// Every setting can be given through the environment, which is what makes the agent
// usable from a CI job or a container where there is nowhere to type /set: the name is
// SUPER_NASTIK_ followed by the key in upper snake case, so numCtx is SUPER_NASTIK_NUM_CTX.
export function envNameFor(key) {
  const name = String(key || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toUpperCase();
  return `SUPER_NASTIK_${name}`;
}

// Names that were in use before the generic rule existed, or that another tool already
// sets for its own reasons. They are read as well, never instead.
const ENV_ALIASES = {
  model: ["NASTIK_MODEL"],
  apiVersion: ["AZURE_OPENAI_API_VERSION"],
  // Brave's own name for its key, so a machine that already has one configured for
  // something else needs nothing added here.
  searchApiKey: ["BRAVE_SEARCH_API_KEY", "BRAVE_API_KEY"],
  searchUrl: ["SEARXNG_URL"],
};

// A variable that will not coerce is reported rather than ignored: a typo in
// SUPER_NASTIK_NUM_CTX in a CI file is otherwise invisible for weeks.
export function pickEnv(env = process.env) {
  const values = {};
  const problems = [];
  for (const item of SETTINGS) {
    const names = [envNameFor(item.key), ...(ENV_ALIASES[item.key] || [])];
    const name = names.find((candidate) => env[candidate] !== undefined && String(env[candidate]).trim() !== "");
    if (!name) continue;
    const parsed = coerceSetting(item.key, env[name]);
    if (parsed.ok) values[item.key] = parsed.value;
    else problems.push(`${name} was ignored. ${parsed.error}`);
  }
  // Ollama's own variable, so a machine already pointing at a remote daemon needs no
  // further configuration here.
  if (env.OLLAMA_HOST && !values.baseUrl) values.ollamaHost = env.OLLAMA_HOST;
  return { values, problems };
}

// ─── loading ────────────────────────────────────────────────────────────────────

// Where every value came from. Auto-tuning reads this to know what it may touch, and
// /config prints it so a setting that seems to ignore the config file can be explained.
export const SOURCE_LABELS = {
  default: "built in",
  global: "your global config",
  project: "this project's config",
  env: "the environment",
  flag: "a command-line flag",
  session: "this session",
  auto: "tuned for this model",
};

function layer(target, sources, patch, origin) {
  for (const [key, value] of Object.entries(patch || {})) {
    target[key] = value;
    sources[key] = origin;
  }
}

export async function loadConfig({ cwd = process.cwd(), overrides = {}, env = process.env } = {}) {
  const global = (await readJson(GLOBAL_CONFIG)) || {};
  const project = (await readJson(path.join(cwd, PROJECT_DIR_NAME, "config.json"))) || {};
  const fromEnv = pickEnv(env);

  const merged = { ...DEFAULTS };
  const sources = Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, "default"]));
  layer(merged, sources, global, "global");
  layer(merged, sources, project, "project");
  layer(merged, sources, fromEnv.values, "env");
  layer(merged, sources, clean(overrides), "flag");

  const preset = PRESETS[merged.provider] || PRESETS.ollama;
  merged.kind = preset.kind;
  merged.providerLabel = preset.label;
  // The provider layer quotes this name when a key is missing or refused, which is
  // the difference between "401 Unauthorized" and "set GROQ_API_KEY".
  merged.keyEnv = preset.keyEnv || null;
  if (!merged.baseUrl) merged.baseUrl = merged.ollamaHost && preset.kind === "ollama" ? merged.ollamaHost : preset.baseUrl;
  if (!merged.model) merged.model = preset.model;
  if (!merged.apiKey && preset.keyEnv) merged.apiKey = process.env[preset.keyEnv] || "";
  merged.mode = MODES.includes(merged.mode) ? merged.mode : "ask";
  merged.alwaysAllow = Array.isArray(merged.alwaysAllow) ? merged.alwaysAllow : [];
  // A preset filling in baseUrl, model or the key from its environment variable is not
  // the user's choice, so provenance stays at whatever it was: still tunable, and /config
  // still reports it as built in.
  merged.sources = sources;
  merged.envProblems = fromEnv.problems;
  merged.paths = {
    globalDir: GLOBAL_DIR,
    globalConfig: GLOBAL_CONFIG,
    projectDir: path.join(cwd, PROJECT_DIR_NAME),
    history: path.join(GLOBAL_DIR, "history"),
    sessions: path.join(cwd, PROJECT_DIR_NAME, "sessions"),
  };
  return merged;
}

// An override is something the user typed on this run, so an empty string is a
// deliberate "clear this": --base-url= puts baseUrl back to the preset even when the
// config file names one. Only a value that was never given is dropped.
function clean(object) {
  return Object.fromEntries(Object.entries(object || {}).filter(([, value]) => value !== undefined && value !== null));
}

// Which file a scope writes to. Exported so /config can print the path it is about to
// edit rather than describing it in prose.
export function configFile({ scope = "global", cwd = process.cwd() } = {}) {
  return scope === "project" ? path.join(cwd, PROJECT_DIR_NAME, "config.json") : GLOBAL_CONFIG;
}

export async function readConfigFile({ scope = "global", cwd = process.cwd() } = {}) {
  return (await readJson(configFile({ scope, cwd }))) || {};
}

export async function saveConfig(partial, { scope = "global", cwd = process.cwd() } = {}) {
  const file = configFile({ scope, cwd });
  const current = (await readJson(file)) || {};
  // Writing a setting is deliberate, so an empty string is kept here even though
  // loadConfig ignores one. That is how a user clears baseUrl or apiKey and falls back
  // to the preset without editing the JSON by hand.
  const wanted = Object.fromEntries(Object.entries(partial || {}).filter(([, value]) => value !== undefined));
  const next = { ...current, ...wanted };
  for (const [key, value] of Object.entries(wanted)) if (value === null) delete next[key];
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return { file, config: next };
}

// Empty a scope's file rather than deleting it, so the path stays valid for an editor
// that already has it open and the next write does not have to recreate the directory.
export async function resetConfig({ scope = "global", cwd = process.cwd() } = {}) {
  const file = configFile({ scope, cwd });
  const current = (await readJson(file)) || {};
  const keys = Object.keys(current);
  if (keys.length) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "{}\n", "utf8");
  }
  return { file, cleared: keys };
}

export function providerOptions() {
  return Object.entries(PRESETS).map(([id, preset]) => ({ id, ...preset }));
}

// ─── the settings schema ────────────────────────────────────────────────────────

// One description of every key the user may change: its type, the group it belongs
// to, and a sentence saying why it exists. The settings screen, the /set command and
// the tests all read this instead of hard-coding a list, so a new key is described
// once and shows up everywhere.
export const SETTING_GROUPS = ["model", "machine", "context", "learning", "body", "limits", "safety", "interface", "tools", "cost"];

const entry = (key, type, group, about, extra = {}) => ({ key, type, group, about, default: DEFAULTS[key], ...extra });

export const SETTINGS = [
  entry("provider", "enum", "model", "Which service answers your prompts.", { choices: Object.keys(PRESETS) }),
  entry("model", "string", "model", "The model id to send, or the deployment name on Azure."),
  entry("baseUrl", "string", "model", "Override the endpoint when you self-host or use a proxy."),
  entry("apiKey", "string", "model", "The key for a hosted provider; the matching environment variable is used when this is empty.", { secret: true }),
  entry("apiVersion", "string", "model", "The api-version query parameter Azure OpenAI requires."),
  entry("temperature", "number", "model", "How adventurous the model is; low values keep code predictable.", { min: 0, max: 2 }),
  entry("topP", "number", "model", "Nucleus sampling cutoff, an alternative to temperature.", { min: 0, max: 1 }),
  entry("numCtx", "number", "model", "How many tokens of context to ask for; max sizes it to what this machine and model can hold and stops trimming the transcript.", { min: 1024, max: 16_777_216, unlimited: true }),
  entry("maxTokens", "number", "model", "Cap on the tokens in one reply; -1 leaves it to the provider and max asks for as much as the provider allows.", { min: -1, max: 2_097_152, unlimited: true }),
  entry("keepAlive", "string", "model", "How long Ollama keeps the model loaded after a turn."),
  entry("thinking", "boolean", "model", "Ask reasoning models to show their thinking, and stream it as it arrives."),
  entry("thinkingBudget", "number", "model", "Tokens a model may spend on thinking; -1 lets the provider decide.", { min: -1, max: 200_000 }),
  entry("promptCache", "boolean", "model", "Mark the stable parts of the prompt so a provider that bills for cache reuse charges less."),
  entry("appTitle", "string", "model", "The application name sent to providers that ask callers to identify themselves."),
  entry("appUrl", "string", "model", "The application URL sent alongside appTitle, used by OpenRouter."),

  entry("autoTune", "enum", "machine", "What to do when a model is loaded: ask before fitting the settings to it, tune without asking, or leave everything alone.", { choices: ["ask", "on", "off"] }),
  entry("vramGb", "number", "machine", "How much video memory to size the context window against, in gigabytes; 0 sizes it against system memory instead.", { min: 0, max: 1024 }),
  entry("ramReserveGb", "number", "machine", "How much system memory to leave for everything else when sizing the window; 0 reserves a fifth of it.", { min: 0, max: 512 }),
  entry("contextGuard", "boolean", "machine", "Hold an unlimited context window to what this machine can actually back, and say what was sent; off asks for the model's full trained length and lets the server answer for it."),

  entry("requestTimeoutMs", "number", "limits", "How long to wait for one reply before giving up on it.", { min: 5_000, max: 3_600_000 }),
  entry("maxRounds", "number", "limits", "How many tool rounds one request may take before the loop stops.", { min: 1, max: 500 }),
  entry("maxFileBytes", "number", "limits", "Largest file the read tools will open in one go.", { min: 1024, max: 100_000_000 }),
  entry("maxOutputChars", "number", "limits", "How much of a command's output is kept before it is trimmed.", { min: 500, max: 5_000_000 }),
  entry("commandTimeoutMs", "number", "limits", "How long a shell command may run before it is killed.", { min: 1000, max: 3_600_000 }),
  entry("retryAttempts", "number", "limits", "How many times a failed request is retried before the turn fails.", { min: 1, max: 10 }),
  entry("autoContinue", "number", "limits", "How often a reply cut off by the token limit is resumed automatically.", { min: 0, max: 10 }),
  entry("historyLimit", "number", "limits", "How many prompts to remember between sessions.", { min: 0, max: 100_000 }),
  entry("optimizeContext", "boolean", "limits", "Trim old and repeated context so long sessions keep fitting in the window."),

  entry("memory", "boolean", "context", "Load NASTIK.md and the project notes into the system prompt at the start of a session."),
  entry("memoryBudget", "number", "context", "How many tokens of remembered notes may enter the prompt before the rest is left out.", { min: 0, max: 200_000 }),
  entry("skills", "boolean", "context", "Offer saved skills to the model so it can follow a playbook you wrote."),
  entry("promptStyle", "enum", "context", "How much briefing to send with every turn: full, or brief for a small model in a small window.", { choices: ["full", "brief"] }),
  entry("autoCompact", "boolean", "context", "Summarise the older half of a long conversation automatically instead of failing on a full window."),
  entry("compactAt", "number", "context", "How full the context window may get, as a fraction, before compaction runs.", { min: 0.3, max: 0.99 }),
  entry("checkpoints", "boolean", "context", "Snapshot a file before the agent edits it, so /rewind can put it back."),
  entry("maxCheckpoints", "number", "context", "How many checkpoints to keep per project before the oldest are pruned.", { min: 1, max: 1000 }),
  entry("maxSessions", "number", "context", "How many past sessions to keep for /resume.", { min: 1, max: 10_000 }),

  entry("learn", "boolean", "learning", "Watch each request and keep what it taught: the habits that worked and the mistakes worth not repeating."),
  entry("learnMax", "number", "learning", "How many episodes to keep before the oldest are dropped.", { min: 10, max: 10_000 }),
  entry("soul", "boolean", "learning", "Read SOUL.md and the profiles it keeps beside it, so standing instructions survive the session."),
  entry("soulBudget", "number", "learning", "How many tokens of standing instructions may enter the prompt.", { min: 0, max: 40_000 }),
  entry("recall", "boolean", "learning", "Index past sessions so the agent can search what was said before."),
  entry("recallPassage", "number", "learning", "How large a passage of a past session counts as one searchable piece.", { min: 200, max: 4000 }),
  entry("recallMaxSessions", "number", "learning", "How many past sessions the index covers.", { min: 1, max: 5000 }),
  entry("jobs", "boolean", "learning", "Do the slow upkeep — indexing, reviewing, pruning — while you are reading rather than while you are waiting."),
  entry("jobsIdleMs", "number", "learning", "How long the prompt must be quiet before background work starts; 0 leaves each job its own wait.", { min: 0, max: 3_600_000 }),
  entry("jobsOff", "list", "learning", "Background jobs to leave alone, one name per entry."),

  entry("soma", "boolean", "body", "Let the session's own readings move the dials below: caution after a failure, ease after a good run."),
  entry("somaFloor", "number", "body", "How low the readings may push the temperature, whatever the strain.", { min: 0, max: 2 }),
  entry("somaHeat", "boolean", "body", "Cool the temperature while a run is going badly, so a stuck turn stops inventing."),
  entry("somaGuard", "boolean", "body", "Ask before a write the mode would have allowed, once the run has earned the caution."),
  entry("somaBreath", "boolean", "body", "Trim how much tool output enters the prompt while the window is filling up."),
  entry("somaReach", "boolean", "body", "Shorten the tool-round limit when a turn is running long with nothing to show."),
  entry("somaReflex", "boolean", "body", "Answer a greeting or a question about the session itself without spending a request on it."),
  entry("somaWard", "boolean", "body", "Fence fetched text off from the instructions, so a web page cannot tell the agent what to do."),

  entry("mode", "enum", "safety", "How much the agent may do without asking: ask, auto-edit, yolo, plan or hack (a security-audit posture that scans freely but still asks before it writes).", { choices: MODES }),
  entry("alwaysAllow", "list", "safety", "Tools that never need approval again, one name per entry."),
  entry("rejectPlaceholders", "boolean", "safety", "Refuse code that leaves a TODO or an ellipsis where real work belongs."),
  entry("postEditCheck", "boolean", "safety", `After every write to a ${INDEXED_LANGUAGES} file, report imports that point at nothing, names taken from a module that does not export them, and, in JavaScript and TypeScript, bindings declared twice.`),
  entry("postEditCallers", "boolean", "safety", "When a write removes an export, walk the attached folders and name the files that still import it."),
  entry("selfReview", "boolean", "safety", "Before a turn that changed files finishes, read its own diff for conflict markers, placeholders, breakpoints, credentials and claims the session's runs do not support, and hand what it finds back to the model once."),
  entry("repairArgs", "boolean", "safety", "Repair a tool call whose arguments are nearly right instead of failing the round."),
  entry("screen", "boolean", "interface", "Use the full-screen interface with a pinned header and status bar."),
  entry("theme", "enum", "interface", "Which colour theme to draw, or auto to follow what the terminal can show.", { choices: ["nastik", "midnight", "paper", "ember", "matrix", "mono", "auto"] }),
  entry("window", "boolean", "interface", "Open a separate terminal window when started from a graphical shell."),
  entry("contextTree", "boolean", "interface", "Show a project tree in the system prompt so the model knows the layout."),
  entry("vim", "boolean", "interface", "Use vim keys for editing the prompt and moving through scrollback."),
  entry("mouse", "boolean", "interface", "Let the mouse wheel scroll the transcript."),
  entry("ghost", "boolean", "interface", "Guess the rest of a line you have typed before, faint after the cursor; the Right arrow takes it."),
  entry("toolMode", "enum", "tools", "How tools are called: native schemas, the text protocol, or auto to detect it.", { choices: ["auto", "native", "text"] }),
  entry("testCommand", "string", "tools", "The command run_tests should run, when this project's own manifest does not say or says the wrong thing."),
  entry("toolGroups", "list", "tools", "Limit the agent to these tool groups; empty means every group."),
  entry("parallelTools", "boolean", "tools", "Allow several independent tool calls to run in one round."),
  entry("searchProvider", "enum", "tools", "Which engine web_search and deep_research query: DuckDuckGo needs nothing, Brave needs searchApiKey, SearXNG needs searchUrl, and none switches searching off.", { choices: ["duckduckgo", "brave", "searxng", "none"] }),
  entry("searchUrl", "string", "tools", "The SearXNG endpoint to search, when you run your own; empty uses the public instance."),
  entry("searchApiKey", "string", "tools", "The subscription key Brave Search requires.", { secret: true }),
  entry("researchDepth", "enum", "tools", "How hard deep_research works when nobody says: standard is a couple of rounds, deep is several and reads more pages.", { choices: ["standard", "deep"] }),
  entry("researchRounds", "number", "tools", "Search-read-check passes per research run; 0 follows researchDepth.", { min: 0, max: 8 }),
  entry("researchPages", "number", "tools", "Pages one research run may fetch and read; 0 follows researchDepth.", { min: 0, max: 30 }),
  entry("mcpServers", "object", "tools", "External MCP servers to connect, keyed by name."),
  entry("hooks", "object", "tools", "Shell commands to run on lifecycle events, keyed by event name."),
  entry("hookBudgetMs", "number", "tools", "How long every hook on one event may take together before the rest are skipped.", { min: 0, max: 600_000 }),
  entry("maxHooksPerEvent", "number", "tools", "How many hooks may run for a single event.", { min: 1, max: 100 }),
  entry("maxAgentDepth", "number", "tools", "How deep sub-agents may nest; 1 means a sub-agent cannot spawn its own.", { min: 0, max: 5 }),
  entry("teamConcurrency", "number", "tools", "How many teammates may run at once in a parallel team.", { min: 1, max: 8 }),
  entry("showCost", "boolean", "cost", "Show a running cost estimate for hosted providers."),
  entry("pricing", "object", "cost", "Your own rates per model, in dollars per million tokens, overriding the built-in table."),
];

const BY_KEY = new Map(SETTINGS.map((item) => [item.key, item]));

export function settingGroups() {
  const seen = SETTINGS.map((item) => item.group);
  return SETTING_GROUPS.filter((group) => seen.includes(group));
}

export function describeSetting(key) {
  return BY_KEY.get(String(key)) || null;
}

const TRUTHY = new Set(["true", "on", "yes", "y", "1", "enable", "enabled"]);
const FALSY = new Set(["false", "off", "no", "n", "0", "disable", "disabled", "none"]);

// People type "32k" and "128,000" far more readily than 32768. The k and m suffixes
// count in powers of two, because every number they are used for here — a context
// window, a token cap — is itself a power of two on the provider's side.
export function parseCount(raw) {
  const text = String(raw ?? "").trim().toLowerCase().replace(/[_,\s]/g, "");
  if (!text) return null;
  const match = /^(-?\d+(?:\.\d+)?)(k|m|g)?b?$/.exec(text);
  if (!match) return null;
  const scale = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[match[2]] || 1;
  const value = Number(match[1]) * scale;
  return Number.isFinite(value) ? value : null;
}

// ─── unlimited ──────────────────────────────────────────────────────────────────

// Two settings can be told to stop counting: the context window and the reply cap.
// "max" is the canonical spelling because it is the only one that survives a round
// trip through the config file — JSON.stringify(Infinity) is the string "null", so
// storing Infinity would quietly lose the setting on the next start — and because no
// arithmetic can produce it by accident, where 0 and -1 are both numbers this codebase
// already means other things by in other places.
export const UNLIMITED = "max";

// What a user might reasonably type for it. "0" and Infinity are accepted as well,
// through the numeric branch below, because a config file edited by hand is as valid a
// way to ask as the /set command is.
const UNLIMITED_WORDS = new Set(["max", "maximum", "unlimited", "infinite", "infinity", "inf"]);

export function isUnlimited(value) {
  if (typeof value === "number") return value === 0 || value === Infinity;
  if (typeof value !== "string") return false;
  const text = value.trim().toLowerCase();
  if (!text) return false;
  if (UNLIMITED_WORDS.has(text)) return true;
  const parsed = parseCount(text);
  return parsed === 0;
}

// One reader for both settings, so nothing downstream has to know that a window can be
// a word. Unlimited comes back as Infinity: comparisons and Math.min stay true, and the
// one place that must produce an integer for the wire is forced to say so out loud by
// asking for a resolved figure instead of by quietly getting NaN. A value that is
// neither a number nor unlimited falls back rather than poisoning the arithmetic —
// Number("32k") is NaN, and a NaN window reaches a provider as JSON null.
export function settingNumber(value, fallback = 0) {
  if (isUnlimited(value)) return Infinity;
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  const parsed = parseCount(value);
  return parsed === null ? fallback : parsed;
}

function coerceList(raw) {
  if (Array.isArray(raw)) return raw.map((item) => String(item).trim()).filter(Boolean);
  const text = String(raw ?? "").trim();
  if (!text || FALSY.has(text.toLowerCase())) return [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item).trim()).filter(Boolean);
    } catch { /* fall back to splitting the plain text */ }
  }
  return text.split(/[,\n]/).map((item) => item.trim()).filter(Boolean);
}

// One value, coerced from whatever the user typed. Every failure explains what would
// have been accepted, because a settings command that only says "invalid" makes the
// user guess.
export function coerceSetting(key, raw) {
  const item = describeSetting(key);
  if (!item) {
    return { ok: false, error: `There is no setting called ${key}. Run /config to see the list.` };
  }
  const text = typeof raw === "string" ? raw.trim() : raw;

  if (item.type === "boolean") {
    if (typeof text === "boolean") return { ok: true, value: text };
    const lower = String(text).toLowerCase();
    if (TRUTHY.has(lower)) return { ok: true, value: true };
    if (FALSY.has(lower)) return { ok: true, value: false };
    return { ok: false, error: `${key} is on or off. Say on, off, true or false.` };
  }

  if (item.type === "number") {
    // A setting that can be told to stop counting takes the word as well as the number,
    // and every spelling of it lands on the one canonical value so nothing downstream
    // has to know which one was typed.
    if (item.unlimited && isUnlimited(text)) return { ok: true, value: UNLIMITED };
    const value = typeof text === "number" ? text : parseCount(text);
    if (value === null || !Number.isFinite(value)) {
      return {
        ok: false,
        error: item.unlimited
          ? `${key} takes a number. You can write 32k, 128000, or max for as much as this machine can hold.`
          : `${key} takes a number. You can write 32k or 128000.`,
      };
    }
    const min = item.min ?? Number.NEGATIVE_INFINITY;
    const max = item.max ?? Number.POSITIVE_INFINITY;
    if (value < min || value > max) {
      return { ok: false, error: `${key} has to be between ${min} and ${max}. You asked for ${value}.` };
    }
    return { ok: true, value };
  }

  if (item.type === "enum") {
    const value = String(text);
    if (!item.choices?.includes(value)) {
      return { ok: false, error: `${key} is one of: ${item.choices.join(", ")}.` };
    }
    return { ok: true, value };
  }

  if (item.type === "list") return { ok: true, value: coerceList(text) };

  if (item.type === "object") {
    if (text && typeof text === "object") return { ok: true, value: text };
    const body = String(text || "").trim();
    if (!body) return { ok: true, value: {} };
    try {
      const parsed = JSON.parse(body);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      return { ok: true, value: parsed };
    } catch {
      return { ok: false, error: `${key} takes a JSON object, for example {"gpt-4o-mini": {"in": 0.15, "out": 0.6}}.` };
    }
  }

  return { ok: true, value: String(text ?? "") };
}

// What the settings screen draws: current value beside the default, so the user can
// see at a glance what they have changed on this machine, and where each value came from.
export function settingsSnapshot(config = {}) {
  const sources = config.sources && typeof config.sources === "object" ? config.sources : {};
  return SETTINGS.map((item) => {
    const value = config[item.key] === undefined ? item.default : config[item.key];
    const from = sources[item.key] || "default";
    return {
      key: item.key,
      value,
      default: item.default,
      type: item.type,
      group: item.group,
      about: item.about,
      choices: item.choices || null,
      secret: Boolean(item.secret),
      source: from,
      sourceLabel: SOURCE_LABELS[from] || from,
      env: envNameFor(item.key),
      changed: JSON.stringify(value ?? null) !== JSON.stringify(item.default ?? null),
    };
  });
}

// A settings value ready to print. Secrets are never echoed in full, and an empty
// value reads as "unset" rather than as an accidental blank line.
export function formatSettingValue(item, value) {
  if (item?.secret && value) return `${String(value).slice(0, 4)}… (${String(value).length} characters)`;
  // The window and the reply cap can be told to stop counting. Printing the sentinel
  // as "max" would read like a magic word; "unlimited" is what it means.
  if (item?.unlimited && isUnlimited(value)) return "unlimited";
  if (value === "" || value === null || value === undefined) return "unset";
  if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
  if (typeof value === "object") {
    const keys = Object.keys(value);
    return keys.length ? `${keys.length} entries: ${keys.slice(0, 4).join(", ")}` : "none";
  }
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
}

export default {
  loadConfig, saveConfig, resetConfig, configFile, readConfigFile, PRESETS, MODES, DEFAULTS, providerOptions,
  SETTINGS, SETTING_GROUPS, SOURCE_LABELS, settingGroups, describeSetting, coerceSetting,
  settingsSnapshot, formatSettingValue, parseCount, pickEnv, envNameFor, UNLIMITED, isUnlimited, settingNumber,
};
