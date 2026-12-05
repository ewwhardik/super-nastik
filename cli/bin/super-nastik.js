#!/usr/bin/env node
// Super Nastik — command-line entry point.
// Published by Nastik AI. Developed by Hardik.
import process from "node:process";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { loadConfig, MODES, PRESETS, providerOptions, saveConfig, coerceSetting, describeSetting, formatSettingValue, settingGroups, SETTINGS } from "../src/config.js";
import { createWorkspace } from "../src/workspace.js";
import { startRepl } from "../src/repl.js";
import { PRODUCT, ABOUT } from "../src/prompt.js";
import { tools, GROUPS, LEAN_GROUPS } from "../src/tools/index.js";
import { windowDecision, openInNewWindow, holdWindow } from "../src/window.js";
import * as ui from "../src/ui.js";
import { t } from "../src/theme.js";
import { runSocDemo, runIamDemo } from "../src/security/demo.js";
import { runAutonomousSocInvestigation } from "../src/security/soc.js";
import { runAutonomousIamMitigation } from "../src/security/iam.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HERE_FILE = fileURLToPath(import.meta.url);

const FLAGS = {
  "--provider": "provider",
  "-P": "provider",
  "--model": "model",
  "-m": "model",
  "--base-url": "baseUrl",
  "--api-key": "apiKey",
  "--mode": "mode",
  "--temperature": "temperature",
  "--num-ctx": "numCtx",
  "--max-tokens": "maxTokens",
  "--max-rounds": "maxRounds",
  "--tool-mode": "toolMode",
  "--theme": "theme",
};

const NUMERIC = new Set(["temperature", "numCtx", "maxTokens", "maxRounds"]);

function parseArgs(argv) {
  const overrides = {};
  const folders = [];
  let prompt = null;
  let action = "repl";
  let target = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") { action = "help"; continue; }
    if (arg === "--version" || arg === "-v") { action = "version"; continue; }
    if (arg === "--about") { action = "about"; continue; }
    if (arg === "--providers") { action = "providers"; continue; }
    if (arg === "--tools") { action = "tools"; continue; }
    if (arg === "--doctor") { action = "doctor"; continue; }
    if (arg === "--demo" || arg.startsWith("--demo=")) {
      action = "demo";
      target = arg.startsWith("--demo=") ? arg.slice(7).trim() : (argv[index + 1] && !argv[index + 1].startsWith("-") ? argv[++index] : "iam");
      continue;
    }
    if (arg === "--soc" || arg.startsWith("--soc=")) {
      action = "soc";
      target = arg.startsWith("--soc=") ? arg.slice(6).trim() : (argv[index + 1] && !argv[index + 1].startsWith("-") ? argv[++index] : "ALERT-2026-0841");
      continue;
    }
    if (arg === "--iam" || arg.startsWith("--iam=")) {
      action = "iam";
      target = arg.startsWith("--iam=") ? arg.slice(6).trim() : (argv[index + 1] && !argv[index + 1].startsWith("-") ? argv[++index] : "PaymentProcessorRole");
      continue;
    }
    if (arg === "--thinking") { overrides.thinking = true; continue; }
    if (arg === "--no-tree") { overrides.contextTree = false; continue; }
    if (arg === "--lean") { overrides.toolGroups = [...LEAN_GROUPS]; continue; }
    if (arg === "--no-optimize") { overrides.optimizeContext = false; continue; }
    if (arg === "--no-screen") { overrides.screen = false; continue; }
    if (arg === "--no-window") { overrides.window = false; continue; }
    if (arg === "--window") { overrides.window = true; continue; }
    if (arg === "--tools-only") {
      const value = argv[++index];
      const asked = String(value || "").split(/[\s,]+/).filter(Boolean);
      const unknown = asked.filter((group) => !GROUPS.some((entry) => entry.name === group));
      if (!asked.length || unknown.length) {
        return { error: `--tools-only needs a comma-separated list of tool groups. Known groups: ${GROUPS.map((entry) => entry.name).join(", ")}.` };
      }
      overrides.toolGroups = asked;
      continue;
    }
    if (arg === "--yolo") { overrides.mode = "yolo"; continue; }
    if (arg === "--plan") { overrides.mode = "plan"; continue; }
    if (arg === "--auto-edit") { overrides.mode = "auto-edit"; continue; }
    if (arg === "--hack") { overrides.mode = "hack"; continue; }
    if (arg === "-p" || arg === "--print") { prompt = argv[++index] ?? ""; continue; }
    if (arg === "--add" || arg === "-C") { const value = argv[++index]; if (value) folders.push(value); continue; }
    if (arg === "--save") { overrides._save = true; continue; }
    // --set is the escape hatch: any setting the schema knows about, without a
    // dedicated flag for each one. The value goes through the same parser /set uses,
    // so "--set numCtx=32k" and "/set numCtx 32k" mean exactly the same thing.
    if (arg === "--set" || arg.startsWith("--set=")) {
      const pair = arg.startsWith("--set=") ? arg.slice(6) : argv[++index];
      const text = String(pair ?? "");
      const at = text.indexOf("=");
      if (at < 1) return { error: '--set takes key=value, for example --set numCtx=32k. Run "super-nastik --settings" for the list.' };
      const wanted = text.slice(0, at).trim();
      const schema = describeSetting(wanted);
      if (!schema) return { error: `There is no setting called ${wanted}. Run "super-nastik --settings" for the list.` };
      const parsed = coerceSetting(schema.key, text.slice(at + 1).trim());
      if (!parsed.ok) return { error: `--set ${schema.key}: ${parsed.error}` };
      overrides[schema.key] = parsed.value;
      continue;
    }
    if (arg === "--settings") { action = "settings"; continue; }

    const equals = arg.indexOf("=");
    const name = equals > -1 ? arg.slice(0, equals) : arg;
    if (FLAGS[name]) {
      const raw = equals > -1 ? arg.slice(equals + 1) : argv[++index];
      const key = FLAGS[name];
      overrides[key] = NUMERIC.has(key) ? Number(raw) : raw;
      continue;
    }
    if (arg.startsWith("-")) return { error: `Unknown option "${arg}". Run super-nastik --help.` };
    folders.push(arg);
  }

  return { overrides, folders, prompt, action, target };
}

function usage() {
  const lines = [
    "",
    `  ${t.headline(PRODUCT.name)}  ${t.faint(`v${PRODUCT.version}`)}`,
    `  ${t.muted(PRODUCT.tagline)}`,
    "",
    `  ${t.accent2("usage")}`,
    `    super-nastik [folder ...] [options]`,
    `    super-nastik -p "add a health check to server.js"`,
    "",
    `  ${t.accent2("options")}`,
    `    -m, --model <name>       Model to use, for example nastik-pico:base`,
    `    -P, --provider <id>      Provider preset (run --providers for the list)`,
    `        --base-url <url>     Override the provider endpoint`,
    `        --api-key <key>      API key for a hosted provider`,
    `        --mode <name>        Permission mode: ${MODES.join(" | ")}`,
    `        --auto-edit          Apply file edits without asking (commands still prompt)`,
    `        --yolo               Apply edits and run commands without asking`,
    `        --plan               Read-only session: plan the work, change nothing`,
    `        --hack               Security-audit session: scan freely, still ask before writing`,
    `        --demo <iam|soc>     Run autonomous agentic demonstration harness for hackathon`,
    `        --soc [alert-id]     Autonomous SOC triage & incident response (Problem Statement 9)`,
    `        --iam [role-name]    Autonomous Cloud IAM least-privilege mitigator (Problem Statement 10)`,
    `    -p, --print <prompt>     Run one prompt, print the answer, exit`,
    `    -C, --add <folder>       Attach another folder`,
    `        --temperature <n>    Sampling temperature (default 0.25)`,
    `        --num-ctx <n>        Context window for local models (default 16384)`,
    `        --max-rounds <n>     Tool rounds allowed per turn (default 30)`,
    `        --tool-mode <name>   auto | native | text`,
    `        --theme <name>       Colour theme, or light | dark | auto`,
    `        --set key=value      Change any setting; run --settings for the list`,
    `        --thinking           Show the model's reasoning when it exposes it`,
    `        --no-tree            Do not include the folder tree in the prompt`,
    `        --lean               Offer a smaller tool set, to spend fewer tokens`,
    `        --tools-only <list>  Offer only these tool groups, for example files,shell`,
    `        --no-optimize        Send the whole transcript, without trimming it to fit`,
    `        --no-screen          Plain scrolling output, no pinned header or status bar`,
    `        --no-window          Run in this terminal instead of opening a new window`,
    `        --window             Open a new terminal window even when not expected`,
    `        --save               Save the given provider, model and mode as defaults`,
    `        --providers          List the provider presets`,
    `        --settings           List every setting, its default and what it does`,
    `        --tools              List the tools the model can call`,
    `        --doctor             Check the provider connection and exit`,
    `        --about              What Super Nastik is and who made it`,
    `    -v, --version            Print the version`,
    `    -h, --help               Print this help`,
    "",
    `  ${t.accent2("examples")}`,
    `    ${t.faint("# work on the current folder with your local model")}`,
    `    super-nastik`,
    "",
    `    ${t.faint("# attach two folders and skip edit prompts")}`,
    `    super-nastik ./server ./public --auto-edit`,
    "",
    `    ${t.faint("# one-shot question, no interactive session")}`,
    `    super-nastik -p "what does src/router.js do?"`,
    "",
    `    ${t.faint("# audit a folder for security weaknesses")}`,
    `    super-nastik ./server --hack -p "audit this service and rank what you find"`,
    "",
    `  ${t.faint(`Published by ${PRODUCT.publisher}. Developed by ${PRODUCT.developer}.`)}`,
    "",
  ];
  return lines.join("\n");
}

async function readVersion() {
  try {
    const raw = await fs.readFile(path.join(HERE, "..", "package.json"), "utf8");
    return JSON.parse(raw).version || PRODUCT.version;
  } catch { return PRODUCT.version; }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) { ui.error(parsed.error); process.exit(2); }

  const { overrides, folders, prompt, action, target } = parsed;
  PRODUCT.version = await readVersion();

  if (action === "version") { ui.out.line(PRODUCT.version); return 0; }
  if (action === "help") { ui.out.write(usage()); return 0; }
  if (action === "about") { ui.out.blank(); ui.out.line(ui.markdown(ABOUT)); ui.out.blank(); return 0; }

  if (action === "demo") {
    if (target === "soc") {
      await runSocDemo();
    } else {
      await runIamDemo();
    }
    return 0;
  }
  if (action === "soc") {
    const res = await runAutonomousSocInvestigation(target || "ALERT-2026-0841");
    ui.heading("Autonomous SOC Investigation Result");
    ui.out.line(res.report);
    return res.ok ? 0 : 1;
  }
  if (action === "iam") {
    const res = await runAutonomousIamMitigation(target || "PaymentProcessorRole");
    ui.heading("Autonomous Cloud IAM Mitigation Result");
    ui.out.line(res.report);
    return res.ok ? 0 : 1;
  }

  if (action === "providers") {
    ui.heading("provider presets");
    ui.out.line(ui.table(
      providerOptions().map((option) => [option.id, option.label, option.baseUrl, option.keyEnv || t.faint("no key needed")]),
      { head: ["id", "name", "endpoint", "api key from"] },
    ));
    ui.out.blank();
    ui.out.line(`  ${t.muted("super-nastik --provider <id> --model <name>")}`);
    ui.out.blank();
    return 0;
  }

  if (action === "tools") {
    ui.heading(`tools (${tools.length})`);
    const label = { safe: t.ok("safe"), write: t.warn("write"), exec: t.err("exec") };
    ui.out.line(ui.table(
      tools.map((tool) => [tool.name, label[tool.risk] || tool.risk, ui.truncate(tool.description, 70)]),
      { head: ["name", "risk", "what it does"] },
    ));
    ui.out.blank();
    ui.out.line(`  ${t.muted("safe")}  read-only    ${t.muted("write")} asks before changing a file    ${t.muted("exec")}  asks before running a command`);
    ui.out.blank();
    return 0;
  }

  if (action === "settings") {
    ui.heading(`settings (${SETTINGS.length})`);
    for (const group of settingGroups()) {
      ui.out.line(`  ${t.accent2(group)}`);
      ui.out.line(ui.table(
        SETTINGS.filter((item) => item.group === group).map((item) => [
          item.key,
          item.type,
          item.secret ? t.faint("(set it, never printed)") : formatSettingValue(item, item.default),
          item.about,
        ]),
        { head: ["key", "type", "default", "what it does"] },
      ));
      ui.out.blank();
    }
    ui.out.line(`  ${t.muted("super-nastik --set numCtx=32k --set theme=paper")}`);
    ui.out.line(`  ${t.faint("The same keys work as /set inside a session, where they take effect at once.")}`);
    ui.out.blank();
    return 0;
  }

  const cleaned = Object.fromEntries(Object.entries(overrides).filter(([key]) => !key.startsWith("_")));
  if (cleaned.provider && !PRESETS[cleaned.provider]) {
    ui.error(`Unknown provider "${cleaned.provider}". Run super-nastik --providers for the list.`);
    return 2;
  }
  if (cleaned.mode && !MODES.includes(cleaned.mode)) {
    ui.error(`Unknown mode "${cleaned.mode}". Choose one of: ${MODES.join(", ")}`);
    return 2;
  }

  const config = await loadConfig({ cwd: process.cwd(), overrides: cleaned });

  // A session started by hand gets a window of its own; everything that would be
  // wrong to move — a pipe, one-shot prompt, editor panel, CI — stays put. The
  // child is told not to do this again both by an environment marker and by the
  // forwarded --no-window, so a loop of windows is not possible.
  const decision = windowDecision({ config, action, oneShot: prompt });
  if (decision.relaunch) {
    const forwarded = [...process.argv.slice(2), "--no-window"];
    if (!folders.length) forwarded.unshift(process.cwd());
    const opened = await openInNewWindow({ args: [HERE_FILE, ...forwarded] });
    if (opened.ok) {
      ui.success(`${PRODUCT.name} opened in ${opened.via}. Use --no-window to keep it in this terminal.`);
      return 0;
    }
    if (opened.problems?.length) {
      ui.warn(`No new window (${opened.problems.join("; ")}). Carrying on in this terminal.`);
    }
  }

  const workspace = await createWorkspace(folders.length ? folders : [process.cwd()], {
    stateDir: config.paths.projectDir,
  });

  if (overrides._save) {
    const saved = await saveConfig({ provider: config.provider, model: config.model, mode: config.mode });
    ui.success(`Saved defaults to ${ui.shortPath(saved.file)}`);
  }

  if (action === "doctor") return doctor(config, workspace);

  return startRepl({ config, workspace, oneShot: prompt });
}

async function doctor(config, workspace) {
  const { createProvider } = await import("../src/providers.js");
  const provider = createProvider(config);
  ui.heading("diagnostics");
  const health = await provider.health();
  const rows = {
    version: PRODUCT.version,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    provider: `${provider.label}  ${provider.baseUrl}`,
    model: config.model,
    reachable: health.ok ? t.ok("yes") : t.err("no"),
    detail: health.detail,
    mode: config.mode,
    folders: workspace.roots.join(", "),
  };
  ui.out.line(ui.keyValue(rows));

  if (health.ok) {
    try {
      const models = await provider.listModels();
      ui.out.blank();
      ui.out.line(`  ${t.muted(`${models.length} model(s) available`)}`);
      if (!models.includes(config.model) && models.length) {
        ui.warn(`"${config.model}" is not in the list. Available: ${models.slice(0, 8).join(", ")}`);
      }
      const native = await provider.supportsTools(config.model);
      ui.out.line(`  ${t.muted(`tool calling: ${native ? "native" : "text protocol fallback"}`)}`);
    } catch (error) { ui.warn(error.message); }
  }
  ui.out.blank();
  return health.ok ? 0 : 1;
}

process.on("unhandledRejection", (reason) => {
  ui.error(`Unhandled error: ${reason?.message || reason}`);
  process.exit(1);
});

main()
  .then(async (code) => {
    // In a window of our own, do not vanish the moment the session ends.
    await holdWindow();
    process.exit(typeof code === "number" ? code : 0);
  })
  .catch(async (error) => {
    ui.error(error?.message || String(error));
    if (process.env.SUPER_NASTIK_DEBUG) ui.out.line(String(error?.stack || ""));
    await holdWindow();
    process.exit(1);
  });
