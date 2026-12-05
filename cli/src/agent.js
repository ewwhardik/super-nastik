// Agent loop: stream a turn, execute the tools it asks for, repeat until it stops asking.
import { createProvider } from "./providers.js";
import { getTool, toolDefinitions, toolNames, RISK, createPlan, LEAN_GROUPS, HACK_GROUPS, resetTestRuns } from "./tools/index.js";
import { buildSystemPrompt, foldSystemIntoUser } from "./prompt.js";
import { normalizeArgs, detectTruncation, withRetry } from "./repair.js";
import { optimizeContext, contextReport, compactionPlan, compactAtOf, transcriptFor, COMPACT_KEEP_RECENT } from "./context.js";
import { costOf } from "./pricing.js";
import { isUnlimited, settingNumber } from "./config.js";
import { resolveWindow, modelProfile } from "./tune.js";
import { loadHooks, runHooks, hooksFor } from "./hooks.js";
import { createCheckpointStore } from "./checkpoints.js";
import { changesSince, reviewTurn, formatReview, reviewSummary } from "./selfreview.js";
import { latestRun } from "./testrun.js";
import { loadMemory } from "./memory.js";
import { loadSkills, skillsSummaryForPrompt } from "./skills.js";
import { createBlackboard } from "./team.js";
import { matchScars } from "./learn.js";
import { readingsFrom } from "./soma.js";
import * as ui from "./ui.js";
import { t, glyph } from "./theme.js";
import { languageFromPath } from "./highlight.js";

const TOOL_FENCE = /```nastik-tool\s*([\s\S]*?)```/g;

// Tools that look read-only but are not safe to run in parallel: update_plan mutates
// the shared plan and task spawns a whole sub-agent (its own screen output and usage).
const PARALLEL_EXCLUDE = new Set(["update_plan", "task"]);

// Groups whose output is text from somewhere else: a web page, an API, a search result,
// a tool on a server the user connected. What comes back is data and never instruction,
// which is what the ward wraps it to say.
const EXTERNAL_GROUPS = new Set(["web", "mcp"]);

// Which files a call is about. Every write tool in the product names its target
// `path`, and move_file names both ends, so the argument names are read directly
// rather than kept in a table that a new tool could be added without updating.
export function touchedFiles(args) {
  const found = [];
  const add = (value) => {
    const text = String(value ?? "").trim();
    if (text && !found.includes(text)) found.push(text);
  };
  if (!args || typeof args !== "object") return found;
  for (const key of ["path", "file", "from", "to"]) if (typeof args[key] === "string") add(args[key]);
  for (const key of ["paths", "files"]) {
    if (!Array.isArray(args[key])) continue;
    for (const item of args[key]) if (typeof item === "string") add(item);
  }
  return found;
}

// What to say to a model that stopped mid-answer, so it resumes instead of starting again.
const CONTINUE_PROMPT = [
  "Your previous message was cut off before it finished.",
  "Carry on from exactly where you stopped. Do not repeat anything you already wrote, do not apologise,",
  "and do not start over. If you were part-way through a file, finish it — and if the file is long,",
  "write it with apply_patch or multi_edit instead so it cannot be cut off again.",
].join(" ");

// What a compaction asks for. It is deliberately specific: a summary that keeps only
// the narrative is useless to a coding agent, which needs the file names, the decisions
// and the unfinished work far more than it needs the prose.
const COMPACT_PROMPT = [
  "Summarise this coding session so another engineer could pick it up cold.",
  "Keep the goal, the decisions taken and why, the exact files and symbols touched,",
  "the commands that were run and what they said, and anything still outstanding.",
  "Drop the pleasantries, the retries and anything already superseded.",
  "Write plain prose under 400 words. Do not invent anything that is not below.",
].join(" ");

export class Agent {
  constructor({ config, workspace, io }) {
    this.config = config;
    this.ws = workspace;
    this.io = io;
    this.provider = createProvider(config);
    this.messages = [];
    this.plan = createPlan();
    this.usage = { promptTokens: 0, completionTokens: 0, turns: 0, toolCalls: 0 };
    this.nativeTools = config.toolMode === "native";
    this.toolModeResolved = config.toolMode !== "auto";
    this.systemPrompt = "";
    this.projectContext = "";
    this.abort = null;
    this.contextStats = null;
    // Hooks and checkpoints are session-wide and loaded once, by prepareLifecycle.
    // An agent that never runs a tool never pays for either.
    this.hooks = [];
    this.hookProblems = [];
    this.checkpoints = null;
    this.lastCheckpoint = "";
    this.lifecycleReady = false;
    // What this turn has done, cleared at the start of every one. The self-review needs all
    // three: the checkpoints to rebuild the turn's own diff, the file list to notice a write
    // no checkpoint covered, and the tool names to tell a claim that the tests pass from a
    // run that happened. `reviewed` keeps the pass to one round, so a model that answers a
    // review with a reply the review dislikes cannot be sent round again for ever.
    this.turnCheckpoints = [];
    this.turnEdits = new Set();
    this.turnTools = new Set();
    this.reviewed = false;
    // What the project remembers, and the playbooks it offers, both folded into the
    // system prompt by buildSystem. Kept on the agent so /memory and /skills can
    // report exactly what the model was told.
    this.memory = null;
    this.skills = [];
    // The shared board a team posts to. It lives on the agent, not inside the task
    // tool, so /team can report what this session's teammates found and a sub-agent
    // can be handed the same board rather than a private one.
    this.blackboard = createBlackboard();
    // How many times this session's history has been summarised, for /status.
    this.compactions = 0;
    // The four stores a session hands over with attach(), and the episode being recorded
    // right now. Every use of them is optional: an agent built for a one-shot question is
    // a working agent with none of them, which is also what keeps them out of the tests
    // that do not care about them.
    this.learning = null;
    this.soul = null;
    this.recall = null;
    this.soma = null;
    this.episode = null;
    // A child spawned for a sub-task. It shares the session's body and the episode being
    // recorded, so it never starts one of its own.
    this.subagent = false;
    // The briefing in two halves. systemBase is everything that does not depend on what
    // was just asked — the tree, the notes, the standing instructions — and systemFor is
    // the request systemPrompt was assembled for. Clearing systemPrompt still means
    // "build it again from nothing", which is what the rest of the program relies on.
    this.systemBase = "";
    this.systemFor = null;
    // The last thing the body said about asking anyway, so the reason is given once a
    // run rather than before every write.
    this.gateSaid = "";
  }

  get mode() { return this.config.mode; }
  set mode(next) { this.config.mode = next; this.systemPrompt = ""; }

  get model() { return this.config.model; }
  set model(next) { this.config.model = next; this.toolModeResolved = this.config.toolMode !== "auto"; this.systemPrompt = ""; }

  reset() {
    this.messages = [];
    this.plan = createPlan();
    this.usage = { promptTokens: 0, completionTokens: 0, turns: 0, toolCalls: 0 };
    this.blackboard = createBlackboard();
    this.compactions = 0;
    this.episode = null;
    // A cleared conversation is a new repair loop. Left in place, the run history would tell
    // the next attempt it was the fourth and had stalled, about work nobody remembers doing.
    if (this.ws) resetTestRuns(this.ws);
    this.turnCheckpoints = [];
    this.turnEdits = new Set();
    this.turnTools = new Set();
    this.reviewed = false;
    this.onPlanChange?.(this.plan);
  }

  async resolveToolMode() {
    if (this.toolModeResolved) return;
    this.toolModeResolved = true;
    try {
      this.nativeTools = await this.provider.supportsTools(this.config.model);
    } catch { this.nativeTools = false; }
    this.systemPrompt = "";
  }

  // Which tools this session offers. A small context window gets the lean set, because
  // 25 schemas can cost more of the window than the conversation does. Hack mode is the one
  // posture that widens a narrowed set instead of accepting it: a security pass with the audit
  // tools withheld does not find less, it invents more, so the audit group is always present.
  activeToolNames() {
    const configured = Array.isArray(this.config.toolGroups) && this.config.toolGroups.length ? this.config.toolGroups : null;
    const window = settingNumber(this.config.numCtx, 0);
    let groups = configured || (window > 0 && window <= 8192 ? LEAN_GROUPS : null);
    if (this.mode === "hack" && groups) groups = [...new Set([...groups, ...HACK_GROUPS])];
    return toolNames({ mode: this.mode, groups });
  }

  // The window to put on the wire, worked out once a session.
  //
  // A numeric numCtx needs nothing doing to it. `max` is a different kind of request:
  // it says "as much as this machine can back", and answering it means knowing what the
  // model weighs and what shape its cache is, which only the provider can say. So the
  // metadata is fetched once, the fit is measured against this machine, and the result
  // is cached against the model and the setting that produced it — change either and it
  // is worked out again. The substitution is announced once, because a window silently
  // smaller than the one asked for is the kind of thing that gets blamed on the model.
  async wireWindow({ ui: out = null } = {}) {
    const key = `${this.config.model}|${this.config.numCtx}|${this.config.contextGuard === false ? "open" : "guarded"}`;
    if (this.windowPlan?.key === key) return this.windowPlan.tokens;
    let profile = null;
    try {
      const described = await this.provider.describeModel?.(this.config.model);
      if (described) {
        profile = modelProfile({
          id: described.id || this.config.model,
          config: this.config,
          show: described.show || null,
          ps: described.ps || null,
          listing: described.listing || null,
          trainedContext: described.trainedContext || 0,
          capabilities: described.capabilities || null,
        });
      }
    } catch { /* a window still has to be chosen when the probe fails; memory alone decides */ }
    const plan = resolveWindow({ config: this.config, profile });
    this.windowPlan = { key, ...plan };
    if (plan.note && (plan.unlimited || plan.by === "model" || plan.by === "memory")) {
      if (this.announcedWindowKey !== key) {
        this.announcedWindowKey = key;
        (out || ui).notice(`Context: ${plan.note}.`);
      }
    }
    return plan.tokens;
  }

  // What the window is being spent on right now.
  report() {
    const window = this.windowPlan?.tokens;
    return contextReport(this.messages, {
      system: this.systemPrompt,
      config: window ? { ...this.config, window } : this.config,
      schemas: this.nativeTools ? toolDefinitions(this.activeToolNames()) : null,
    });
  }

  // The running dollar estimate for this session. Free for a local model, so the
  // caller checks `known` before showing anything rather than printing "$0.00".
  cost() {
    return costOf(this.usage, {
      model: this.config.model,
      provider: this.config.provider,
      pricing: this.config.pricing,
    });
  }

  // Rewrite the history: the older part becomes one paragraph of prose, the recent
  // turns stay exactly as they are. This is what lets a session outlive its window —
  // trimming the wire copy forgets things silently, a summary does not. Both /compact
  // and the automatic pass come through here, so compaction means one thing.
  async compact({ keepRecent = COMPACT_KEEP_RECENT, signal = null, reason = "manual" } = {}) {
    const plan = compactionPlan(this.messages, { keepRecent });
    if (plan.older.length < 2) {
      return { ok: false, error: "There is not enough history to compact yet.", summarised: 0, kept: this.messages.length };
    }
    const before = this.report();
    let reply;
    try {
      reply = await this.provider.chat({
        model: this.config.model,
        numCtx: await this.wireWindow(),
        messages: [{ role: "user", content: `${COMPACT_PROMPT}\n\n${transcriptFor(plan.older)}` }],
        signal,
      });
    } catch (error) {
      if (signal?.aborted) return { ok: false, error: "The summary was interrupted, so the conversation was left as it was.", summarised: 0, kept: this.messages.length };
      return { ok: false, error: `The conversation could not be summarised: ${error.message}`, summarised: 0, kept: this.messages.length };
    }
    const summary = String(reply?.text ?? "").trim();
    if (!summary) {
      return { ok: false, error: "The model returned an empty summary, so the conversation was left untouched.", summarised: 0, kept: this.messages.length };
    }
    // Summarising is a real request against a real model: its tokens belong in the
    // session total, or /cost quietly under-reports every long session.
    this.usage.promptTokens += reply.usage?.promptTokens || 0;
    this.usage.completionTokens += reply.usage?.completionTokens || 0;
    this.messages = [
      { role: "user", content: `Summary of the earlier part of this session:\n\n${summary}` },
      ...plan.kept,
    ];
    this.contextStats = null;
    this.compactions += 1;
    const after = this.report();
    return {
      ok: true,
      error: "",
      reason,
      summary,
      words: summary.split(/\s+/).filter(Boolean).length,
      summarised: plan.older.length,
      kept: plan.kept.length,
      before: before.percent,
      after: after.percent,
      saved: Math.max(0, before.used - after.used),
    };
  }

  // Compaction before it is too late. A window that fills up either drops the start of
  // the conversation or fails outright, and neither is something a user should have to
  // watch for, so the check runs itself once a turn and says what it did.
  async maybeCompact({ signal = null, request = null } = {}) {
    if (this.config.autoCompact === false) return null;
    // There is no fraction of an unlimited window to be past, so nothing here can fire.
    // Said outright rather than left to Infinity arithmetic, because the whole point of
    // an unlimited window is that the conversation is never rewritten behind your back.
    if (isUnlimited(this.config.numCtx)) return null;
    if (this.messages.length < COMPACT_KEEP_RECENT + 2) return null;
    await this.wireWindow();
    await this.buildSystem({ request }); // an unmeasured system prompt makes the window look emptier than it is
    const report = this.report();
    const ceiling = compactAtOf(this.config);
    if (report.used <= report.window * ceiling) return null;

    ui.notice(`The context window is ${report.percent}% full, past the ${Math.round(ceiling * 100)}% mark, so the earlier part of this conversation is being summarised. /set autoCompact false turns this off.`);
    const spin = ui.spinner("summarising the conversation so far");
    let done;
    try {
      done = await this.compact({ signal, reason: "auto" });
    } finally {
      spin.stop();
    }
    if (!done.ok) {
      ui.warn(`${done.error} Ask for a smaller piece of work, or raise numCtx if your model has the room.`);
      return done;
    }
    ui.success(`Summarised ${done.summarised} earlier message${done.summarised === 1 ? "" : "s"} into ${done.words} words and kept the last ${done.kept}. The window is ${done.after}% full, down from ${done.before}%.`);
    return done;
  }

  // One question to the model that is not part of the conversation. The audit's review pass uses
  // it: it needs an answer about a file, not a turn in the transcript, and it must not be able to
  // call a tool or touch the history. The tokens are still this session's, so they are counted —
  // a pass that reads forty files and reports nothing to /cost would make the meter a lie.
  async consult({ system = "", user = "", signal = null } = {}) {
    const outbound = [];
    if (system) outbound.push({ role: "system", content: system });
    outbound.push({ role: "user", content: String(user || "") });
    const wire = this.provider.kind === "ollama" && this.config.foldSystem !== false
      ? foldSystemIntoUser(outbound)
      : outbound;
    const reply = await this.provider.chat({ messages: wire, model: this.config.model, numCtx: await this.wireWindow(), signal });
    this.usage.promptTokens += reply?.usage?.promptTokens || 0;
    this.usage.completionTokens += reply?.usage?.completionTokens || 0;
    return String(reply?.text ?? "");
  }

  // A second agent with the same provider, workspace, approval flow and board, but its
  // own message history. The task tool, the team and /team all build children this way,
  // so nothing can skip a permission prompt by going through a child.
  // A child agent, sharing everything about the session except what the caller overrides.
  //
  // `workspace` is taken out of the overrides rather than passed through with them, because it
  // is not a setting: it is the folder the child can see. Handing it a workspace rooted at a
  // git worktree is the whole of how isolated work is isolated — every path a tool resolves,
  // every file a walk finds and the code index itself (keyed on the workspace object) follow
  // from it, with no tool needing to know a second checkout exists.
  spawnSubagent(overrides = {}) {
    const { workspace = null, ...settings } = overrides;
    const child = new Agent({ config: { ...this.config, ...settings }, workspace: workspace || this.ws, io: this.io });
    child.nativeTools = this.nativeTools;
    child.toolModeResolved = true;
    child.projectContext = this.projectContext;
    child.blackboard = this.blackboard; // one board for the whole tree, or notes cannot be passed
    // The body, what this project has learned and the standing instructions belong to the
    // session rather than to one agent: a child works under the same caution, is told the
    // same standing instructions, and its tool calls land in the episode the parent is
    // already recording. Recall is left out on purpose — it is reached through a tool,
    // which builds it the same way every other knowledge tool does.
    child.soma = this.soma;
    child.learning = this.learning;
    child.soul = this.soul;
    child.episode = this.episode;
    child.subagent = true;
    return child;
  }

  // A child's tokens and tool calls are real spend; fold them back so /cost and the
  // status bar account for the whole tree, not just the top level.
  mergeUsage(usage) {
    this.usage.promptTokens += Number(usage?.promptTokens) || 0;
    this.usage.completionTokens += Number(usage?.completionTokens) || 0;
    this.usage.toolCalls += Number(usage?.toolCalls) || 0;
    return this.usage;
  }

  async buildSystem({ request = null } = {}) {
    // A bare call means "make sure there is a briefing", not "build one for nothing":
    // /context and the compaction check measure the prompt between turns and must not
    // throw away the part that was built for the request in flight.
    const wanted = request === null ? String(this.systemFor ?? "") : String(request ?? "");
    if (this.systemPrompt && wanted === this.systemFor) return this.systemPrompt;
    // An empty systemPrompt is how the rest of the program says the whole thing is stale —
    // the mode changed, or the model, or the tool protocol — so the base is rebuilt. A
    // request that simply differs reuses it, because walking the project tree once a turn
    // would be a real cost for a paragraph that does not depend on the tree.
    if (!this.systemPrompt || !this.systemBase) this.systemBase = await this.buildSystemBase();
    const learned = await this.loadLearning(wanted);
    this.systemFor = wanted;
    this.systemPrompt = learned ? `${this.systemBase}\n\n${learned}` : this.systemBase;
    return this.systemPrompt;
  }

  // Everything in the briefing that is true for the whole session: where the work is, how
  // the project is laid out, what it remembers, which playbooks it has, and the standing
  // instructions it is worked on under.
  async buildSystemBase() {
    const tree = this.config.contextTree ? await this.ws.tree({ maxEntries: 120, maxDepth: 4 }).catch(() => "") : "";
    const remembered = await this.loadKnowledge();
    const standing = await this.loadStanding();
    return buildSystemPrompt({
      roots: this.ws.roots,
      tree,
      mode: this.mode,
      model: this.config.model,
      providerLabel: this.provider.label,
      toolNames: this.activeToolNames(),
      nativeTools: this.nativeTools,
      cwd: this.ws.primary,
      style: this.config.promptStyle,
      extraContext: [this.projectContext, remembered, standing].filter(Boolean).join("\n\n"),
    });
  }

  // The stores the session builds, handed over in one call. Only the keys that are given
  // are set, so a caller can attach one of them and a test can attach a stub for it. The
  // briefing is dropped afterwards because the standing instructions are part of it.
  attach(stores = {}) {
    for (const key of ["learning", "soul", "recall", "soma"]) {
      if (key in stores) this[key] = stores[key] || null;
    }
    this.systemPrompt = "";
    this.systemBase = "";
    return this;
  }

  // The standing instructions: how to work here, what is known about the person, what is
  // known about the project. Budgeted inside soul.js, and a failure to read them is never
  // allowed to stop a turn.
  async loadStanding() {
    if (!this.soul || this.config.soul === false) return "";
    try { return String((await this.soul.block()) || "").trim(); }
    catch { return ""; }
  }

  // What working here has taught the project, narrowed to what was just asked: the counted
  // facts, and the failures whose words match the request. Rebuilt every turn precisely
  // because it depends on the request, which is also why it is kept small.
  async loadLearning(request) {
    if (!this.learning || this.config.learn === false) return "";
    try {
      const text = String((await this.learning.block(request)) || "").trim();
      return text ? `# What working here has taught you\n${text}` : "";
    } catch { return ""; }
  }

  // The durable half of the context: the project's own notes, and a one-line index of
  // the skills it has. Both are opt-out settings, both are budgeted inside their own
  // modules, and a failure to read either is never allowed to stop a turn — a missing
  // note is a smaller problem than a session that will not start.
  async loadKnowledge() {
    const parts = [];
    if (this.config.memory !== false) {
      try {
        this.memory = await loadMemory({ workspace: this.ws, config: this.config });
        if (this.memory.text.trim()) parts.push(`--- what this project remembers ---\n${this.memory.text.trim()}`);
      } catch { this.memory = null; }
    } else this.memory = null;

    if (this.config.skills !== false) {
      try {
        const loaded = await loadSkills({ workspace: this.ws, config: this.config });
        this.skills = Array.isArray(loaded) ? loaded : loaded?.skills || [];
        const summary = skillsSummaryForPrompt(this.skills);
        if (summary.trim()) {
          parts.push([
            "--- saved skills ---",
            "Each is a playbook the user wrote. When one fits the request, read it with use_skill before you start.",
            summary.trim(),
          ].join("\n"));
        }
      } catch { this.skills = []; }
    } else this.skills = [];

    return parts.join("\n\n");
  }

  // Hooks and the checkpoint store, loaded once per session. Called before the first
  // tool of a turn rather than in the constructor, so building an agent stays
  // synchronous and a one-shot question costs no file reads it does not need.
  async prepareLifecycle() {
    if (this.lifecycleReady) return this;
    this.lifecycleReady = true;
    try {
      const loaded = await loadHooks({ workspace: this.ws, config: this.config });
      this.hooks = loaded.hooks;
      this.hookProblems = loaded.problems;
      for (const problem of loaded.problems) ui.warn(problem);
      if (loaded.hooks.length) {
        ui.notice(`${loaded.hooks.length} hook${loaded.hooks.length === 1 ? "" : "s"} loaded. /hooks shows what runs when.`);
      }
    } catch (error) {
      this.hooks = [];
      ui.warn(`The hooks could not be loaded, so none will run: ${error.message}`);
    }
    if (this.config.checkpoints !== false) {
      try {
        this.checkpoints = await createCheckpointStore({ workspace: this.ws, config: this.config });
        for (const problem of this.checkpoints.problems.splice(0)) ui.notice(problem);
      } catch (error) {
        this.checkpoints = null;
        ui.warn(`Checkpoints are off for this session: ${error.message}`);
      }
    }
    return this;
  }

  // Run the hooks for one moment and show what they did. The return value matters for
  // the two events that can veto; for the rest the caller carries on regardless, which
  // is why a failing post-edit formatter is a notice and not an error.
  async fireHooks(event, payload = {}, { signal } = {}) {
    if (!this.hooks.length) return { ran: [], blocked: false, reason: "", outputs: [] };
    let result;
    try {
      result = await runHooks(event, { mode: this.mode, cwd: this.ws.primary, ...payload }, {
        workspace: this.ws,
        config: this.config,
        hooks: this.hooks,
        signal,
      });
    } catch (error) {
      ui.warn(`The ${event} hooks could not be run: ${error.message}`);
      return { ran: [], blocked: false, reason: "", outputs: [] };
    }
    for (const entry of result.ran) {
      if (entry.blocked) ui.warn(entry.reason);
      else if (entry.reason) ui.notice(entry.reason);
      else if (!entry.skipped) ui.out.line(`  ${t.faint(`hook ${entry.name} (${entry.event}) ${entry.ok ? "ok" : "failed"} in ${entry.ms}ms`)}`);
    }
    return result;
  }

  // One user turn: may take several provider round trips while tools run.
  async send(userText, { onStatus } = {}) {
    await this.resolveToolMode();
    await this.prepareLifecycle();
    const prompt = String(userText ?? "");
    await this.fireHooks("user-prompt", { prompt });
    this.messages.push({ role: "user", content: prompt });
    const controller = new AbortController();
    this.abort = controller;
    this.soma?.turn();
    // A new turn is a new diff to review. What the last one changed has been reported and
    // is no longer this turn's to answer for.
    this.turnCheckpoints = [];
    this.turnEdits = new Set();
    this.turnTools = new Set();
    this.reviewed = false;
    // What the settings asked for, kept so the borrowed temperature can be handed back at
    // the end of the turn whatever happens in the middle of it.
    const configuredHeat = this.config.temperature;
    let maxRounds = this.soma
      ? this.soma.reachFor(this.config.maxRounds)
      : Math.max(1, Number(this.config.maxRounds) || 30);
    const maxContinues = Math.max(0, Number(this.config.autoContinue ?? 2));
    let round = 0;
    let continues = 0;
    let carried = "";
    let lastText = "";
    // One episode per turn, recorded by the top-level agent only: a sub-agent's work is
    // part of the turn its parent is already recording.
    if (!this.subagent) {
      this.episode = this.learning && this.config.learn !== false
        ? this.learning.begin({ request: prompt, mode: this.mode, model: this.config.model })
        : null;
    }
    const episode = this.subagent ? null : this.episode;

    try {
      // Some things do not need a model at all. A greeting, a question about which model is
      // loaded or what the session has cost: the answer is a fact this program already
      // holds, so it is given straight back and no request goes out.
      const reflex = this.subagent ? null : this.soma?.reflex(prompt, this.reflexFacts());
      if (reflex) {
        this.messages.push({ role: "assistant", content: reflex.text });
        ui.out.blank();
        ui.out.line(ui.markdown(reflex.text));
        return { text: reflex.text, stopped: false, reflex: reflex.name };
      }
      // Checked once a turn, before the first request goes out: the history is
      // summarised while there is still room to send it, not after a provider has
      // already refused it.
      await this.maybeCompact({ signal: controller.signal, request: prompt });
      while (round < maxRounds) {
        round += 1;
        // Both dials are read again each round, so a turn that starts well and goes badly
        // tightens as it goes rather than at the next prompt: the model is asked for its
        // likeliest answer, and the turn reports back sooner instead of spending the rest
        // of the window on attempts.
        this.applyHeat();
        if (this.soma) maxRounds = Math.max(round, this.soma.reachFor(this.config.maxRounds));
        const windowTokens = await this.wireWindow();
        const system = await this.buildSystem({ request: prompt });
        // The transcript on the wire is a trimmed copy; this.messages is never touched,
        // so /export and the next turn still see the whole conversation.
        const optimized = this.config.optimizeContext === false
          ? { messages: this.messages, stats: null }
          : optimizeContext(this.messages, { system, config: { ...this.config, window: windowTokens } });
        this.contextStats = optimized.stats;
        if (optimized.stats?.notes?.length && optimized.stats.saved > 200) {
          ui.notice(`Context trimmed to fit: ${optimized.stats.notes.join(", ")} (saved about ${optimized.stats.saved} tokens).`);
        }
        const outbound = [{ role: "system", content: system }, ...optimized.messages];
        const wire = this.provider.kind === "ollama" && this.config.foldSystem !== false
          ? foldSystemIntoUser(outbound)
          : outbound;

        const spin = ui.spinner(round === 1 ? "thinking" : `working  ${glyph.dot}  round ${round}`);
        onStatus?.({ phase: "request", round });
        const stream = ui.streamRenderer({ suppressFences: ["nastik-tool"] });
        const thinkingView = this.config.thinking ? ui.thinkingRenderer() : null;
        let firstToken = true;

        let reply;
        try {
          // A wobbly network gets another chance, but only while nothing has been printed:
          // once tokens are on screen, retrying would show the answer twice.
          let produced = false;
          reply = await withRetry(async () => {
            produced = false;
            try {
              return await this.provider.chat({
                messages: wire,
                model: this.config.model,
                numCtx: windowTokens,
                tools: this.nativeTools ? toolDefinitions(this.activeToolNames()) : undefined,
                signal: controller.signal,
                onText: (chunk) => {
                  produced = true;
                  if (firstToken) { spin.stop(); firstToken = false; }
                  stream.write(chunk);
                },
                onThink: (chunk) => {
                  produced = true;
                  if (firstToken) { spin.stop(); firstToken = false; }
                  thinkingView?.write(chunk);
                },
              });
            } catch (error) {
              if (produced) error.noRetry = true;
              throw error;
            }
          }, {
            attempts: Math.max(1, Number(this.config.retryAttempts ?? 3)),
            signal: controller.signal,
            onRetry: ({ attempt, of, waitMs, error }) => {
              spin.stop();
              ui.warn(`${this.provider.label} did not answer (${error.message}). Retrying in ${Math.round(waitMs / 100) / 10}s, attempt ${attempt + 1} of ${of}.`);
            },
          });
        } catch (error) {
          spin.stop();
          stream.end();
          if (controller.signal.aborted) {
            ui.warn("Stopped.");
            this.messages.push({ role: "assistant", content: "(interrupted by the user)" });
            return { text: lastText, stopped: true };
          }
          throw error;
        }

        spin.stop();
        thinkingView?.end();
        stream.end();

        this.usage.turns += 1;
        this.usage.promptTokens += reply.usage?.promptTokens || 0;
        this.usage.completionTokens += reply.usage?.completionTokens || 0;
        // What the body reads from the round: how full the window is, how far into the turn
        // this is, and what has been spent. All of it the agent's own numbers, so there is
        // one place that decides what a token costs and how big the window is.
        this.soma?.sense(readingsFrom({ report: this.report(), usage: this.usage, cost: this.cost(), round, maxRounds }));

        let calls = reply.toolCalls || [];
        let visibleText = reply.text || "";
        if (!calls.length && !this.nativeTools) {
          const parsed = parseTextCalls(reply.text || "");
          calls = parsed.calls;
          visibleText = parsed.text;
        }
        if (this.config.repairArgs !== false) calls = calls.map((call) => this.repairCall(call));

        if (visibleText.trim()) lastText = lastText ? `${lastText}\n${visibleText.trim()}` : visibleText.trim();

        if (!calls.length) {
          this.messages.push({ role: "assistant", content: reply.text || "" });
          if (!stream.opened && visibleText.trim()) { ui.out.blank(); ui.out.line(ui.markdown(visibleText.trim())); }

          // A reply that stopped mid-sentence is a token limit, not an answer: resume it.
          // The whole continued reply is judged, not just the last piece of it.
          carried += reply.text || "";
          const cut = detectTruncation(carried, reply.finishReason);
          if (cut.truncated && continues < maxContinues) {
            continues += 1;
            ui.notice(`The reply was cut short — ${cut.why}. Asking the model to finish it (${continues} of ${maxContinues}).`);
            this.messages.push({ role: "user", content: CONTINUE_PROMPT });
            continue;
          }
          if (cut.truncated) {
            ui.warn(`The reply is still incomplete after ${maxContinues} attempts to finish it — ${cut.why}. Raise maxTokens, or ask for a smaller piece of work.`);
          }
          // The last thing a turn does before it reports back: read the diff it produced
          // against what it has just claimed about it. A pass with something to say buys one
          // more round; a clean one says nothing and the turn ends here.
          const review = await this.selfReview({ text: lastText, signal: controller.signal });
          if (review && !review.ok) {
            this.messages.push({ role: "user", content: formatReview(review) });
            continue;
          }
          return { text: lastText, stopped: false, truncated: cut.truncated, review };
        }

        this.messages.push({
          role: "assistant",
          content: visibleText,
          tool_calls: calls.map((call) => ({ id: call.id, name: call.name, args: call.args })),
        });
        carried = "";

        // Independent read-only calls in the same round are run together; everything
        // else stays sequential. Results are pushed in call order either way, so the
        // tool_call ids still line up with their answers.
        let i = 0;
        while (i < calls.length) {
          if (controller.signal.aborted) break;
          const batch = [];
          while (
            i < calls.length
            && this.config.parallelTools !== false
            && this.canParallelize(getTool(calls[i].name))
          ) {
            batch.push(calls[i]);
            i += 1;
          }
          if (batch.length > 1) {
            onStatus?.({ phase: "tool", round, tool: `${batch.length} reads` });
            ui.notice(`Running ${batch.length} independent reads at once.`);
            const done = await Promise.all(batch.map((call) => this.invokeToolDeferred(call, controller.signal)));
            for (let k = 0; k < batch.length; k += 1) {
              done[k].render({ step: k + 1, of: batch.length });
              // Noted here rather than inside the batch, so the episode lists the calls in
              // the order the model asked for them and not the order they happened to finish.
              await this.noteOutcome(done[k].note);
              this.messages.push({ role: "tool", tool_call_id: batch[k].id, name: batch[k].name, content: done[k].content });
            }
            continue;
          }
          // A single call: either the one parallelizable call collected above, or the
          // non-parallel call sitting at i (which we must now consume).
          const call = batch.length === 1 ? batch[0] : calls[i];
          if (batch.length === 0) i += 1;
          onStatus?.({ phase: "tool", round, tool: call.name });
          const result = await this.runTool(call, controller.signal);
          this.messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: result,
          });
        }

        if (controller.signal.aborted) {
          ui.warn("Stopped.");
          return { text: lastText, stopped: true };
        }
      }

      ui.warn(`Reached the ${maxRounds}-round limit for one turn. Send another message to continue.`);
      return { text: lastText, stopped: false, exhausted: true };
    } finally {
      this.abort = null;
      // The borrowed temperature is handed back the moment the turn ends, so /config and
      // /status between turns show the number the user set.
      this.config.temperature = configuredHeat;
      this.gateSaid = "";
      // What the turn taught, written once, and never at the cost of the turn itself: a
      // lesson that cannot be recorded is a smaller loss than an answer that never arrives.
      if (episode) {
        this.episode = null;
        try { await episode.finish({ rounds: round, stopped: controller.signal.aborted }); }
        catch { /* reported through the store's own problems list */ }
      }
      // The turn is over however it ended — answered, interrupted or out of rounds —
      // so a response-end hook runs in every one of those cases.
      await this.fireHooks("response-end", { prompt, text: lastText });
    }
  }

  // The facts a reflex may answer from. Every one is something this session already holds;
  // a question that would need the project read is not a reflex.
  reflexFacts() {
    const spend = this.cost();
    return {
      model: this.config.model,
      provider: this.provider.label,
      mode: this.mode,
      cwd: this.ws.primary,
      tally: {
        promptTokens: this.usage.promptTokens,
        completionTokens: this.usage.completionTokens,
        usd: spend.known ? spend.usd : 0,
      },
    };
  }

  // The temperature the next request goes out with. Every provider reads it off the config
  // object it was built with, so the body's reading is put there for the length of the turn
  // and taken back off in send()'s own finally.
  applyHeat() {
    if (!this.soma) return this.config.temperature;
    const heat = this.soma.heat();
    if (Number.isFinite(heat)) this.config.temperature = heat;
    return this.config.temperature;
  }

  // The self-review pass. It runs once per turn, only when the turn wrote something, and it
  // never decides anything: it hands the model a list of facts about its own diff and the
  // model answers them. A pass that cannot run is a notice, never an error — a review is
  // worth having and is not worth losing a finished answer over.
  async selfReview({ text = "", signal = null } = {}) {
    if (this.config.selfReview === false) return null;
    if (this.reviewed || !this.turnEdits.size) return null;
    this.reviewed = true; // Set before the work, so a throw here cannot be reached twice.
    try {
      const changes = await changesSince(this.checkpoints, this.turnCheckpoints, this.ws, {
        extra: [...this.turnEdits],
      });
      if (!changes.length) return null;
      const review = await reviewTurn({
        changes, text, ran: [...this.turnTools], tests: latestRun(this.ws),
      });
      if (review.ok || signal?.aborted) return review;
      ui.notice(`${reviewSummary(review)} Working through them before finishing.`);
      return review;
    } catch (error) {
      ui.notice(`The self-review did not run: ${error.message}`);
      return null;
    }
  }

  // What a finished call meant, in one place: the episode remembers it and the body feels
  // it. Every tool that actually ran comes through here, parallel or not, so a run that
  // keeps failing tightens the dials however the calls were dispatched.
  async noteOutcome(note) {
    if (!note?.name) return;
    // The turn's own record of itself, kept here because every call that ran passes through
    // this one place: what was asked for, and what it wrote when it worked.
    this.turnTools.add(note.name);
    if (note.ok) for (const file of note.files || []) this.turnEdits.add(file);
    this.episode?.tool(note);
    if (!this.soma) return;
    if (note.ok) this.soma.lift({});
    else this.soma.knock({ scars: await this.scarsFor(note.error) });
  }

  // What this failure has cost before. A mistake the project has already made weighs more
  // than a first attempt at something new, which is what the scars are for.
  async scarsFor(error) {
    const text = String(error ?? "").trim();
    if (!text || !this.learning?.enabled) return [];
    try { return matchScars(text, await this.learning.scars(), { limit: 2 }); }
    catch { return []; }
  }

  // Fetched text, wrapped before it enters the transcript so a page that tells the model to
  // ignore its instructions is quoted rather than obeyed. The notice is returned rather
  // than printed, because a parallel batch prints in call order and not in finishing order.
  wardBody(tool, body) {
    if (!this.soma || !EXTERNAL_GROUPS.has(tool?.group)) return { text: body, notice: "" };
    const warded = this.soma.ward(body, { source: tool.name });
    return { text: warded.text, notice: warded.notice };
  }

  stop() { this.abort?.abort(); }

  // Models get tool names and argument names slightly wrong all the time. Fix the spelling
  // before the call runs, and say so, so the user can see what was interpreted.
  repairCall(call) {
    const tool = getTool(call.name);
    if (!tool) {
      const guess = closestToolName(call.name, this.activeToolNames());
      if (!guess) return call;
      ui.notice(`Read "${call.name}" as ${guess}.`);
      const fixed = getTool(guess);
      const repaired = normalizeArgs(fixed, call.args);
      if (repaired.notes.length) ui.notice(`Repaired arguments: ${repaired.notes.join("; ")}.`);
      return { ...call, name: guess, args: repaired.args };
    }
    const { args, notes } = normalizeArgs(tool, call.args);
    if (notes.length) ui.notice(`Repaired ${tool.name} arguments: ${notes.join("; ")}.`);
    return { ...call, args };
  }

  async runTool(call, signal) {
    const tool = getTool(call.name);
    if (!tool) {
      const known = this.activeToolNames().join(", ");
      ui.toolStart(call.name || "(unnamed tool)", "unknown", { risk: RISK.exec });
      ui.toolResult({ ok: false, error: `No such tool. Available: ${known}` });
      return `Error: there is no tool named "${call.name}". Available tools: ${known}`;
    }
    if (this.mode === "plan" && tool.risk !== RISK.safe) {
      ui.toolStart(tool.title, tool.summarize?.(call.args) || "", { risk: tool.risk });
      ui.toolResult({ ok: false, error: "plan mode is read-only" });
      return `Error: ${tool.name} is not available in plan mode, which is read-only. Describe the change instead, or ask the user to run /mode auto-edit.`;
    }

    // Only a write names files worth snapshotting or handing to a pre-edit hook. An
    // exec tool's arguments are a command line, and a read changes nothing.
    const files = tool.risk === RISK.write ? touchedFiles(call.args) : [];
    const payload = {
      tool: tool.name,
      args: call.args || {},
      risk: tool.risk,
      file: files[0] || "",
      files,
      mode: this.mode,
      cwd: this.ws.primary,
    };

    for (const event of files.length ? ["pre-tool", "pre-edit"] : ["pre-tool"]) {
      const gate = await this.fireHooks(event, payload, { signal });
      if (!gate.blocked) continue;
      ui.toolStart(tool.title, tool.summarize?.(call.args) || "", { risk: tool.risk });
      ui.toolResult({ ok: false, error: `blocked by a ${event} hook` });
      return `Error: ${gate.reason} The tool did not run. Do not try to work around the hook; tell the user what it said and ask them what to do.`;
    }

    this.usage.toolCalls += 1;
    ui.toolStart(tool.title, tool.summarize?.(call.args) || "", { risk: tool.risk });

    // The snapshot has to be taken before the tool runs, because afterwards the old
    // content is gone. A change the user then declines leaves a checkpoint in which
    // nothing differs, which costs a small file and keeps /rewind honest.
    if (files.length) await this.snapshotBefore(tool, files);

    const ctx = this.toolContext(signal);

    // Wall-clock time around the call and nothing else: the reader wants to know how
    // long they waited, which includes the approval prompt if there was one.
    const startedAt = Date.now();
    let result;
    try {
      result = await tool.run(call.args || {}, ctx);
    } catch (error) {
      ui.toolResult({ ok: false, error: error.message, ms: Date.now() - startedAt });
      await this.noteOutcome({ name: tool.name, ok: false, error: error.message, files, args: call.args, summary: "" });
      await this.fireHooks("post-tool", { ...payload, result: { ok: false, error: error.message } }, { signal });
      return `Error running ${tool.name}: ${error.message}`;
    }

    this.renderToolResult(tool, result, { ms: Date.now() - startedAt, args: call.args });
    const outcome = { ok: result.ok !== false, summary: result.summary || "", error: result.error || "" };
    await this.noteOutcome({ name: tool.name, ...outcome, files, args: call.args });
    if (files.length && outcome.ok) await this.fireHooks("post-edit", { ...payload, result: outcome }, { signal });
    await this.fireHooks("post-tool", { ...payload, result: outcome }, { signal });
    const warded = this.wardBody(tool, this.trimToolBody(result));
    if (warded.notice) ui.warn(warded.notice);
    return warded.text;
  }

  // One checkpoint covering everything a call is about to change. Failure is reported
  // once and never fatal: losing the ability to rewind is not a reason to refuse the
  // edit the user asked for.
  async snapshotBefore(tool, files) {
    if (!this.checkpoints?.enabled) return null;
    let snap = null;
    try {
      snap = await this.checkpoints.snapshot({
        label: `before ${tool.name}`,
        tool: tool.name,
        files,
        messages: this.messages,
        usage: this.usage,
      });
    } catch (error) {
      ui.notice(`No checkpoint was taken: ${error.message}`);
      return null;
    }
    for (const problem of this.checkpoints.problems.splice(0)) ui.notice(problem);
    if (!snap.ok) return null;
    this.lastCheckpoint = snap.id;
    this.turnCheckpoints.push(snap.id);
    for (const skipped of snap.skipped) ui.notice(`${skipped.rel} is not in the checkpoint: ${skipped.reason}`);
    return snap;
  }

  // The per-call context handed to every tool. It carries no per-call state, so a
  // parallel batch can share one shape safely.
  toolContext(signal) {
    return {
      ws: this.ws,
      config: this.config,
      io: this.io,
      ui,
      signal,
      plan: this.plan,
      onPlan: (plan) => { this.plan = plan; this.onPlanChange?.(plan); },
      cwd: this.ws.primary,
      approve: (request) => this.approve(request),
      // One question to the model that is not a turn in this conversation. The audit's review pass
      // uses it to read the real lines around every lead, so an audit the model itself started
      // comes back with analysis rather than a rule table. The tokens are counted here, not lost.
      consult: (request) => this.consult(request),
      // The board this session's teammates post to, shared with every child, so a
      // finding can travel from one sub-agent to the next without a transcript.
      blackboard: this.blackboard,
      // A focused sub-task gets its own agent: same provider, workspace and
      // approval flow, but an isolated message history so its verbose work never
      // lands in this window. The tool mode is inherited so the child does not
      // re-probe the provider, and the depth guard lives in the task tool itself.
      spawnSubagent: (overrides = {}) => this.spawnSubagent(overrides),
      // A child's tokens and tool calls are real spend; fold them back so /cost
      // and the status bar account for the whole tree, not just the top level.
      mergeUsage: (usage) => this.mergeUsage(usage),
      // What this turn has written so far, as the paths the calls named. impacted_tests
      // traces the import graph back from these, so the model does not have to list its own
      // edits — a list it gets wrong exactly when the turn was long enough for it to matter.
      changedThisTurn: () => [...this.turnEdits],
      // The four stores that outlive a turn. Handed over rather than opened again inside a
      // tool, so a tool reads the same index and the same ledger the session is using, and a
      // session that switched one of them off hands over null instead of a second copy.
      learning: this.learning,
      soul: this.soul,
      recall: this.recall,
      soma: this.soma,
    };
  }

  // How much of a tool's output to show, and how to colour it. A read of a source file
  // is shown as source — the language comes from the path it was asked for, which is the
  // only place that information exists — while a command's output is plain, because a
  // build log coloured as if it were code reads worse than one that is not coloured.
  renderToolResult(tool, result, { ms = 0, args = null } = {}) {
    ui.toolResult({ ok: result.ok !== false, detail: result.summary || "", error: result.error || "", ms });
    const printable = String(result.output ?? "");
    const echoesTheError = printable.trim() === String(result.error ?? "").trim();
    const target = result.language || (tool.risk === RISK.safe ? touchedFiles(args)[0] || "" : "");
    const lang = result.language ? String(result.language) : target ? languageFromPath(target) : "";
    if (result.ok !== false && printable && tool.risk === RISK.safe) {
      ui.toolOutput(printable, { maxLines: tool.name === "update_plan" ? 40 : 8, lang });
    } else if (result.ok !== false && printable && tool.risk === RISK.exec) {
      ui.toolOutput(printable, { maxLines: 14 });
    } else if (result.ok === false && printable && !echoesTheError) {
      // A failure the user should be able to read for themselves: which file, which line.
      ui.toolOutput(printable, { maxLines: 12 });
    }
  }

  trimToolBody(result) {
    const body = String(result.output ?? "");
    const cap = this.outputCap();
    return body.length > cap ? `${body.slice(0, cap)}\n[output trimmed at ${cap} characters to stay inside the context window]` : body;
  }

  // Only pure, read-only tools are safe to run at the same time: no shared writes,
  // no approval prompt (safe tools never prompt), and their output blocks are
  // buffered and printed in call order so the transcript still reads top to bottom.
  // update_plan mutates shared plan state and task spawns a whole sub-agent, so
  // both are kept sequential. A tool with a hook on it also goes down the sequential
  // path, because the deferred renderer has nowhere to put a hook's output or a veto.
  canParallelize(tool) {
    if (!tool || tool.risk !== RISK.safe || PARALLEL_EXCLUDE.has(tool.name)) return false;
    if (!this.hooks.length) return true;
    const target = { tool: tool.name };
    return !hooksFor(this.hooks, "pre-tool", target).length && !hooksFor(this.hooks, "post-tool", target).length;
  }

  // Run one tool without touching the screen, returning its wire content plus a
  // deferred render() so a parallel batch can compute concurrently but still print
  // each tool's start/result/output as one ordered block afterwards. render() takes
  // the call's place in the batch, which is only known at print time, and reports the
  // time the tool actually took rather than the time it was printed.
  async invokeToolDeferred(call, signal) {
    const tool = getTool(call.name);
    if (!tool) {
      const known = this.activeToolNames().join(", ");
      const content = `Error: there is no tool named "${call.name}". Available tools: ${known}`;
      return { content, note: null, render: (place = {}) => { ui.toolStart(call.name || "(unnamed tool)", "unknown", { risk: RISK.exec, ...place }); ui.toolResult({ ok: false, error: `No such tool. Available: ${known}` }); } };
    }
    this.usage.toolCalls += 1;
    const startedAt = Date.now();
    let result;
    try {
      result = await tool.run(call.args || {}, this.toolContext(signal));
    } catch (error) {
      const elapsed = Date.now() - startedAt;
      const content = `Error running ${tool.name}: ${error.message}`;
      const note = { name: tool.name, ok: false, error: error.message, files: [], args: call.args, summary: "" };
      return { content, note, render: (place = {}) => { ui.toolStart(tool.title, tool.summarize?.(call.args) || "", { risk: tool.risk, ...place }); ui.toolResult({ ok: false, error: error.message, ms: elapsed }); } };
    }
    const elapsed = Date.now() - startedAt;
    const warded = this.wardBody(tool, this.trimToolBody(result));
    return {
      content: warded.text,
      note: { name: tool.name, ok: result.ok !== false, error: result.error || "", files: [], args: call.args, summary: result.summary || "" },
      render: (place = {}) => {
        ui.toolStart(tool.title, tool.summarize?.(call.args) || "", { risk: tool.risk, ...place });
        this.renderToolResult(tool, result, { ms: elapsed, args: call.args });
        if (warded.notice) ui.warn(warded.notice);
      },
    };
  }

  // How much room a single tool result may take. A big result in a small window
  // evicts the very conversation it was fetched to inform, so the cap follows the
  // space actually left rather than a fixed number.
  outputCap() {
    const configured = Math.max(1000, Number(this.config.maxOutputChars) || 30_000);
    // The body can lower it further: with the window nearly full, one result is not
    // allowed to take the room the rest of the turn needs.
    const allowed = this.soma ? this.soma.capFor(configured) : configured;
    if (this.config.optimizeContext === false) return allowed;
    const used = this.report();
    const free = Math.max(0, used.usable - used.used);
    // Leave a third of the remaining room for the model's own reasoning.
    const affordable = Math.round(free * 0.66) * 4;
    if (affordable <= 0) return 2000;
    return Math.max(2000, Math.min(allowed, affordable));
  }

  async approve(request) {
    const mode = this.mode;
    const key = `${request.kind}:${request.key || request.kind}`;
    // The body is asked first, because what it wants is precisely to override the shortcuts
    // below: once enough has gone wrong, a change the mode would have applied silently is
    // put to the user instead. In yolo it never asks — that is the promise yolo makes.
    const gate = this.soma?.gate(request, { mode }) || { ask: false, why: "" };
    if (!gate.ask) {
      if (mode === "yolo") return "once";
      if (mode === "auto-edit" && request.kind === "write") return "once";
      // Hack mode reads, scans and greps without interruption — an audit that stops for
      // permission on every file it opens is an audit nobody finishes — but a write still
      // prompts exactly as it does in ask. A live probe of a host arrives as a request that
      // is not read-only on purpose, so it falls through to the prompt every single time:
      // pointing traffic at a machine is authorisation the user gives, not a mode setting.
      if (mode === "hack" && request.readOnly) return "once";
      if (request.readOnly && mode !== "ask") return "once";
      if (this.config.alwaysAllow?.includes(key)) return "once";
    }
    if (!this.io?.confirm) return "once";
    // The reason is worth saying, and worth saying once: a guarded run would otherwise
    // repeat the same sentence before every write.
    if (gate.ask && gate.why && gate.why !== this.gateSaid) {
      this.gateSaid = gate.why;
      ui.notice(`Asking first: ${gate.why}. /soma explains, /set somaGuard false turns it off.`);
    }
    const decision = await this.io.confirm(request);
    // A per-hunk review comes back as an object carrying the accepted blocks; pass
    // it straight through to the tool, which rebuilds the file from the selection.
    if (decision && typeof decision === "object") return decision;
    if (decision === "always") {
      this.config.alwaysAllow = [...(this.config.alwaysAllow || []), key];
      return "once";
    }
    return decision;
  }
}

// Names models invent for tools they half-remember from other harnesses. A value may be a
// list, in which case the first name the session actually has wins: a model asking for
// `test` wants run_tests, and should still get verify when run_tests has been switched off.
const TOOL_ALIASES = new Map([
  ["bash", "run_command"], ["shell", "run_command"], ["terminal", "run_command"], ["exec", "run_command"],
  ["execute_command", "run_command"], ["run_shell_command", "run_command"], ["runcommand", "run_command"],
  ["create_file", "write_file"], ["writefile", "write_file"], ["save_file", "write_file"], ["new_file", "write_file"],
  ["str_replace", "edit_file"], ["str_replace_editor", "edit_file"], ["replace_in_file", "edit_file"],
  ["search_replace", "edit_file"], ["editfile", "edit_file"], ["patch_file", "apply_patch"],
  ["readfile", "read_file"], ["view_file", "read_file"], ["cat", "read_file"], ["open_file", "read_file"],
  ["ls", "list_dir"], ["listdir", "list_dir"], ["list_files", "list_dir"], ["tree", "list_dir"],
  ["search", "grep"], ["search_files", "grep"], ["ripgrep", "grep"], ["find_in_files", "grep"],
  ["find_files", "glob"], ["find", "glob"], ["glob_file_search", "glob"],
  ["fetch", "fetch_url"], ["web_fetch", "fetch_url"], ["browse", "fetch_url"], ["curl", "fetch_url"],
  ["search_web", "web_search"], ["websearch", "web_search"], ["google", "web_search"], ["google_search", "web_search"],
  ["brave_search", "web_search"], ["ddg", "web_search"], ["duckduckgo", "web_search"], ["web", "web_search"],
  ["todo_write", "update_plan"], ["todowrite", "update_plan"], ["plan", "update_plan"], ["todos", "update_plan"],
  ["run_tests", "verify"], ["typecheck", "verify"], ["lint", "verify"], ["build", "verify"],
  ["test", ["run_tests", "verify"]], ["tests", ["run_tests", "verify"]], ["run_test", ["run_tests", "verify"]],
  ["npm_test", ["run_tests", "verify"]], ["jest", ["run_tests", "verify"]], ["vitest", ["run_tests", "verify"]],
  ["pytest", ["run_tests", "verify"]], ["test_suite", ["run_tests", "verify"]], ["unit_tests", ["run_tests", "verify"]],
  ["remove_file", "delete_file"], ["rm", "delete_file"], ["rename_file", "move_file"], ["mv", "move_file"],
  ["symbols", "outline"], ["get_symbols", "outline"], ["references", "find_references"],
  ["find_usages", "find_references"], ["callers", "find_references"], ["goto_definition", "find_symbol"],
  ["definition", "find_symbol"], ["find_definition", "find_symbol"], ["workspace_symbols", "find_symbol"],
  ["import_graph", "project_map"], ["dependency_graph", "project_map"], ["dependencies", "deps"],
  ["imports", "deps"], ["codebase_map", "project_map"], ["repo_map", "project_map"],
  ["delegate", "task"], ["subagent", "task"], ["spawn_agent", "task"], ["dispatch_agent", "task"], ["agent", "task"],
  ["run_in_background", "start_command"], ["background", "start_command"], ["bash_background", "start_command"],
  ["spawn_command", "start_command"], ["start_process", "start_command"], ["start_server", "start_command"],
  ["bash_output", "read_output"], ["get_output", "read_output"], ["read_process", "read_output"],
  ["tail_output", "read_output"], ["poll_output", "read_output"],
  ["kill_shell", "stop_command"], ["kill_process", "stop_command"], ["kill", "stop_command"],
  ["stop_process", "stop_command"], ["terminate", "stop_command"],
  ["list_shells", "list_commands"], ["list_processes", "list_commands"], ["jobs", "list_commands"],
  ["ps", "list_commands"], ["list_background", "list_commands"],
  ["create_worktree", "worktree_start"], ["git_worktree", "worktree_start"], ["worktree", "worktree_start"],
  ["isolate", "worktree_start"], ["new_branch", "worktree_start"], ["checkout_branch", "worktree_start"],
  ["worktree_changes", "worktree_diff"], ["branch_diff", "worktree_diff"],
  ["merge_branch", "worktree_merge"], ["git_merge", "worktree_merge"], ["merge", "worktree_merge"],
  ["remove_worktree", "worktree_discard"], ["delete_worktree", "worktree_discard"],
  ["abandon_worktree", "worktree_discard"], ["list_worktrees", "worktree_list"],
]);

const flatten = (name) => String(name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

// Map a wrong tool name onto a real one, but only when the match is unambiguous.
export function closestToolName(name, available) {
  const raw = String(name ?? "").trim();
  if (!raw) return "";
  const pool = available?.length ? available : [];
  const flat = flatten(raw);
  const direct = pool.find((candidate) => flatten(candidate) === flat);
  if (direct) return direct;
  const alias = TOOL_ALIASES.get(raw.toLowerCase()) || TOOL_ALIASES.get(flat);
  for (const candidate of Array.isArray(alias) ? alias : [alias]) {
    if (candidate && pool.includes(candidate)) return candidate;
  }
  const near = pool.filter((candidate) => editDistance(flatten(candidate), flat) <= (flat.length > 8 ? 2 : 1));
  return near.length === 1 ? near[0] : "";
}

function editDistance(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 3) return 99;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}

// Text-protocol fallback: pull ```nastik-tool blocks out of the reply.
export function parseTextCalls(raw) {
  const text = String(raw ?? "");
  const calls = [];
  let index = 0;
  TOOL_FENCE.lastIndex = 0;
  let match = TOOL_FENCE.exec(text);
  while (match) {
    const payload = match[1].trim();
    const parsed = safeJson(payload);
    if (parsed) {
      const name = parsed.tool || parsed.name || parsed.tool_name;
      if (name) {
        index += 1;
        calls.push({ id: `text_${Date.now().toString(36)}_${index}`, name: String(name), args: parsed.args || parsed.arguments || parsed.parameters || {} });
      }
    }
    match = TOOL_FENCE.exec(text);
  }
  return { calls, text: text.replace(TOOL_FENCE, "").trim() };
}

function safeJson(payload) {
  try { return JSON.parse(payload); } catch { /* try to repair */ }
  const repaired = payload
    .replace(/^[^{]*/, "")
    .replace(/[^}]*$/, "")
    .replace(/,\s*([}\]])/g, "$1");
  try { return JSON.parse(repaired); } catch { return null; }
}

export default { Agent, parseTextCalls, closestToolName };
