// A team: several sub-agents with different jobs, working on one task at once.
//
// One sub-agent is useful when a piece of work is verbose. A team is useful when a
// piece of work has parts that do not depend on each other: someone can read the
// code while someone else reads the tests, and a third can check the dependency
// tree, all in their own context window. Only their reports come back.
//
// Nothing here imports the Agent class. The caller passes a `spawn` function — the
// same ctx.spawnSubagent the task tool uses — so the team shares the parent's
// provider, workspace and approval flow, and there is no import cycle with agent.js.

// Each role is a tool set plus a brief. The brief matters as much as the tools: a
// reviewer with edit tools starts editing, and a coder without a brief starts
// explaining. Keeping the two together is what makes a role a role.
export const ROLES = {
  explorer: {
    label: "explorer",
    about: "reads the codebase and reports what is there. No edits.",
    groups: ["files", "code", "git", "web"],
    brief:
      "You are the explorer on a team. Investigate and report; do not change any file. " +
      "Name the exact files, symbols and line numbers you found, and say plainly what you could not find.",
  },
  planner: {
    label: "planner",
    about: "turns a goal into an ordered plan with the files each step touches.",
    groups: ["files", "code", "plan"],
    brief:
      "You are the architect on a team. Map requirements to existing abstractions, use the code " +
      "index and symbol/import references when available, identify dataflow and compatibility risks, " +
      "then produce an ordered plan with files, symbols and executable checks. Do not implement.",
  },
  coder: {
    label: "coder",
    about: "makes the change and checks that it still parses.",
    groups: ["files", "code", "patch", "verify"],
    brief:
      "You are the coder on a team. Implement the smallest production-ready change, preserve public " +
      "contracts, handle error paths and resource cleanup, use targeted references, and verify what " +
      "you wrote parses before reporting.",
  },
  reviewer: {
    label: "reviewer",
    about: "reads a change critically and reports what is wrong with it.",
    groups: ["files", "code", "git", "verify"],
    brief:
      "You are the security and code reviewer on a team. Read the diff critically and do not edit it. " +
      "Check correctness, performance bottlenecks, resource leaks, injection, authorization, unsafe " +
      "assumptions and missing tests. Report concrete findings with file and line, or say it is sound.",
  },
  tester: {
    label: "tester",
    about: "writes and runs tests, and reports what failed.",
    groups: ["files", "code", "patch", "verify", "shell"],
    brief:
      "You are the QA engineer on a team. Establish a failing reproduction or focused baseline when " +
      "possible, add regression coverage, run the narrow check and relevant suite, and report exact " +
      "commands, exit codes and failures. A test passing for the wrong reason is worse than no test.",
  },
  security: {
    label: "security",
    about: "audits the code and judges the findings.",
    groups: ["files", "code", "git", "audit"],
    brief:
      "You are the security reviewer on a team. Run the audit, read the code behind each finding, " +
      "and record a verdict for the ones you can settle. Report confirmed problems with a fix, " +
      "and say which findings you rejected and why.",
  },
  docs: {
    label: "docs",
    about: "writes the prose: README, comments, release notes.",
    groups: ["files", "code", "patch"],
    brief:
      "You are the writer on a team. Describe what the code actually does, in plain English, " +
      "in the voice of the surrounding documentation. Do not change behaviour, and do not " +
      "promise anything the code does not do.",
  },
  "threat-modeler": {
    label: "threat-modeler",
    about: "analyzes architecture, maps trust boundaries and builds STRIDE threat models. No edits.",
    groups: ["files", "code", "audit"],
    brief:
      "You are the threat modeler on a team. Analyze system architecture, map trust boundaries " +
      "(ingress, egress, storage, subprocesses), and uncover STRIDE threats (Spoofing, Tampering, " +
      "Repudiation, Information Disclosure, Denial of Service, Elevation of Privilege). " +
      "Name assets at risk and mitigation requirements. Do not edit files.",
  },
  "exploit-analyst": {
    label: "exploit-analyst",
    about: "analyzes reachability and synthesizes non-destructive verification PoCs. No edits.",
    groups: ["files", "code", "audit"],
    brief:
      "You are the exploit & reachability analyst on a team. Trace untrusted sources to sensitive sinks, " +
      "verify whether vulnerabilities are truly exploitable, synthesize safe non-destructive Proof-of-Concept " +
      "harnesses, and eliminate false positives. Do not write malicious weapons or edit files.",
  },
  "blue-team": {
    label: "blue-team",
    about: "hardens architecture with defense-in-depth security controls. No edits.",
    groups: ["files", "code", "audit", "verify"],
    brief:
      "You are the defensive security engineer on a team. Advise on defense-in-depth architectural hardening: " +
      "HTTP security headers, secure cookie flags, strict CORS policies, rate limiting, and robust input " +
      "schema validation. Preserve functionality while eliminating systemic weaknesses. Do not edit files.",
  },
};

const ROLE_ALIASES = new Map([
  ["explore", "explorer"], ["search", "explorer"], ["research", "explorer"], ["scout", "explorer"],
  ["plan", "planner"], ["architect", "planner"], ["design", "planner"],
  ["code", "coder"], ["implement", "coder"], ["dev", "coder"], ["developer", "coder"], ["engineer", "coder"],
  ["review", "reviewer"], ["critic", "reviewer"], ["audit-code", "reviewer"],
  ["test", "tester"], ["tests", "tester"], ["qa", "tester"],
  ["audit", "security"], ["sec", "security"], ["appsec", "security"],
  ["threat", "threat-modeler"], ["stride", "threat-modeler"], ["modeler", "threat-modeler"],
  ["poc", "exploit-analyst"], ["exploit", "exploit-analyst"], ["verify-vuln", "exploit-analyst"],
  ["harden", "blue-team"], ["defender", "blue-team"], ["defense", "blue-team"],
  ["doc", "docs"], ["writer", "docs"], ["documentation", "docs"], ["readme", "docs"],
]);

export const ROLE_NAMES = Object.keys(ROLES);

export const WORKFLOW_PRESETS = {
  "secure-change": {
    mode: "pipeline",
    roles: ["planner", "coder", "tester", "reviewer", "security"],
    prompts: [
      "Map the request onto the existing architecture and write the implementation plan with symbols, dependencies and checks.",
      "Implement the approved plan with minimal compatible edits and run a focused parse or check.",
      "Create or extend regression coverage, reproduce the original behavior when possible, and run the focused test plus the relevant suite.",
      "Review the resulting diff for correctness, performance, resource safety and missing validation. Do not edit.",
      "Run the authorized security audit and inspect findings, dataflow evidence and remediation risk. Do not edit.",
    ],
  },
  "appsec-squad": {
    mode: "pipeline",
    roles: ["threat-modeler", "security", "exploit-analyst", "blue-team"],
    prompts: [
      "Map repository architecture, identify trust boundaries and build a comprehensive STRIDE threat model.",
      "Execute the security audit, inspect scanner leads, and trace suspect dataflow paths.",
      "Analyze reachability of flagged findings, synthesize safe non-destructive verification PoCs, and filter out false positives.",
      "Propose and apply defense-in-depth architectural hardening and verify all tests still pass.",
    ],
  },
};

export function workflowPreset(name, goal = "") {
  const preset = WORKFLOW_PRESETS[String(name ?? "").trim().toLowerCase()];
  if (!preset) return null;
  return {
    mode: preset.mode,
    goal: String(goal || "").trim(),
    members: preset.roles.map((role, index) => ({ role, prompt: preset.prompts[index] })),
  };
}

// The roles that edit. Only these are worth a checkout of their own: two of them at once in one
// tree overwrite each other, and whichever finishes last decides what the diff says. A reader
// isolated from nothing is a copy of the tree made for no reason.
export const WRITING_ROLES = ROLE_NAMES.filter((name) => ROLES[name].groups.includes("patch"));

// An unknown role becomes an explorer rather than an error: reading and reporting is
// the one job that is never destructive, so a typo costs a little time and nothing else.
export function resolveRole(name) {
  const key = String(name ?? "").trim().toLowerCase();
  if (!key) return "explorer";
  if (ROLES[key]) return key;
  return ROLE_ALIASES.get(key) || "explorer";
}

// The same lookup, but honest about a name it does not know: "" instead of a quiet fall
// back to explorer. A person typing a command wants to be told they misspelled a role;
// a model mid-turn is better served by getting the harmless one and carrying on.
export function knownRole(name) {
  const key = String(name ?? "").trim().toLowerCase();
  if (!key) return "";
  if (ROLES[key]) return key;
  return ROLE_ALIASES.get(key) || "";
}

export function describeRoles() {
  return ROLE_NAMES.map((name) => {
    const role = ROLES[name];
    return `${name} — ${role.about} Tools: ${role.groups.join(", ")}.`;
  });
}
// ─── the blackboard ─────────────────────────────────────────────────────────────

// Sub-agents cannot talk to each other, and that is deliberate: a shared context
// window is exactly the cost a team is meant to avoid. What they share instead is a
// small append-only board. A later teammate is handed the board as a briefing, so
// the coder can act on what the explorer found without either of them holding the
// other's transcript. Append-only because a note that can be edited away is a note
// the user cannot audit afterwards.
const BOARD_NOTE_LIMIT = 4000;

export function createBlackboard({ limit = 200 } = {}) {
  const entries = [];
  let seq = 0;

  // Every reader gets its own object, not the stored one. A shallow array copy would
  // still hand out the same entries, and an entry that can be edited in place is an
  // entry the user cannot audit afterwards — which is the whole point of the board.
  const copy = (entry) => ({ ...entry, tags: [...entry.tags] });

  function post({ role = "team", label = "", note = "", tags = [] } = {}) {
    const body = String(note ?? "").trim();
    if (!body) return null;
    seq += 1;
    const entry = {
      seq,
      at: Date.now(),
      role: String(role || "team"),
      label: String(label || "").trim(),
      note: body.length > BOARD_NOTE_LIMIT ? `${body.slice(0, BOARD_NOTE_LIMIT)}…` : body,
      tags: (Array.isArray(tags) ? tags : [tags]).map((tag) => String(tag).trim().toLowerCase()).filter(Boolean),
    };
    entries.push(entry);
    if (entries.length > limit) entries.splice(0, entries.length - limit);
    return copy(entry);
  }

  function read({ role = null, tag = null, limit: want = 40 } = {}) {
    const wantedRole = role ? String(role).trim().toLowerCase() : null;
    const wantedTag = tag ? String(tag).trim().toLowerCase() : null;
    const found = entries.filter((entry) => {
      if (wantedRole && entry.role.toLowerCase() !== wantedRole) return false;
      if (wantedTag && !entry.tags.includes(wantedTag)) return false;
      return true;
    });
    const count = Math.max(1, Math.min(Number(want) || 40, 200));
    return found.slice(-count).map(copy);
  }

  function render(options = {}) {
    const found = read(options);
    if (!found.length) return "";
    return found
      .map((entry) => `[${entry.seq}] ${entry.role}${entry.label ? ` · ${entry.label}` : ""}\n${entry.note}`)
      .join("\n\n");
  }

  return { post, read, render, entries: () => entries.map(copy), get size() { return entries.length; } };
}
// ─── the team ───────────────────────────────────────────────────────────────────

export const DEFAULT_CONCURRENCY = 3;
export const MAX_CONCURRENCY = 8;

export function concurrencyOf(config = {}) {
  const raw = Number(config.teamConcurrency ?? DEFAULT_CONCURRENCY);
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.min(Math.floor(raw), MAX_CONCURRENCY);
}

function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, turns: 0, toolCalls: 0, cost: 0 };
}

function addUsage(into, from) {
  if (!from) return into;
  for (const key of Object.keys(emptyUsage())) into[key] += Number(from[key]) || 0;
  return into;
}

function clip(text, max = 60) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

// What a teammate is told about the checkout it is working in. Exported because the plain task
// tool isolates work too, and one paragraph of wording in two files is one place for the two to
// drift apart until a sub-agent is told a slightly different rule from its teammates.
export function isolationBrief(isolated) {
  if (!isolated?.path) return "";
  return [
    `You are working in a separate checkout of this repository at ${isolated.path}, on the branch ${isolated.branch}.`,
    "Every file you read or write must be under that path. Nothing you do there touches the tree anyone else is working in,",
    "and nothing of yours is visible until it is merged, which is not your decision to make. Report what you changed and where.",
  ].join(" ");
}

// The prompt a teammate actually receives: its brief, the board as a briefing, then
// the job. The order matters — the role first so the model knows who it is, the
// shared notes next so it knows what is already known, the job last so that is what
// stays nearest the reply.
export function briefFor({ role, prompt, board = "", goal = "", isolated = null } = {}) {
  const spec = ROLES[resolveRole(role)];
  const parts = [spec.brief];
  if (goal) parts.push(`The team is working towards: ${String(goal).trim()}`);
  // Told before the notes and the job, because it changes what every path in both means. A
  // teammate that misses this reads the file it was asked about in the wrong tree and reports
  // confidently on code nobody asked it to look at.
  const isolation = isolationBrief(isolated);
  if (isolation) parts.push(isolation);
  if (board) parts.push(`Notes your teammates have already posted:\n\n${board}`);
  parts.push(`Your job:\n\n${String(prompt ?? "").trim()}`);
  parts.push("Finish with a short report. Only your final message comes back to the team, so put everything that matters in it.");
  return parts.join("\n\n");
}
// createTeam wraps a spawn function into something that can run one teammate or a
// whole row of them. `spawn(options)` must return an agent with send(), stop() and
// usage — that is the contract ctx.spawnSubagent already satisfies.
//
// `isolate` is the same shape of seam: a function, supplied by the caller, that hands back a
// workspace for a teammate to work in and a way to close it again. Nothing in this file knows
// that the answer involves git, and nothing in it needs to — which is what keeps a team that is
// not in a repository working exactly as it did before.
export function createTeam({ spawn, config = {}, ui = null, board = null, goal = "", isolate = null } = {}) {
  if (typeof spawn !== "function") throw new TypeError("createTeam needs a spawn function.");

  const blackboard = board || createBlackboard();
  const usage = { total: emptyUsage(), byRole: {} };
  const trace = [];
  const live = new Set();
  let stopped = false;
  const depth = Number(config.subagentDepth) || 0;
  const maxDepth = Number(config.maxAgentDepth ?? config.maxSubagentDepth ?? 1);

  function record(role, from) {
    addUsage(usage.total, from);
    usage.byRole[role] = addUsage(usage.byRole[role] || emptyUsage(), from);
  }

  // One teammate. Returns rather than throws: a team where one member fails should
  // report that member's failure and keep the others' work, not lose the lot.
  async function run({ role: wanted = "explorer", prompt = "", label = "", share = true, notes = true, signal = null, isolation = null } = {}) {
    const role = resolveRole(wanted);
    const spec = ROLES[role];
    const body = String(prompt ?? "").trim();
    const title = clip(label || spec.label, 48);
    const started = Date.now();

    if (!body) {
      const error = `The ${role} needs a prompt saying what to do.`;
      trace.push({ role, label: title, ok: false, error, ms: 0 });
      return { ok: false, role, label: title, error };
    }
    if (depth >= maxDepth) {
      const error = "A sub-agent cannot run a team of its own. Do this part of the work directly.";
      trace.push({ role, label: title, ok: false, error, ms: 0 });
      return { ok: false, role, label: title, error };
    }
    if (stopped || signal?.aborted) {
      const error = "Cancelled before this teammate started.";
      trace.push({ role, label: title, ok: false, error, ms: 0 });
      return { ok: false, role, label: title, error };
    }
    ui?.notice?.(`${role} started — ${title}`);

    // A checkout of its own, if one was asked for and this role is one that edits. A pipeline
    // passes its shared one in; a parallel row lets each writing member make its own, which is
    // the case the whole feature exists for. Isolation that cannot be arranged — a folder that
    // is not a repository, a tree with uncommitted work in it — is said out loud and then the
    // teammate runs in the ordinary workspace, because refusing the work outright would be a
    // worse answer to "there is nowhere to put a branch" than doing it in the open.
    let held = isolation;
    if (!held && typeof isolate === "function" && WRITING_ROLES.includes(role)) {
      const made = await isolate({ role, label: title, signal });
      if (made?.ok) held = made;
      else if (made?.reason) ui?.notice?.(`${role} is not isolated: ${made.reason}`);
    }

    const agent = spawn({
      toolGroups: spec.groups,
      subagentDepth: depth + 1,
      contextTree: false,
      role,
      ...(held?.workspace ? { workspace: held.workspace } : {}),
    });
    live.add(agent);

    const onAbort = () => { try { agent.stop(); } catch { /* already gone */ } };
    signal?.addEventListener?.("abort", onAbort, { once: true });

    let reply = null;
    let failure = "";
    try {
      reply = await agent.send(briefFor({
        role,
        prompt: body,
        goal,
        board: notes ? blackboard.render({ limit: 12 }) : "",
        isolated: held || null,
      }));
    } catch (error) {
      failure = `The ${role} failed: ${error.message}`;
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
      live.delete(agent);
      record(role, agent.usage);
    }

    const ms = Date.now() - started;
    const text = String(reply?.text ?? "").trim();
    // The checkout is left open either way. A teammate that failed halfway has work in it worth
    // reading, and a teammate that succeeded has work nobody has approved yet: both are the
    // user's to keep or throw away, and neither is this function's to tidy up.
    const where = held ? { worktree: held.id, branch: held.branch, path: held.path } : {};
    if (failure || reply?.stopped) {
      const error = failure || "This teammate was stopped before it finished.";
      trace.push({ role, label: title, ok: false, error, ms, usage: agent.usage, ...where });
      ui?.notice?.(`${role} stopped — ${title}`);
      return { ok: false, role, label: title, error, text, usage: agent.usage, ms, ...where };
    }

    // Posting the report to the board is what turns a set of sub-agents into a team:
    // the next teammate is briefed with it without anyone passing anything by hand.
    if (share && text) blackboard.post({ role, label: title, note: text, tags: [role] });
    trace.push({ role, label: title, ok: true, ms, usage: agent.usage, ...where });
    ui?.notice?.(`${role} finished — ${title} (${agent.usage.turns} turn${agent.usage.turns === 1 ? "" : "s"}, ${agent.usage.toolCalls} tool call${agent.usage.toolCalls === 1 ? "" : "s"})`);
    return { ok: true, role, label: title, text, usage: agent.usage, ms, ...where };
  }
  // A row of teammates at once, through a worker pool rather than Promise.all, so a
  // team of eight against a rate-limited provider does not turn into eight 429s.
  // Results come back in the order the jobs were given, whatever order they finished in.
  async function parallel(jobs, { concurrency = concurrencyOf(config), signal = null } = {}) {
    const list = (Array.isArray(jobs) ? jobs : [jobs]).filter(Boolean);
    if (!list.length) return [];
    const width = Math.max(1, Math.min(Number(concurrency) || 1, MAX_CONCURRENCY, list.length));
    const results = new Array(list.length);
    let next = 0;

    async function worker() {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= list.length) return;
        results[index] = await run({ ...list[index], signal });
      }
    }

    await Promise.all(Array.from({ length: width }, worker));
    return results;
  }

  // Roles in sequence, each briefed with what the ones before it posted. A failing
  // step stops the chain, because the next teammate would only be working from a
  // briefing that is missing the part that failed.
  //
  // A pipeline that is isolated gets one checkout for the whole chain, readers included. A
  // pipeline hands work along: a reviewer given a tree of its own would review the code as it
  // was before the coder touched it and report, quite correctly, that nothing had been done.
  async function pipeline(steps, { signal = null, stopOnFailure = true } = {}) {
    const list = (Array.isArray(steps) ? steps : [steps]).filter(Boolean);
    let shared = null;
    if (typeof isolate === "function" && list.some((step) => WRITING_ROLES.includes(resolveRole(step?.role)))) {
      const made = await isolate({ role: "pipeline", label: goal || list[0]?.label || "pipeline", signal });
      if (made?.ok) shared = made;
      else if (made?.reason) ui?.notice?.(`the pipeline is not isolated: ${made.reason}`);
    }
    const results = [];
    for (const step of list) {
      const result = await run({ ...step, isolation: shared, signal });
      results.push(result);
      if (!result.ok && stopOnFailure) break;
    }
    return results;
  }

  function stop() {
    stopped = true;
    for (const agent of live) { try { agent.stop(); } catch { /* already gone */ } }
    live.clear();
  }

  function report() {
    const lines = [];
    for (const step of trace) {
      const seconds = (step.ms / 1000).toFixed(1);
      const where = step.worktree ? ` · ${step.worktree} on ${step.branch}` : "";
      lines.push(`${step.ok ? "done" : "failed"} · ${step.role} · ${step.label} · ${seconds}s${where}${step.ok ? "" : ` · ${step.error}`}`);
    }
    const roles = Object.entries(usage.byRole)
      .map(([role, spent]) => `${role} ${spent.totalTokens} tokens`)
      .join(", ");
    if (roles) lines.push(`Spent: ${roles}.`);
    return lines.join("\n");
  }

  return {
    roles: ROLES,
    blackboard,
    usage,
    trace,
    run,
    parallel,
    pipeline,
    stop,
    report,
    get depth() { return depth; },
    get concurrency() { return concurrencyOf(config); },
  };
}

export default {
  ROLES, ROLE_NAMES, WRITING_ROLES, resolveRole, knownRole, describeRoles, createBlackboard, createTeam,
  briefFor, isolationBrief, concurrencyOf, DEFAULT_CONCURRENCY, MAX_CONCURRENCY,
};
