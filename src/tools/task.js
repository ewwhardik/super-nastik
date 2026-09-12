// The task tool: hand a focused piece of work to a sub-agent.
//
// A sub-agent is a whole second agent with its own context window and its own
// message history, so a long research sp, a wide search or a self-contained edit
// can happen without any of it landing in the main conversation — only the final
// summary comes back. This is how the top-tier CLIs keep a long session lean:
// fan the expensive, verbose work out to a child and keep the parent's window for
// the decisions.
//
// The child is built by the parent through ctx.spawnSubagent, so this file never
// imports the Agent class and there is no import cycle with agent.js. The child
// shares the parent's provider, workspace and approval flow, so permission modes
// and the shell denylist still apply exactly as they do to the parent.
import { ROLE_NAMES, resolveRole, createTeam, createBlackboard, isolationBrief, WORKFLOW_PRESETS, workflowPreset } from "../team.js";
import { createWorktree } from "../worktree.js";
import { createWorkspace } from "../workspace.js";

// The tool sets a sub-agent gets. "general" is everything except the agent group
// itself — a sub-agent cannot spawn its own sub-agents, which both bounds the
// depth and keeps the tool schema it sees smaller. The narrower types match the
// way Claude Code names its own: a read-only explorer, and a focused editor.
export const SUBAGENT_TYPES = {
  general: {
    label: "general-purpose",
    about: "the full tool set: read, search, edit, verify, run",
    groups: ["files", "code", "patch", "verify", "git", "web", "plan", "shell"],
  },
  explore: {
    label: "explore",
    about: "read-only: read, search, symbols, git and the web, but no edits",
    groups: ["files", "code", "git", "web"],
  },
  code: {
    label: "code",
    about: "focused edits with verification, no shell or git",
    groups: ["files", "code", "patch", "verify"],
  },
};

const TYPE_ALIASES = new Map([
  ["general-purpose", "general"], ["default", "general"], ["agent", "general"],
  ["search", "explore"], ["research", "explore"], ["read-only", "explore"], ["readonly", "explore"], ["explorer", "explore"],
  ["edit", "code"], ["coder", "code"], ["implement", "code"],
]);

export function resolveType(name) {
  const key = String(name ?? "").trim().toLowerCase();
  if (!key) return "general";
  if (SUBAGENT_TYPES[key]) return key;
  return TYPE_ALIASES.get(key) || "general";
}

function clip(text, max = 60) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

// ─── isolation ──────────────────────────────────────────────────────────────────

// team.js asks for a checkout by calling a function it was handed; this is the half of that
// arrangement that knows the answer involves git. Keeping the two apart is what lets a team
// run unchanged in a folder that is not a repository — there, this returns a reason and the
// teammate works in the open, which is a better answer than refusing the work.
//
// A child's workspace is the checkout and nothing else. That single root is the whole of the
// isolation: every path a tool resolves is checked against it, so a teammate cannot write into
// the user's tree by asking for `../`, and it gets a code index of its own for free because the
// index is keyed on the workspace object. The state directory is deliberately the parent's —
// pointing it inside the checkout would put backups in the worktree, and worktree_diff marks
// untracked files intent-to-add, so the agent's own scratch files would show up in the diff the
// user is asked to approve.
async function isolateOne({ ctx, label = "", role = "", signal = null }) {
  const made = await createWorktree({
    cwd: ctx.ws.primary,
    label: label || role || "isolated work",
    signal,
  });
  if (!made.ok) return { ok: false, reason: made.reason };
  const wt = made.wt;
  const workspace = await createWorkspace([wt.path], { stateDir: ctx.ws.stateDir });
  return { ok: true, id: wt.id, branch: wt.branch, path: wt.path, base: wt.base, untracked: wt.untracked, workspace };
}

function isolateFor(ctx) {
  return ({ role = "", label = "", signal = null } = {}) => isolateOne({ ctx, role, label, signal });
}

// What to tell the model once work is sitting in a checkout nobody has looked at. It is the
// only reason the id is in the output at all: an isolated change that is never diffed and never
// merged is a change that silently did not happen. Deduplicated by id, because a pipeline shares
// one checkout across every step and would otherwise name it once per teammate.
function isolationNote(where) {
  const seen = new Map();
  for (const entry of where || []) {
    if (entry?.worktree && !seen.has(entry.worktree)) seen.set(entry.worktree, entry.branch || "");
  }
  if (!seen.size) return "";
  const one = seen.size === 1;
  const named = [...seen.entries()].map(([id, branch]) => (branch ? `${id} on ${branch}` : id)).join(", ");
  return [
    `That work is in ${one ? "a separate checkout" : `${seen.size} separate checkouts`}: ${named}.`,
    `None of it is in the user's tree yet. Read ${one ? "it" : "each one"} with worktree_diff, then worktree_merge what is right and worktree_discard what is not.`,
  ].join(" ");
}

const taskTool = {
  name: "task",
  title: "Task",
  group: "agent",
  // Spawning is itself a safe act; the sub-agent's own tools are each approved
  // through the same permission flow, so nothing skips a prompt by going through
  // a child rather than being run directly.
  risk: "safe",
  description:
    "Delegate a focused sub-task to a sub-agent that has its own context window and tool set. " +
    "Use it for multi-step research, a wide search, or a self-contained change, so the verbose work " +
    "stays out of the main conversation and only a summary returns. The sub-agent does not see this " +
    "conversation, so the prompt must be complete on its own. Pick subagent_type: 'explore' for " +
    "read-only investigation, 'code' for a focused edit, or 'general' for the full tool set. " +
    "Set isolate for a change you are not sure of: the sub-agent then works in a separate checkout " +
    "of the repository, so nothing it writes reaches the user's files until you read the diff and merge it.",
  parameters: {
    type: "object",
    properties: {
      description: { type: "string", description: "A short 3-6 word label for the sub-task, shown while it runs." },
      prompt: { type: "string", description: "The full, self-contained instructions for the sub-agent. It cannot see the current conversation." },
      subagent_type: { type: "string", enum: Object.keys(SUBAGENT_TYPES), description: "Which tool set the sub-agent gets: explore (read-only), code (edits), or general (everything)." },
      isolate: { type: "boolean", description: "Give the sub-agent its own checkout of the repository to work in, leaving the user's files untouched until you merge it. Needs a git repository with nothing uncommitted." },
    },
    required: ["prompt"],
  },
  summarize(args) {
    const type = resolveType(args?.subagent_type);
    return `${SUBAGENT_TYPES[type].label}: ${clip(args?.description || args?.prompt)}`;
  },

  async run(args, ctx) {
    const prompt = String(args?.prompt ?? args?.task ?? "").trim();
    if (!prompt) return { ok: false, error: "A task needs a prompt describing what the sub-agent should do." };
    if (typeof ctx.spawnSubagent !== "function") {
      return { ok: false, error: "No sub-agent factory is available in this context." };
    }

    const depth = Number(ctx.config?.subagentDepth) || 0;
    const maxDepth = Number(ctx.config?.maxAgentDepth ?? ctx.config?.maxSubagentDepth ?? 1);
    if (depth >= maxDepth) {
      return { ok: false, error: "A sub-agent cannot spawn another sub-agent. Do this part of the work directly." };
    }

    const typeKey = resolveType(args?.subagent_type);
    const type = SUBAGENT_TYPES[typeKey];
    const label = clip(args?.description || type.label, 48);

    // Isolation is only ever arranged for a type that can edit. An explorer cannot change a file,
    // so a checkout of its own would be a copy of the tree made for nothing, and it is worth
    // saying that plainly rather than spending a `git worktree add` on it.
    let held = null;
    if (args?.isolate === true) {
      if (!type.groups.includes("patch")) {
        ctx.ui?.notice?.(`The ${type.label} sub-agent cannot edit anything, so it is not isolated.`);
      } else {
        const made = await isolateOne({ ctx, label, role: typeKey, signal: ctx.signal });
        if (made.ok) held = made;
        else ctx.ui?.notice?.(`Not isolated: ${made.reason}`);
      }
    }

    ctx.ui?.notice?.(`Sub-agent (${type.label}) started — ${label}${held ? ` in ${held.id} on ${held.branch}` : ""}`);
    ctx.ui?.out?.blank?.();

    const sub = ctx.spawnSubagent({
      toolGroups: type.groups,
      subagentDepth: depth + 1,
      contextTree: false, // the child does not need the whole tree in its system prompt
      ...(held ? { workspace: held.workspace } : {}),
    });

    // A parent Esc should stop the child too, not leave it running behind a turn
    // the user already abandoned.
    const onAbort = () => { try { sub.stop(); } catch { /* already gone */ } };
    if (ctx.signal) {
      if (ctx.signal.aborted) return { ok: false, error: "Cancelled before the sub-agent started." };
      ctx.signal.addEventListener?.("abort", onAbort, { once: true });
    }

    let reply;
    try {
      // The checkout comes before the job, for the same reason it does in a team brief: it
      // changes what every path in the prompt means, and a sub-agent that reads it late has
      // already opened a file in the wrong tree.
      reply = await sub.send(held ? `${isolationBrief(held)}\n\n${prompt}` : prompt);
    } catch (error) {
      return { ok: false, error: `The sub-agent failed: ${error.message}` };
    } finally {
      ctx.signal?.removeEventListener?.("abort", onAbort);
      // The child's tokens are real spend: roll them into the parent so /cost and
      // the context figures account for the whole tree, not just the top level.
      ctx.mergeUsage?.(sub.usage);
    }

    const text = String(reply?.text ?? "").trim();
    const detail = `${type.label} sub-agent · ${sub.usage.turns} turn${sub.usage.turns === 1 ? "" : "s"}, ${sub.usage.toolCalls} tool call${sub.usage.toolCalls === 1 ? "" : "s"}`;
    ctx.ui?.out?.blank?.();
    ctx.ui?.notice?.(`Sub-agent finished — ${label} (${detail}).`);

    // Said on the failure path as well as the success one. A sub-agent that was stopped halfway
    // still left something in the checkout, and leaving the id out of the report is how a branch
    // ends up abandoned with work on it that nobody remembers making.
    const where = held ? [{ worktree: held.id, branch: held.branch }] : [];
    const note = isolationNote(where);

    if (reply?.stopped) {
      return {
        ok: false,
        error: "The sub-agent was stopped before it finished.",
        output: [text, note].filter(Boolean).join("\n\n"),
        data: { usage: sub.usage, type: type.label, ...(held ? { worktree: held.id, branch: held.branch, path: held.path } : {}) },
      };
    }
    return {
      ok: true,
      summary: held ? `${detail} · ${held.id}` : detail,
      output: [text || "(the sub-agent completed but returned no summary text)", note].filter(Boolean).join("\n\n"),
      data: { usage: sub.usage, type: type.label, ...(held ? { worktree: held.id, branch: held.branch, path: held.path } : {}) },
    };
  },
};

// ─── the team ───────────────────────────────────────────────────────────────────

// One sub-agent handles work that is long. A team handles work that is wide: parts
// that do not depend on each other can each have their own context window, and a
// role's brief keeps a reviewer from quietly becoming a second coder.
const teamRun = {
  name: "team_run",
  title: "Team",
  group: "agent",
  risk: "safe",
  description:
    "Run several sub-agents with different roles on one task. Each teammate gets its own context window, " +
    "its own tool set and a brief for its role: explorer (reads and reports, no edits), planner (an ordered plan), " +
    "coder (makes the change and checks it parses), reviewer (reads a change critically, no edits), " +
    "tester (writes and runs tests), security (audits and judges findings) and docs (writes the prose). " +
    "Use mode 'parallel' when the jobs do not depend on each other — they run at once, several at a time — and " +
    "mode 'pipeline' when each teammate needs what the one before it found. Every report is posted to a shared " +
    "board, and each teammate is briefed with the board before it starts, so a coder can act on an explorer's " +
    "findings without either of them holding the other's transcript. Only the reports come back to you. " +
    "Set isolate when more than one teammate will edit: each one that writes gets its own checkout of the " +
    "repository, so two coders at once cannot overwrite each other, and nothing lands in the user's files " +
    "until you read each diff and merge it.",
  parameters: {
    type: "object",
    properties: {
      preset: { type: "string", enum: Object.keys(WORKFLOW_PRESETS), description: "Optional reusable workflow, such as secure-change." },
      goal: { type: "string", description: "One sentence saying what the whole team is working towards. Every teammate sees it." },
      mode: { type: "string", enum: ["parallel", "pipeline"], description: "parallel for independent jobs (default), pipeline when each teammate needs the previous one's report." },
      isolate: { type: "boolean", description: "Give every teammate that edits its own checkout of the repository. In pipeline mode the whole chain shares one, because a reviewer needs to see what the coder before it did. Needs a git repository with nothing uncommitted." },
      members: {
        type: "array",
        description: "The teammates to run, in order. Two members with the same role are fine.",
        items: {
          type: "object",
          required: ["role", "prompt"],
          properties: {
            role: { type: "string", enum: ROLE_NAMES, description: "Which role this teammate takes." },
            prompt: { type: "string", description: "The full, self-contained job for this teammate. It cannot see the conversation." },
            label: { type: "string", description: "A short 3-6 word label shown while it runs." },
          },
        },
      },
    },
  },
  summarize(args) {
    const members = Array.isArray(args?.members) ? args.members : [];
    const roles = members.map((member) => resolveRole(member?.role)).join(", ");
    return `${members.length} teammate${members.length === 1 ? "" : "s"}${roles ? `: ${roles}` : ""}`;
  },
  async preview() { return null; },
  async run(args, ctx) {
    const preset = args?.preset ? workflowPreset(args.preset, args?.goal || "") : null;
    const members = (Array.isArray(args?.members) ? args.members : (preset?.members || [])).filter((member) => member && member.prompt);
    if (!members.length) return { ok: false, error: "A team needs at least one member with a role and a prompt." };
    if (typeof ctx.spawnSubagent !== "function") {
      return { ok: false, error: "No sub-agent factory is available in this context." };
    }
    const depth = Number(ctx.config?.subagentDepth) || 0;
    const maxDepth = Number(ctx.config?.maxAgentDepth ?? ctx.config?.maxSubagentDepth ?? 1);
    if (depth >= maxDepth) {
      return { ok: false, error: "A sub-agent cannot run a team of its own. Do this part of the work directly." };
    }

    const team = createTeam({
      spawn: (options) => ctx.spawnSubagent(options),
      config: ctx.config,
      ui: ctx.ui,
      board: ctx.blackboard || null,
      goal: args?.goal || "",
      // A function, not a flag: team.js takes the presence of one as the request. Passing null
      // when isolation was not asked for is what keeps every existing team running exactly as it
      // did, with no git call made on its behalf.
      isolate: args?.isolate === true ? isolateFor(ctx) : null,
    });
    const pipeline = String(args?.mode || preset?.mode || "parallel").toLowerCase() === "pipeline";
    const jobs = members.map((member) => ({ role: member.role, prompt: member.prompt, label: member.label }));

    const onAbort = () => team.stop();
    if (ctx.signal) {
      if (ctx.signal.aborted) return { ok: false, error: "Cancelled before the team started." };
      ctx.signal.addEventListener?.("abort", onAbort, { once: true });
    }

    let results = [];
    try {
      results = pipeline
        ? await team.pipeline(jobs, { signal: ctx.signal })
        : await team.parallel(jobs, { signal: ctx.signal });
    } finally {
      ctx.signal?.removeEventListener?.("abort", onAbort);
      ctx.mergeUsage?.(team.usage.total);
    }

    const done = results.filter((result) => result?.ok).length;
    const lines = [`${done} of ${results.length} teammate${results.length === 1 ? "" : "s"} finished (${pipeline ? "pipeline" : "parallel"}).`, ""];
    for (const result of results) {
      lines.push(`── ${result.role}${result.label && result.label !== result.role ? ` · ${result.label}` : ""}${result.worktree ? ` · ${result.worktree} on ${result.branch}` : ""} ──`);
      lines.push(result.ok ? (result.text || "(no report returned)") : `failed: ${result.error}`);
      lines.push("");
    }
    lines.push(team.report());
    const note = isolationNote(results.filter((result) => result?.worktree));
    if (note) lines.push("", note);
    if (!done) lines.push("", "Every teammate failed, so nothing was learned. Read the errors before trying again.");
    return {
      ok: done > 0,
      summary: `${done}/${results.length} finished`,
      output: lines.join("\n"),
      error: done ? undefined : "No teammate finished.",
      data: {
        finished: done,
        total: results.length,
        usage: team.usage.total,
        worktrees: [...new Set(results.map((result) => result?.worktree).filter(Boolean))],
      },
    };
  },
};
// The board is per-session state on the agent, and every agent in a tree shares one, so
// ctx.blackboard is what these tools normally use. This fallback exists for a context
// built by hand — a test, or a tool invoked outside a session — where posting a note
// should still work rather than fail on a missing field.
let fallbackBoard = null;
function boardFor(ctx) {
  if (ctx?.blackboard) return ctx.blackboard;
  if (!fallbackBoard) fallbackBoard = createBlackboard();
  return fallbackBoard;
}
export function resetBlackboard() { fallbackBoard = null; }

const blackboardTool = {
  name: "blackboard",
  title: "Board",
  group: "agent",
  risk: "safe",
  description:
    "Read or add to the team's shared board. Every teammate's report is posted here automatically, and each " +
    "teammate is briefed with the board before it starts, so this is how you pass a finding from one sub-agent " +
    "to the next without replaying a transcript. Post a note yourself when you have decided something the next " +
    "teammate needs to know. The board is append-only: a note cannot be edited away once it is written, so the " +
    "user can see afterwards what each teammate was working from.",
  parameters: {
    type: "object",
    properties: {
      note: { type: "string", description: "A note to post. Leave it out to only read the board." },
      tags: { type: "array", items: { type: "string" }, description: "Short tags for the note, so it can be filtered later." },
      role: { type: "string", description: "When reading, only notes posted by this role." },
      tag: { type: "string", description: "When reading, only notes carrying this tag." },
      limit: { type: "integer", description: "How many of the most recent notes to return (default 20)." },
    },
  },
  summarize: (args) => (args?.note ? "post" : "read"),
  async preview() { return null; },
  async run(args, ctx) {
    const board = boardFor(ctx);
    if (args?.note) {
      const entry = board.post({ role: ctx?.role || "lead", note: args.note, tags: args.tags || [] });
      if (!entry) return { ok: false, error: "An empty note cannot be posted." };
      return { ok: true, summary: `note ${entry.seq}`, output: `Posted note ${entry.seq} as ${entry.role}. The board holds ${board.size} note${board.size === 1 ? "" : "s"}.` };
    }
    const text = board.render({ role: args?.role, tag: args?.tag, limit: Number(args?.limit) || 20 });
    if (!text) return { ok: true, summary: "empty", output: "The board is empty. Post a note, or run a team and their reports will land here." };
    return { ok: true, summary: `${board.size} notes`, output: text };
  },
};

export default [taskTool, teamRun, blackboardTool];
