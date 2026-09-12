// Public entry point: use Super Nastik as a library instead of a command.
//
//   import { createAgent } from "super-nastik";
//   const agent = await createAgent({ folders: ["./my-project"], model: "nastik-pico:base" });
//   await agent.send("add a health check endpoint");
//
// Published by Nastik AI. Developed by Hardik.
export { Agent, parseTextCalls } from "./agent.js";
export { createProvider } from "./providers.js";
export { Workspace, createWorkspace, expandHome } from "./workspace.js";
export { loadConfig, saveConfig, providerOptions, PRESETS, MODES, DEFAULTS } from "./config.js";
export { tools, getTool, toolNames, toolDefinitions, toolSummaryForPrompt, RISK, DENY_RULES, screenCommand } from "./tools/index.js";
export { buildSystemPrompt, foldSystemIntoUser, PRODUCT, ABOUT } from "./prompt.js";
export { diffLines, diffStats, hunks, unified } from "./diff.js";
export { startRepl } from "./repl.js";
export * as ui from "./ui.js";
export { t as theme, glyph, palette, stripAnsi, width } from "./theme.js";

import { Agent } from "./agent.js";
import { createWorkspace } from "./workspace.js";
import { loadConfig } from "./config.js";

/**
 * Build a ready-to-use agent without the interactive shell.
 * @param {object} options
 * @param {string[]} [options.folders] Folders the agent may read and write. Defaults to the current folder.
 * @param {object} [options.io] Supply `confirm(request)` to answer approval prompts yourself.
 * @param {object} [options.config] Any config override: provider, model, baseUrl, apiKey, mode, temperature, and so on.
 * @returns {Promise<Agent>}
 */
export async function createAgent({ folders = [process.cwd()], io = {}, ...config } = {}) {
  const resolved = await loadConfig({ cwd: folders[0] || process.cwd(), overrides: config });
  const workspace = await createWorkspace(folders, { stateDir: resolved.paths.projectDir });
  const agent = new Agent({ config: resolved, workspace, io });
  await agent.resolveToolMode();
  return agent;
}

export default { createAgent };
