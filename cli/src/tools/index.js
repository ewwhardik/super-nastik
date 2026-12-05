// Tool registry: one place that knows every tool, its risk, and how to describe it to a model.
import fileTools from "./files.js";
import codeTools from "./code.js";
import patchTools from "./patch.js";
import verifyTools, { validateSyntax, afterWriteNote, detectVerifyCommands, resetTestRuns } from "./verify.js";
import gitTools from "./git.js";
import worktreeTools from "./worktree.js";
import webTools from "./web.js";
import researchTools from "./research.js";
import shellTools, { DENY_RULES, screenCommand, executeCommand } from "./shell.js";
import planTools, { createPlan, renderPlan } from "./plan.js";
import agentTools, { SUBAGENT_TYPES, resetBlackboard } from "./task.js";
import knowledgeTools from "./knowledge.js";
import auditTools, { lastAudit, resetAudit } from "./audit.js";

export const RISK = { safe: "safe", write: "write", exec: "exec" };

export const tools = [
  ...fileTools,
  ...codeTools,
  ...patchTools,
  ...verifyTools,
  ...gitTools,
  ...worktreeTools,
  ...webTools,
  ...researchTools,
  ...planTools,
  ...agentTools,
  ...knowledgeTools,
  ...auditTools,
  ...shellTools,
];

// What each group is for, in the order a model should think about them.
export const GROUPS = [
  { name: "files", about: "read, write and search files" },
  { name: "code", about: "find structure, symbols, references and dependencies" },
  { name: "patch", about: "large atomic edits, unified diffs, moves and deletes" },
  { name: "verify", about: "parse-check code and run the project's own checks" },
  { name: "git", about: "read repository state and history" },
  { name: "worktree", about: "give work its own checkout, read what it changed, and merge or discard it" },
  { name: "web", about: "search the web, fetch a page or an API response, and research a question with quoted sources" },
  { name: "plan", about: "keep a visible checklist" },
  { name: "agent", about: "delegate to one sub-agent, or a team of them, and share notes on a board" },
  { name: "knowledge", about: "remember and recall project notes, search past sessions, offer a standing instruction, and run a saved skill" },
  { name: "audit", about: "run a security audit and read, filter and judge its findings" },
  { name: "shell", about: "run commands and report the environment" },
  { name: "mcp", about: "tools from connected MCP servers" },
];

// The smallest set that still lets a model do real work, for models with a tight context window.
export const LEAN_GROUPS = ["files", "code", "patch", "verify", "plan", "shell"];

// What a security pass cannot work without. Hack mode adds these to whatever set the window
// would otherwise allow, because a security posture without the audit tools is only a slogan:
// a small model told to hunt for flaws and then handed no scanner would invent the findings.
export const HACK_GROUPS = ["files", "code", "verify", "audit", "plan", "shell"];

const byName = new Map(tools.map((tool) => [tool.name, tool]));

export function getTool(name) {
  return byName.get(String(name ?? "").trim()) || null;
}

// Tools discovered at runtime — MCP servers — are pushed into the same array the
// static tools live in, so every consumer (getTool, the schema builders, the
// /tools table) sees them without any special-casing. Registration is idempotent:
// re-registering a name replaces the earlier tool rather than duplicating it.
export function registerTool(tool) {
  if (!tool?.name) return false;
  const existing = byName.get(tool.name);
  if (existing) {
    const at = tools.indexOf(existing);
    if (at >= 0) tools.splice(at, 1, tool);
  } else {
    tools.push(tool);
  }
  byName.set(tool.name, tool);
  return true;
}

// Drop tools by group (used to disconnect every tool from an MCP server) or by an
// explicit list of names. Returns how many were removed.
export function unregisterTools({ group = null, names = null } = {}) {
  const wanted = names ? new Set(names) : null;
  let removed = 0;
  for (let index = tools.length - 1; index >= 0; index -= 1) {
    const tool = tools[index];
    if ((group && tool.group === group) || (wanted && wanted.has(tool.name))) {
      tools.splice(index, 1);
      byName.delete(tool.name);
      removed += 1;
    }
  }
  return removed;
}

export function toolNames({ mode = "ask", groups = null } = {}) {
  const wanted = Array.isArray(groups) && groups.length ? new Set(groups) : null;
  return tools
    .filter((tool) => (mode === "plan" ? tool.risk === RISK.safe : true))
    .filter((tool) => !wanted || wanted.has(tool.group))
    .map((tool) => tool.name);
}

// OpenAI/Ollama-shaped function declarations. The Anthropic adapter reshapes these itself.
export function toolDefinitions(names) {
  const wanted = names?.length ? new Set(names) : null;
  return tools
    .filter((tool) => !wanted || wanted.has(tool.name))
    .map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters || { type: "object", properties: {} },
      },
    }));
}

// A compact catalogue for the text-protocol fallback, where the model gets no schema.
export function toolSummaryForPrompt(names) {
  const wanted = names?.length ? new Set(names) : null;
  const groups = new Map();
  for (const tool of tools) {
    if (wanted && !wanted.has(tool.name)) continue;
    if (!groups.has(tool.group)) groups.set(tool.group, []);
    const required = tool.parameters?.required || [];
    const properties = Object.keys(tool.parameters?.properties || {});
    const signature = properties
      .map((key) => (required.includes(key) ? key : `${key}?`))
      .join(", ");
    groups.get(tool.group).push(`- ${tool.name}(${signature}) — ${firstSentence(tool.description)}`);
  }
  const order = new Map(GROUPS.map((group, index) => [group.name, index]));
  return [...groups.entries()]
    .sort((a, b) => (order.get(a[0]) ?? 99) - (order.get(b[0]) ?? 99))
    .map(([group, lines]) => `${group}:\n${lines.join("\n")}`)
    .join("\n\n");
}

function firstSentence(text) {
  const value = String(text ?? "").trim();
  const stop = value.search(/\.\s/);
  return stop > 0 ? value.slice(0, stop + 1) : value;
}

export function toolsByRisk(risk) {
  return tools.filter((tool) => tool.risk === risk);
}

export {
  DENY_RULES,
  screenCommand,
  executeCommand,
  createPlan,
  renderPlan,
  validateSyntax,
  afterWriteNote,
  detectVerifyCommands,
  resetTestRuns,
  SUBAGENT_TYPES,
  resetBlackboard,
  lastAudit,
  resetAudit,
};

export default {
  tools,
  GROUPS,
  LEAN_GROUPS,
  getTool,
  registerTool,
  unregisterTools,
  toolNames,
  toolDefinitions,
  toolSummaryForPrompt,
  RISK,
  DENY_RULES,
  screenCommand,
};
