// REPL: the interactive shell — prompt, slash commands, approval prompts, completion.
import readline from "node:readline";
import fs from "node:fs/promises";
import { readdirSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Agent } from "./agent.js";
import * as ui from "./ui.js";
import { t, glyph, CSI, THEMES, THEME_NAMES, setTheme, activeTheme, width } from "./theme.js";
import { tools, renderPlan, GROUPS, LEAN_GROUPS, registerTool, unregisterTools, getTool } from "./tools/index.js";
import {
  MODES, PRESETS, saveConfig, resetConfig, configFile, readConfigFile, providerOptions,
  SETTINGS, settingGroups, describeSetting, coerceSetting, settingsSnapshot, formatSettingValue,
  SOURCE_LABELS, envNameFor, DEFAULTS, isUnlimited,
} from "./config.js";
import { describeLoadedModel, tune, applyTuning, formatBytes } from "./tune.js";
import { formatCost } from "./pricing.js";
import { connectMcpServers } from "./mcp.js";
import { PRODUCT, ABOUT } from "./prompt.js";
import { createScreen } from "./screen.js";
import { createScrollback } from "./scrollback.js";
import { createViewer, parseMouse } from "./viewer.js";
import { createPicker, commandEntries, fileEntries, PICKERS } from "./palette.js";
import { createComposer, pasteMarker, PASTE_ON, PASTE_OFF, PASTE_START } from "./compose.js";
import { changeBlocks, applyBlocks } from "./diff.js";
import { createVim, vimKey } from "./vim.js";
import { describeHooks, EVENTS as HOOK_EVENTS, hookFileOf } from "./hooks.js";
import { COMPACT_KEEP_RECENT } from "./context.js";
import { ROLES, ROLE_NAMES, knownRole, createTeam, concurrencyOf } from "./team.js";
import { createSessionStore } from "./session.js";
import { describeRecord } from "./checkpoints.js";
import { memoryReport, remember, forget, searchMemory } from "./memory.js";
import { renderSkill, findSkill, loadSkills, skillsDirsFor } from "./skills.js";
import { createLearningStore, describeEpisode, renderKnack } from "./learn.js";
import { createSoulStore, describeProposal, TARGETS as SOUL_TARGETS } from "./soul.js";
import { createRecallStore, describeHit } from "./recall.js";
import { createJobRunner, builtinJobs, jobsAllowedBy } from "./jobs.js";
import { listBackground, runningBackground, getBackground, stopBackground, stopAllBackground, readBackground, formatList, formatRead } from "./background.js";
import {
  listWorktrees, openWorktrees, chooseWorktree, worktreeChanges, mergeWorktree, discardWorktree,
  sweepWorktrees, formatWorktrees, formatChanges,
} from "./worktree.js";
import { createSoma, somaAllowedBy } from "./soma.js";
import { AuditController } from "./security/orchestrator.js";
import { renderReport, markdownReport } from "./security/report.js";
import { SEVERITY } from "./security/findings.js";
import { threatProfile, prioritizeFindings } from "./security/threatmodel.js";
import { loadBaseline, saveBaseline, compareSnapshots } from "./security/regression.js";
import { runRange, runDrill, renderRange, renderDrill, RANGE_SIZE } from "./security/range.js";
import { runSocDemo, runIamDemo } from "./security/demo.js";
import { probeToolbox } from "./security/toolbox.js";
import { lastAudit } from "./tools/audit.js";
import {
  runResearch as researchRun, renderResearch, markdownResearch,
  ROUNDS as RESEARCH_ROUNDS, DEEP_ROUNDS as RESEARCH_DEEP_ROUNDS, LIMITS as RESEARCH_LIMITS, DEEP_LIMITS as RESEARCH_DEEP_LIMITS,
} from "./research.js";

const CONTEXT_FILES = ["NASTIK.md", "AGENTS.md", "CLAUDE.md", ".super-nastik/context.md"];

// How long a paste may go quiet before it is treated as finished. A terminal that sends
// the opening marker and never the closing one must not leave the keyboard muted, and no
// real paste has a third of a second between two of its characters.
const PASTE_IDLE_MS = 400;

// The half-sentence each mode earns when Shift+Tab walks past it. A mode missing from here
// is the ordinary posture, where a write is shown as a diff and waits for a yes.
const MODE_NOTE = {
  yolo: " — writes and commands run without asking",
  plan: " — read-only",
  hack: " — security audit: reads run freely, writes still ask",
};

// Every slash command, with the one line the completer and /help both show. Exported
// so the documentation test can check that the README still lists all of them: a
// command nobody can discover is a command nobody has.
export const COMMANDS = [
  { name: "/help", hint: "Show every command" },
  { name: "/about", hint: "What Super Nastik is and who made it" },
  { name: "/status", hint: "Provider, model, mode, folders and token use" },
  { name: "/model [name]", hint: "Show or switch the model" },
  { name: "/models", hint: "List the models the provider offers" },
  { name: "/provider [name]", hint: "Show or switch the provider" },
  { name: "/mode [name]", hint: `Permission mode: ${MODES.join(", ")}` },
  { name: "/add <folder>", hint: "Attach another folder to the session" },
  { name: "/drop <folder>", hint: "Detach a folder" },
  { name: "/roots", hint: "List the attached folders" },
  { name: "/tools", hint: "List the tools the model can call" },
  { name: "/config [group|path|edit|reset|changed]", hint: "Every setting, its value, where it came from" },
  { name: "/set <key> <value>", hint: "Change a setting for this session and save it" },
  { name: "/tune [apply|on|off|ask|save]", hint: "Fit the settings to the loaded model and this machine" },
  { name: "/theme [name]", hint: `Colour theme: ${THEME_NAMES.join(", ")}` },
  { name: "/mcp", hint: "Show connected MCP servers and their tools" },
  { name: "/plan", hint: "Show the current task checklist" },
  { name: "/team [roles] [task]", hint: "Run several sub-agents with different roles on one task" },
  { name: "/security [audit|threat-model|trace|poc|harden]", hint: "STRIDE threat model, audit, taint trace, PoC, hardening" },
  { name: "/audit [--target host] [--deep] [--review]", hint: "Security audit of the attached folders" },
  { name: "/soc [alert_id|--demo]", hint: "Autonomous SOC investigation & incident response (PS9)" },
  { name: "/iam [role_name|--demo]", hint: "Autonomous Cloud IAM least-privilege mitigator (PS10)" },
  { name: "/research [--deep] [--rounds n] [--pages n] <question>", hint: "Research a question on the web, with every claim quoted from a source" },
  { name: "/range [filter]", hint: "Plant known bugs and check the scanners catch them" },
  { name: "/hack [on|off|status|soc|iam]", hint: "Hack mode: scan and read freely, posture dashboard, or SOC/IAM checks" },
  { name: "/check [path]", hint: "Parse-check a file or the whole folder" },
  { name: "/verify [command]", hint: "Run the project's own check, test or build" },
  { name: "/diff [file]", hint: "Show what changed since the last backup" },
  { name: "/undo [file]", hint: "Restore a file from its most recent backup" },
  { name: "/init", hint: "Write a NASTIK.md project brief" },
  { name: "/memory [add|forget|search] …", hint: "The notes this project remembers between sessions" },
  { name: "/skills [name]", hint: "Saved playbooks, and what one contains" },
  { name: "/learn [show|accept|decline|revert|forget]", hint: "What working here has taught the agent" },
  { name: "/soul [add|pending|accept|decline|init|forget]", hint: "Standing instructions that outlive the session" },
  { name: "/recall [index|forget|<text>]", hint: "Search what was said in past sessions" },
  { name: "/jobs [run|on|off] [name]", hint: "Upkeep that runs while the prompt is quiet" },
  { name: "/bg [id|stop|stop all]", hint: "Background commands: what is running and what it has printed" },
  { name: "/wt [id|diff id|merge id|drop id]", hint: "Isolated checkouts: what each holds, and whether to keep it" },
  { name: "/soma [rest|forget]", hint: "How the session is going, and what that is holding back" },
  { name: "/hooks", hint: "The commands your hook file runs, and when" },
  { name: "/checkpoints", hint: "Snapshots taken before each edit" },
  { name: "/rewind [id]", hint: "Put the files back as a checkpoint found them" },
  { name: "/sessions", hint: "Past sessions in this project" },
  { name: "/resume [id]", hint: "Load a past session and carry on writing to it" },
  { name: "/save", hint: "Save the current provider, model and mode as defaults" },
  { name: "/context", hint: "Where the context window is going, and how to spend less" },
  { name: "/cost", hint: "Tokens used this session and the estimated dollar cost" },
  { name: "/lean [on|off]", hint: "Offer the model a smaller tool set to save tokens" },
  { name: "/screen [on|off]", hint: "Pinned header and status bar, or plain scrolling output" },
  { name: "/scroll [up|down|top|end]", hint: "Move the transcript view without the keyboard" },
  { name: "/keys", hint: "The keys this shell handles itself" },
  { name: "/vim [on|off]", hint: "Vim-style normal and insert modes for the prompt" },
  { name: "/think [on|off]", hint: "Show or hide the model's reasoning as it streams" },
  { name: "/clear", hint: "Clear the conversation and start fresh" },
  { name: "/compact [all]", hint: "Summarise the conversation to free up context" },
  { name: "/exit", hint: "Leave Super Nastik" },
];

// The keys the shell handles before the line editor sees them, kept as data so
// /keys, the reading-mode legend and the README cannot drift apart.
export const KEY_HELP = [
  { keys: "PageUp", what: "Read back through this session inside the app" },
  { keys: "Mouse wheel", what: "Scroll the transcript while the pinned screen is on" },
  { keys: "PgUp / PgDn", what: "Move a page while reading; k and j move one line" },
  { keys: "Home / End", what: "Jump to the top of the buffer, or back to the live tail" },
  { keys: "q / Esc", what: "Leave the reading mode" },
  { keys: "Ctrl+R", what: "Search the lines you typed earlier this session" },
  { keys: "Ctrl+K", what: "Open the command palette and type to narrow it" },
  { keys: "Ctrl+T", what: "Open the file list and put the one you pick on the line" },
  { keys: "@", what: "At the start of a word, offer the files and complete the path" },
  { keys: "Right / Ctrl+F", what: "Take the faint guess at the rest of the line" },
  { keys: "Alt+Enter", what: "Keep this line and start another; Enter sends them all" },
  { keys: "Backspace", what: "On an empty line, take the last held line back to edit" },
  { keys: "Shift+Tab", what: `Cycle the permission mode: ${MODES.join(" ")}` },
  { keys: "Ctrl+L", what: "Clear the screen and repaint the transcript" },
  { keys: "Esc", what: "Stop the model after the step it is on; with lines held, clear the draft" },
  { keys: "Ctrl+C", what: "Throw away a held draft; interrupt a turn; twice at an idle prompt exits" },
  { keys: "Esc (vim on)", what: "Enter vim normal mode; i, a, o return to insert" },
  { keys: "Tab", what: "Complete a command name or a path" },
  { keys: "Up / Down", what: "Walk back through what you typed" },
];

// Newest first, duplicates removed, an empty query matching everything: what a
// reverse history search means in practice. Exported so it can be checked without
// a terminal.
export function historyMatches(history, query) {
  const needle = String(query ?? "").trim().toLowerCase();
  const seen = new Set();
  const found = [];
  for (const entry of history || []) {
    const line = String(entry ?? "").trim();
    if (!line || seen.has(line)) continue;
    if (needle && !line.toLowerCase().includes(needle)) continue;
    seen.add(line);
    found.push(line);
  }
  return found;
}

const HELP_GROUPS = [
  { title: "session", items: COMMANDS.filter((c) => ["/help", "/about", "/status", "/clear", "/compact", "/sessions", "/resume", "/exit"].some((n) => c.name.startsWith(n))) },
  { title: "model", items: COMMANDS.filter((c) => ["/model", "/models", "/provider", "/mode", "/save"].some((n) => c.name.startsWith(n))) },
  { title: "folders", items: COMMANDS.filter((c) => ["/add", "/drop", "/roots", "/init"].some((n) => c.name.startsWith(n))) },
  { title: "work", items: COMMANDS.filter((c) => ["/tools", "/mcp", "/plan", "/bg", "/wt", "/security", "/audit", "/soc", "/iam", "/range", "/hack", "/research", "/check", "/verify", "/diff", "/undo"].some((n) => c.name.startsWith(n))) },
  { title: "memory", items: COMMANDS.filter((c) => ["/memory", "/skills", "/hooks", "/checkpoints", "/rewind"].some((n) => c.name.startsWith(n))) },
  { title: "learning", items: COMMANDS.filter((c) => ["/learn", "/soul", "/recall", "/jobs", "/soma"].some((n) => c.name.startsWith(n))) },
  { title: "context", items: COMMANDS.filter((c) => ["/context", "/cost", "/lean", "/screen", "/scroll", "/keys", "/vim", "/think"].some((n) => c.name.startsWith(n))) },
  { title: "settings", items: COMMANDS.filter((c) => ["/config", "/set", "/tune", "/theme"].some((n) => c.name.startsWith(n))) },
];

export async function startRepl({ config, workspace, oneShot = null }) {
  const io = {};
  const agent = new Agent({ config, workspace, io });
  agent.projectContext = await readProjectContext(workspace, config);

  // Past sessions live beside the project, so a conversation can be picked up with
  // /resume tomorrow. The store is made before the first turn and written to after
  // each one; a folder it cannot write to turns history off rather than failing.
  const sessions = await createSessionStore({ workspace, config });
  sessions.begin({});
  for (const problem of sessions.problems.splice(0)) ui.notice(problem);
  const recordSession = () => sessions.record({
    messages: agent.messages,
    usage: agent.usage,
    mode: config.mode,
    model: config.model,
    provider: agent.provider.kind,
  }).catch(() => {});

  // The four parts of the agent that outlive a single turn: what the project has taught
  // it, the standing instructions it is asked to keep, the search over what was said
  // before, and the readings that say how this session is going. Each one lives in a
  // folder under the project's state directory and turns itself off rather than failing
  // when that folder cannot be written.
  //
  // The switch that disables one is read here rather than inside it: none of these modules
  // consults a setting of its own, so a session with learn off should not even open the
  // folder. attach() hands them to the agent and invalidates the prompt, because standing
  // instructions and what has been learned are both part of what the model is told.
  const learning = config.learn === false ? null : await createLearningStore({ workspace, config });
  const soul = config.soul === false ? null : await createSoulStore({ workspace, config });
  const recall = config.recall === false ? null : await createRecallStore({ workspace, config });
  const soma = somaAllowedBy(config) ? await createSoma({ workspace, config }) : null;
  agent.attach({ learning, soul, recall, soma });
  for (const store of [learning, soul, recall, soma]) {
    for (const problem of store?.problems || []) ui.notice(problem);
  }

  // The theme is cosmetic but it has to be in force before the first line is drawn,
  // and it is a plain config key like any other, so it is applied here rather than
  // being read from the environment a second time.
  setTheme(config.theme || process.env.SUPER_NASTIK_THEME || "nastik");

  const health = await agent.provider.health();
  await agent.resolveToolMode();

  // Connect any configured MCP servers before the first turn, so their tools are
  // part of the tool set the model is told about and part of the token figures the
  // status bar reports. A server that fails to start is noted and skipped, never
  // fatal. Registration mutates the shared tool registry, so activeToolNames()
  // picks the new tools up automatically.
  let mcp = { clients: [], notes: [], stop() {} };
  if (Object.keys(config.mcpServers || {}).length) {
    const spin = ui.spinner("connecting MCP servers");
    try {
      mcp = await connectMcpServers(config.mcpServers, { register: registerTool });
    } catch { /* individual failures are captured in notes */ }
    spin.stop?.();
    for (const note of mcp.notes) {
      if (note.ok) ui.notice(`MCP ${note.name}: connected, ${note.count} tool${note.count === 1 ? "" : "s"}.`);
      else ui.warn(`MCP ${note.name} did not connect: ${note.error}`);
    }
    agent.systemPrompt = ""; // rebuilt below so the new tools are described
  }

  if (oneShot) {
    if (!health.ok) { ui.error(health.detail); return 1; }
    await agent.send(oneShot);
    await recordSession();
    await sessions.flush().catch(() => {});
    // One command, then out: the readings this run produced are worth carrying to the next
    // one, but there is no quiet moment here to do background work in, so none is started.
    await soma?.save().catch(() => {});
    mcp.stop();
    unregisterTools({ group: "mcp" });
    return 0;
  }

  const screen = createScreen({ config });

  // A bounded copy of the transcript, so the session can be scrolled from inside
  // the app. Output is teed into it as it is printed; while the viewer holds the
  // region, the sink returns true and absorbs the write instead, and the deferred
  // lines appear the moment the view returns to live.
  const history = createScrollback();
  const viewer = createViewer({
    screen,
    history,
    onEnter: () => { releaseKeys = captureKeys(); },
    onExit: () => { releaseKeys(); refreshPrompt(); rl?.prompt(true); },
    onChange: () => drawStatus(),
  });
  ui.setSink((text) => { history.push(text); return viewer.active; });

  // Build the system prompt now, not on the first turn. It is the largest fixed
  // cost in the window, so measuring it up front is what makes the status bar,
  // /status and /context agree from the first frame instead of reporting zero.
  const measure = async () => { try { await agent.buildSystem(); } catch { /* reported by /context */ } };
  await measure();

  const chrome = screen.available && screen.start();

  // The header carries what the banner used to say, permanently, so the facts are
  // still on screen after an hour of scrolling. Rebuilt from current state rather
  // than set once, so /model, /mode, /add and /drop are reflected immediately —
  // a header still naming the previous model is worse than no header.
  const drawHeader = () => {
    screen.setHeader(headerSegments({
      name: PRODUCT.name || "Super Nastik",
      version: PRODUCT.version || "1.0.0",
      model: config.model,
      provider: agent.provider.label,
      roots: workspace.roots,
      tools: agent.activeToolNames().length,
    }, screen.columns));
  };
  drawHeader();

  if (chrome) {
    ui.wordmark({ version: PRODUCT.version || "1.0.0" });
    ui.notice(`${PRODUCT.name} is ready. /help for commands, /context for token use, Ctrl+C twice to exit.`);
  } else {
    ui.banner({
      version: PRODUCT.version || "1.0.0",
      model: config.model,
      provider: agent.provider.label,
      roots: workspace.roots,
      mode: config.mode,
      tools: agent.activeToolNames().length,
      theme: activeTheme().name,
      numCtx: config.numCtx,
    });
  }

  if (!health.ok) ui.warn(health.detail);
  else if (!agent.nativeTools) ui.notice(`${config.model} does not report native tool calling; using the text tool protocol.`);
  for (const problem of workspace.problems || []) ui.warn(problem);
  // A setting given through the environment that could not be read is worth one line:
  // silently ignoring it is how someone spends an afternoon wondering why their
  // variable does nothing.
  for (const problem of config.envProblems || []) ui.warn(problem);

  // Fit the agent to the model that is actually loaded. Only "on" changes anything;
  // "ask" says what would fit and waits to be asked, which is the whole point.
  if (config.autoTune !== "off" && health.ok) {
    await announceTuning({ agent, config, measure, drawStatus: () => {} });
    drawHeader();
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
    completer: (line) => complete(line, workspace),
    historySize: Number(config.historyLimit) || 500,
    prompt: ui.promptPrefix({ mode: config.mode }),
  });

  // Hold the input until the read loop below is attached. When stdin is a pipe or a
  // here-document rather than a terminal, every line arrives at once, and anything
  // delivered while the next await is pending would be dropped on the floor.
  rl.pause();

  await loadHistory(rl, config);

  // The prompt line's own state: the lines Alt+Enter is holding, the pastes held aside,
  // and the guess at the rest of the line. The history is handed over as a function
  // because readline rewrites its list in place, and a copy would be stale within a turn.
  const composer = createComposer({ history: () => rl.history || [], commands: COMMANDS });
  if (rl.terminal) ui.out.transient(PASTE_ON); // ask the terminal to bracket pasted text

  let busy = false;
  let interrupts = 0;
  let closing = false;
  let phase = "";
  let started = 0;
  let spin = 0;          // which spinner frame the status bar is showing
  let tokensAtTurn = 0;  // completion tokens when this turn began, for the rate
  let lastAt = Date.now(); // when the prompt was last used, so the background knows it is quiet

  // Vim mode for the prompt editor, off unless the config asks for it. `vim.mode` is
  // "insert" (ordinary readline) or "normal" (the reducer in vim.js drives edits while
  // readline's key handler is muted). See the keypress handler below for the wiring.
  let vim = createVim();
  let vimRelease = null;

  // The status bar: mode and model on the left, what the window and the turn are
  // costing on the right. While the transcript is being read back, the left side
  // becomes the reading position and the keys that leave it — a mode with no way
  // out is worse than no mode at all. Gated on the screen's own live state, not on
  // how the session started, so /screen on and /screen off take effect at once.
  const drawStatus = () => {
    if (!screen.enabled) return;
    const elapsed = busy ? Date.now() - started : 0;
    screen.setStatus(statusSegments({
      overlay: palette ? palette.ui.hint({ columns: screen.columns || 80 })
        : search ? searchHint()
          : viewer.active ? viewer.hint()
            : composer.pasting ? `${t.accent2(`${glyph.arrow} paste`)} ${t.muted("reading it in one piece")}`
              : composer.drafting ? composer.hint({ columns: screen.columns || 80 })
                : "",
      mode: config.mode,
      model: config.model,
      vimOn: Boolean(config.vim),
      vim: vim.mode,
      nativeTools: agent.nativeTools,
      thinking: Boolean(config.thinking),
      // How the session is going, in one word, and only when it is not the ordinary one:
      // a bar that says "calm" for an hour is a bar nobody reads.
      mood: soma ? soma.mood() : "",
      phase,
      spin: busy ? glyph.spinner[spin % glyph.spinner.length] : "",
      busy,
      elapsed,
      // Only the turn in flight, so the number describes what is happening now rather
      // than an average over a session that has been idle for an hour.
      rate: busy && elapsed > 500 ? ((agent.usage.completionTokens - tokensAtTurn) * 1000) / elapsed : 0,
      badge: ui.contextBadge(agent.report()),
      cost: costBadge(),
      compactions: agent.compactions || 0,
      usage: agent.usage,
    }, screen.columns));
  };

  // The dollar estimate belongs on the bar only when the model actually costs
  // money and the config has not asked to hide it — a local model would show a
  // permanent "$0.00" that says nothing.
  const costBadge = () => {
    if (config.showCost === false) return "";
    const cost = agent.cost();
    if (!cost.known || cost.usd <= 0) return "";
    return t.accent(formatCost(cost.usd));
  };

  // Both bars, from current state. Anything that changes the model, the mode or the
  // attached folders calls this, so no row is ever left describing the past.
  const drawChrome = () => { drawHeader(); drawStatus(); };

  // The live todo panel: the model's checklist, pinned under the header so a long task
  // cannot drift off the top of the screen. update_plan calls straight through to here
  // via agent.onPlanChange. When the panel grows or shrinks the scroll region moves, so
  // the transcript underneath is repainted from the scrollback to fill the gap cleanly.
  const drawPlanPanel = (plan) => {
    if (!screen.enabled) return;
    const moved = screen.setPanel(planPanelLines(plan));
    if (moved && !viewer.active) viewer.live();
    drawStatus();
  };
  agent.onPlanChange = (plan) => drawPlanPanel(plan);

  // One ticker for the whole session rather than one per turn: the elapsed time has
  // to move while a turn is in flight, and the bar has to stay right while idle. Both
  // bars are repainted, not just the status, so a header left describing the previous
  // model cannot survive longer than a quarter second whatever changed it. Repainting
  // is free when nothing changed, because the screen skips identical rows, so the
  // idle cost is a string comparison every quarter second.
  let ticker = null;
  const startTicking = () => {
    if (ticker) return;
    ticker = setInterval(() => { if (busy) spin += 1; drawChrome(); }, 250);
    if (ticker.unref) ticker.unref();
  };
  const stopTicking = () => {
    if (ticker) { clearInterval(ticker); ticker = null; }
  };

  const refreshPrompt = () => {
    rl.setPrompt(ui.promptPrefix({ mode: config.mode, busy, draft: composer.depth }));
    drawStatus();
  };

  // While something else owns the keyboard — the reading mode, the history search,
  // the approval prompt — the line editor must not act on the same keys, or "j"
  // ends up typed into a prompt nobody can see. Readline's key handler is swapped
  // for a no-op rather than its listener removed, because the order of listeners on
  // stdin is not ours to control and a removed one cannot be put back in place.
  let savedKeyHandler = null;
  let releaseKeys = () => {};
  const captureKeys = () => {
    if (!rl.terminal || typeof rl._ttyWrite !== "function" || savedKeyHandler) return () => {};
    savedKeyHandler = rl._ttyWrite;
    rl._ttyWrite = () => {};
    return () => {
      if (!savedKeyHandler) return;
      rl._ttyWrite = savedKeyHandler;
      savedKeyHandler = null;
    };
  };

  io.confirm = (request) => askApproval(rl, request, { capture: captureKeys });

  // Ctrl+R searches the lines already typed this session, the way a shell does.
  // While it is open the line editor is muted, the status bar carries the query and
  // the match it found, and Enter puts that match on the prompt to edit or send.
  let search = null;
  const searchMatch = () => (search ? historyMatches(rl.history, search.query)[search.index] || "" : "");
  const searchHint = () => {
    const room = Math.max(16, (screen.columns || 80) - 44);
    const found = searchMatch();
    return [
      t.accent2("search"),
      search.query ? t.text(search.query) : t.faint("type to search"),
      t.faint(glyph.arrow),
      found ? t.muted(ui.truncate(found, room)) : t.warn("no match"),
      ` ${t.faint("Ctrl+R next  Enter use  Esc cancel")}`,
    ].join(" ");
  };
  const searchOpen = () => {
    if (search || busy || viewer.active || !rl.terminal) return false;
    search = { query: "", index: 0, release: captureKeys() };
    drawStatus();
    return true;
  };
  const searchClose = (accept) => {
    if (!search) return;
    const match = accept ? searchMatch() : "";
    search.release?.();
    search = null;
    // The handler is back, so readline will take these: clear the line, then type
    // the match into it as though the user had.
    if (match) { rl.write(null, { ctrl: true, name: "u" }); rl.write(match); }
    refreshPrompt();
    rl.prompt(true);
  };

  // True when the key belonged to the search and must not travel any further.
  const searchKey = (key = {}) => {
    if (!search) return false;
    const name = key.name || "";
    const sequence = key.sequence || "";
    if (name === "escape" || (key.ctrl && (name === "c" || name === "g"))) { searchClose(false); return true; }
    if (name === "return" || name === "enter") { searchClose(true); return true; }
    if (key.ctrl && name === "r") {
      search.index += 1;
      if (!searchMatch()) search.index = 0; // wrap round rather than stall on nothing
    } else if (name === "backspace") {
      search.query = search.query.slice(0, -1);
      search.index = 0;
    } else if (key.ctrl || key.meta || sequence.length !== 1 || sequence < " ") {
      return true; // swallowed: nothing else may act on it while the search is open
    } else {
      search.query += sequence;
      search.index = 0;
    }
    drawStatus();
    return true;
  };

  // The palette. Ctrl+K opens it over the commands, and the same widget is what a
  // command with nothing after it opens over its own list. While it is up it owns the
  // keyboard and the transcript region, exactly as the reading mode does; the rows come
  // from palette.js, which knows nothing about this terminal and can be tested without
  // one. Two ways of painting, because both have to work: into the pinned region when
  // the chrome is on, and as transient lines — written, then wiped — when it is off.
  let palette = null;
  const paletteFrame = () => palette.ui.frame({
    columns: screen.columns || 80,
    rows: screen.enabled ? screen.viewport : 0,
  });
  const palettePaint = () => {
    if (!palette) return;
    const frame = paletteFrame();
    if (screen.enabled) {
      const columns = screen.columns || 80;
      const above = Math.max(0, screen.viewport - frame.length);
      const behind = above ? history.view({ viewport: above, columns }).slice(-above) : [];
      screen.paintRegion([...behind, ...frame]);
    } else {
      if (palette.painted) ui.out.transient(`${CSI}${palette.painted}A`);
      for (const line of frame) ui.out.transient(`${CSI}2K${line}\n`);
      for (let extra = frame.length; extra < palette.painted; extra += 1) ui.out.transient(`${CSI}2K\n`);
      if (palette.painted > frame.length) ui.out.transient(`${CSI}${palette.painted - frame.length}A`);
      palette.painted = frame.length;
    }
    drawStatus();
  };

  // Open one. `load` is for a list that takes a moment to gather — the file walk — and
  // is applied whenever it arrives, so what was typed in the meantime still counts.
  const paletteOpen = ({ kind = "command", items = [], title = "", placeholder = "", query = "", load = null }) => {
    // No busy check here: a command that asks for a list is itself the busy turn. The
    // keys that open one check for themselves that nothing is in flight.
    if (palette || viewer.active || search || !rl.terminal) return null;
    const list = createPicker({ kind, items, title, placeholder, query, rows: 8, loading: Boolean(load) });
    palette = { ui: list, release: captureKeys(), painted: 0, resolve: null };
    const answer = new Promise((resolve) => { palette.resolve = resolve; });
    palettePaint();
    if (load) {
      Promise.resolve()
        .then(load)
        .then((rows) => { if (palette?.ui === list) { list.setItems(rows); palettePaint(); } })
        .catch(() => { if (palette?.ui === list) { list.setItems([]); palettePaint(); } });
    }
    return answer;
  };

  const paletteClose = (picked) => {
    if (!palette) return;
    const { release, painted, resolve } = palette;
    palette = null;
    release?.();
    if (screen.enabled) viewer.live();
    else if (painted) {
      ui.out.transient(`${CSI}${painted}A`);
      for (let row = 0; row < painted; row += 1) ui.out.transient(`${CSI}2K\n`);
      ui.out.transient(`${CSI}${painted}A`);
    }
    refreshPrompt();
    resolve?.(picked || null);
  };

  // True when the key belonged to the palette. Every key does, while it is open.
  const paletteKey = (key = {}) => {
    if (!palette) return false;
    const answer = palette.ui.key(key);
    if (answer.done === "pick") { paletteClose(answer.picked); return true; }
    if (answer.done === "cancel") { paletteClose(null); return true; }
    if (answer.changed) palettePaint();
    return true;
  };

  // Ctrl+K, and what happens to what it hands back: the command goes onto the prompt
  // line for the user to finish and send, because a command with arguments is worth
  // reading before it runs.
  const paletteCommands = () => {
    const answer = paletteOpen({ kind: "command", items: commandEntries(COMMANDS) });
    if (!answer) return false;
    answer.then((picked) => {
      if (picked?.value) { rl.write(null, { ctrl: true, name: "u" }); rl.write(`${picked.value} `); }
      rl.prompt(true);
    });
    return true;
  };

  // The file list, for Ctrl+T and for @path. Walked in the background so a large
  // project does not hold the keyboard while it is read.
  const paletteFiles = (query = "") => paletteOpen({
    kind: "file",
    items: [],
    query,
    load: async () => {
      const found = [];
      for await (const file of workspace.walk({ maxFiles: 4000 })) found.push(file);
      return fileEntries(found);
    },
  });

  const paletteFilesKey = () => {
    const answer = paletteFiles();
    if (!answer) return false;
    answer.then((picked) => {
      if (picked?.value) rl.write(`@${picked.value} `);
      rl.prompt(true);
    });
    return true;
  };

  // What a command gets when it is typed with nothing after it: one list, one answer.
  // Handed to handleCommand as ctx.pick, so /model, /theme, /skills and /resume can
  // offer the same widget without knowing anything about the keyboard.
  const pick = (kind, items, options = {}) => {
    const answer = paletteOpen({ kind, items, ...options });
    return answer || Promise.resolve(null);
  };

  // @path: typing an @ where a word begins opens the same file list, and the path lands
  // after the @ already on the line. Cancelling leaves the @ to be finished by hand or
  // by Tab, which is what it did before this existed.
  const mentionFiles = () => {
    const answer = paletteFiles();
    if (!answer) return false;
    answer.then((picked) => {
      if (picked?.value) rl.write(`${picked.value} `);
      rl.prompt(true);
    });
    return true;
  };

  // Ghost text: the rest of the line as it was typed before, drawn faint after the
  // cursor and stepped back over so the cursor stays where it looks. Only ever drawn
  // with the cursor at the end of the line, which is what makes erasing to the end of
  // the row safe — there is nothing of the user's after it to erase.
  let ghost = "";
  // Erasing the guess is a readline refresh rather than an erase-to-end-of-line, because
  // the cursor may have moved off the end since it was drawn and only readline knows
  // where the line now is. Refreshing repaints the row and clears what was below it.
  const wipeGhost = () => {
    if (!ghost) return;
    ghost = "";
    if (typeof rl._refreshLine === "function") rl._refreshLine();
  };
  const drawGhost = () => {
    if (!rl.terminal || busy || palette || search || viewer.active || composer.pasting) { ghost = ""; return; }
    if (config.ghost === false || vim.mode === "normal") { wipeGhost(); return; }
    const next = rl.cursor === rl.line.length ? composer.ghost(rl.line, rl.cursor) : "";
    const columns = screen.columns || process.stdout.columns || 80;
    const room = columns - width(typeof rl.getPrompt === "function" ? rl.getPrompt() : "") - width(rl.line) - 1;
    if (!next || width(next) > room) { wipeGhost(); return; }
    // Redrawn on every keystroke rather than only when it changes: readline repaints the
    // row for its own reasons, and a guess that is already right costs a dozen bytes.
    ghost = next;
    ui.out.transient(`${CSI}K${t.faint(next)}${CSI}${width(next)}D`);
  };

  // Alt+Enter holds this line and starts another. The row readline drew is wiped and the
  // held line written into the transcript in its place, so a draft several lines long
  // reads as the message it is about to become instead of scrolling away a row at a time.
  const holdLine = () => {
    const line = rl.line;
    const held = composer.hold(line);
    if (!held.ok) { ui.out.blank(); ui.warn(held.error); refreshPrompt(); rl.prompt(true); return; }
    ghost = "";
    rl.line = "";
    rl.cursor = 0;
    if (rl.terminal) ui.out.transient(`\r${CSI}2K`);
    ui.out.line(`  ${t.faint(`${held.depth}${glyph.arrow}`)} ${t.muted(line)}`);
    refreshPrompt();
    rl.prompt(true);
  };

  // Backspace on an empty line takes the last held line back, so a line held by mistake
  // is not a draft that has to be sent or thrown away. The take-back is noted, because a
  // transcript that still shows the row as held would be describing something untrue.
  const unholdLine = () => {
    const back = composer.unhold();
    if (!back.ok) return false;
    if (rl.terminal) ui.out.transient(`\r${CSI}2K`);
    ui.out.line(`  ${t.faint(`${glyph.arrow} took that line back`)}`);
    refreshPrompt();
    rl.write(back.line);
    return true;
  };

  const discardDraft = () => {
    const had = composer.discard();
    if (!had) return false;
    ui.out.blank();
    ui.notice(`Draft cleared — ${had} line${had === 1 ? "" : "s"} thrown away.`);
    refreshPrompt();
    rl.prompt(true);
    return true;
  };

  // Bracketed paste. The terminal wraps pasted text in two markers, and between them
  // nothing is a keystroke: a newline is a newline rather than Enter, which is the whole
  // reason to ask for the markers. The line editor is muted for the duration so the
  // characters arrive once, here, rather than twice.
  let pasteRelease = null;
  let pasteTimer = null;
  const pasteBegin = () => {
    ghost = "";
    // Readline before Node 22 does not know these markers by name and types the sequence
    // into the line. It ran before this listener did, so take it back out again.
    if (rl.line && rl.line.includes(PASTE_START)) {
      rl.line = rl.line.split(PASTE_START).join("");
      rl.cursor = Math.min(rl.cursor, rl.line.length);
    }
    composer.pasteBegin();
    pasteRelease = captureKeys();
    pasteWait();
    drawStatus();
  };

  // A paste whose closing marker never arrives must not leave the keyboard muted, so the
  // gap between characters is watched and a long enough one ends the paste by itself.
  const pasteWait = () => {
    if (pasteTimer) clearTimeout(pasteTimer);
    pasteTimer = setTimeout(() => { pasteTimer = null; if (composer.pasting) pasteFinish(); }, PASTE_IDLE_MS);
    if (pasteTimer.unref) pasteTimer.unref();
  };

  const pasteFeed = (key) => { composer.pasteFeed(key); pasteWait(); };

  const pasteFinish = () => {
    if (pasteTimer) { clearTimeout(pasteTimer); pasteTimer = null; }
    const done = composer.pasteEnd();
    pasteRelease?.();
    pasteRelease = null;
    const body = done.text;
    if (!body) { drawStatus(); rl.prompt(true); return; }
    // Whatever owns the keyboard gets the paste: a list gets it as a query, the history
    // search gets it as a search, and the prompt line gets it as text.
    if (palette) { palette.ui.setQuery(`${palette.ui.query}${body.split("\n")[0]}`); palettePaint(); return; }
    if (search) { search.query += body.split("\n")[0]; search.index = 0; drawStatus(); return; }
    const stashed = composer.stashPaste(body);
    if (!stashed.stashed) { rl.write(body); drawStatus(); return; }
    rl.write(stashed.token);
    ui.out.blank();
    ui.notice(`Pasted ${done.summary.label}, held as ${stashed.token} — it is sent in full.`);
    refreshPrompt();
    rl.prompt(true);
  };

  // Mouse: with the pinned screen up, the terminal reports the wheel as an SGR
  // sequence, but the line reader hands it back one character at a time. Collect the
  // run that begins at the "[<" introducer and ends at its M, keeping every character
  // of it away from the prompt, then read the wheel direction out of the whole. A run
  // that never terminates is abandoned after a few characters, so a stray escape can
  // never wedge the collector or eat the keys that follow.
  let mouse = null;
  let mouseRelease = null;
  const mouseAbort = () => { if (mouseRelease) { mouseRelease(); mouseRelease = null; } mouse = null; };
  const mouseKey = (key = {}) => {
    if (mouse === null) {
      if (key.code !== "[<") return false;
      mouse = "";
      mouseRelease = captureKeys();
      return true;
    }
    const seq = String(key.sequence || "");
    if (key.name === "m" || seq === "M" || seq === "m") {
      const payload = `<${mouse}${seq || "M"}`;
      mouseAbort();
      const wheel = parseMouse(payload);
      if (wheel && viewer.wheel(wheel)) drawStatus();
      return true;
    }
    mouse += seq;
    if (mouse.length > 24) mouseAbort(); // not a mouse report after all; hand the keys back
    return true;
  };

  // Keys the line editor does not use, handled before they reach it. PageUp opens
  // the reading mode; while that mode holds the region it consumes everything, so a
  // stray keystroke cannot leak into the prompt behind it.
  const onKeypress = (_char, key = {}) => {
    // Paste first, and before the mouse collector: between the two markers nothing is a
    // key, so neither the collector nor Shift+Tab nor Esc may look at pasted text.
    if (composer.pasting) {
      if (pasteMarker(key) === "end") pasteFinish();
      else pasteFeed(key);
      return;
    }
    if (pasteMarker(key) === "start") { pasteBegin(); return; }
    if (mouseKey(key)) return;
    if (searchKey(key)) return;
    if (paletteKey(key)) return;
    if (viewer.handle(key)) { drawStatus(); return; }
    if (key.name === "escape" && busy) { agent.stop(); ui.notice("Stopping after this step."); return; }
    // Alt+Enter keeps this line and starts another, so a message several lines long can
    // be typed without Enter sending the first line of it.
    if (key.meta && !key.ctrl && (key.name === "return" || key.name === "enter") && !busy) { holdLine(); return; }
    if (key.name === "backspace" && !busy && !rl.line && composer.drafting && unholdLine()) return;
    // Right, or Ctrl+F, takes the faint guess at the rest of the line. Safe to bind to
    // Right because a guess is only ever drawn with the cursor already at the end.
    if (ghost && !busy && rl.cursor === rl.line.length && (key.name === "right" || (key.ctrl && key.name === "f"))) {
      const suffix = ghost;
      ghost = "";
      rl.write(suffix);
      drawStatus();
      return;
    }
    if (key.ctrl && key.name === "r" && !busy && vim.mode !== "normal") { searchOpen(); return; }
    if (key.ctrl && key.name === "k" && !busy && vim.mode !== "normal") { paletteCommands(); return; }
    if (key.ctrl && key.name === "t" && !busy && vim.mode !== "normal") { paletteFilesKey(); return; }
    if (key.ctrl && key.name === "l") { // clear, then put the transcript back
      if (screen.clear()) viewer.live();
      else ui.out.write(`${CSI}2J${CSI}H`);
      refreshPrompt();
      rl.prompt(true);
      return;
    }
    if (key.name === "tab" && key.shift && !busy) { cycleMode(); return; }
    // An @ where a word begins offers the files, because that is the one thing an @ on
    // this prompt line ever means. Readline has already typed it, so the list only has
    // to supply what comes after it.
    if (!busy && !key.ctrl && !key.meta && vim.mode !== "normal" && composer.opens(rl.line, rl.cursor)) {
      wipeGhost();
      if (mentionFiles()) return;
    }
    // Esc with lines held throws the draft away. Ahead of the vim branch, because a mode
    // with no way out is worse than no mode, and Esc is where a user looks for the way.
    if (key.name === "escape" && composer.drafting && !busy && discardDraft()) return;
    // Vim: Esc leaves insert mode; while in normal mode every key drives the reducer
    // and readline sees nothing, because captureKeys has muted its handler.
    if (config.vim && rl.terminal && !busy) {
      if (vim.mode === "normal") { handleVimNormal(key); return; }
      if (key.name === "escape") { enterVimNormal(); return; }
    }
    drawGhost();
  };

  // Switch the prompt into vim normal mode: mute readline, step the cursor left the way
  // vim does on Esc, and repaint so the status bar shows NORMAL.
  const enterVimNormal = () => {
    if (vim.mode === "normal") return;
    vim.mode = "normal";
    if (!vimRelease) vimRelease = captureKeys();
    rl.cursor = Math.max(0, rl.cursor - 1);
    if (typeof rl._refreshLine === "function") rl._refreshLine();
    drawStatus();
  };

  const leaveVimNormal = () => {
    vim.mode = "insert";
    if (vimRelease) { vimRelease(); vimRelease = null; }
    drawStatus();
  };

  // Feed one keypress to the pure reducer, then reflect the result back into readline's
  // line buffer and cursor. A submit hands the finished line to readline through its own
  // return path so the main loop reads it exactly as if it had been typed.
  const handleVimNormal = (key) => {
    const result = vimKey({ ...vim, line: rl.line, cursor: rl.cursor }, key);
    const next = result.snap;
    vim = { mode: next.mode, register: next.register, pending: next.pending, count: next.count, awaiting: next.awaiting, lastFind: next.lastFind };
    rl.line = next.line;
    rl.cursor = Math.max(0, Math.min(next.cursor, rl.line.length));
    if (result.submit) { submitVimLine(); return; }
    if (next.mode === "insert" && vimRelease) { vimRelease(); vimRelease = null; }
    if (typeof rl._refreshLine === "function") rl._refreshLine();
    drawStatus();
  };

  const submitVimLine = () => {
    if (vimRelease) { vimRelease(); vimRelease = null; }
    vim = createVim(); // the next prompt starts in insert mode
    if (typeof rl._ttyWrite === "function") rl._ttyWrite("\r", { name: "return" });
    drawStatus();
  };

  // Shift+Tab walks the permission modes in order, which is the one setting a user
  // changes often enough to want a key for.
  const cycleMode = () => {
    const next = MODES[(MODES.indexOf(config.mode) + 1) % MODES.length];
    agent.mode = next;
    measure().then(() => { refreshPrompt(); drawChrome(); });
    ui.out.blank();
    ui.notice(`Mode: ${next}${MODE_NOTE[next] || ""}`);
    refreshPrompt();
    drawChrome();
    rl.prompt(true);
  };

  if (process.stdin.isTTY) process.stdin.on("keypress", onKeypress);

  rl.on("SIGINT", () => {
    if (palette) { paletteClose(null); return; }
    if (search) { searchClose(false); return; }
    if (viewer.active) { viewer.exit(); return; }
    if (!busy && discardDraft()) return; // a held draft is what Ctrl+C throws away first
    if (busy) {
      agent.stop();
      interrupts = 0;
      return;
    }
    interrupts += 1;
    if (interrupts >= 2) { closing = true; rl.close(); return; }
    ui.out.blank();
    ui.notice("Press Ctrl+C again to exit, or type /exit.");
    rl.prompt();
  });

  // The window changing size reflows the history, so a held view has to be redrawn
  // against the new geometry rather than left describing the old one.
  const onResize = () => { drawChrome(); viewer.refresh(); };
  if (process.stdout.isTTY) process.stdout.on("resize", onResize);

  refreshPrompt();
  drawChrome();
  drawPlanPanel(agent.plan); // paint any plan restored with the session, once search etc. exist

  // Upkeep that happens while nobody is typing: keeping the search over past sessions
  // current, looking over what this project keeps doing, and checking that project memory
  // still fits the room it is given. The runner holds no opinion about when the prompt is
  // quiet — it asks — which is why it is built here, after busy, lastAt, the prompt and the
  // overlays exist, rather than up with the stores it works on.
  //
  // The verify job is the one exception to "nothing runs unasked": it runs a command, so
  // jobs.js marks it unsafe and never starts it on a timer. Reaching it through the tool
  // object rather than a second copy of the shell plumbing means it is screened, approved
  // and truncated exactly like the verify the model calls.
  const verifyTool = tools.find((tool) => tool.name === "verify");
  const runVerify = verifyTool
    ? async ({ signal } = {}) => {
      const done = await verifyTool.run({}, { ...agent.toolContext(signal), signal });
      return { ok: Boolean(done?.ok), command: done?.data?.what || "the check" };
    }
    : null;

  const jobs = jobsAllowedBy(config)
    ? await createJobRunner({
      workspace,
      config,
      jobs: builtinJobs({
        recall,
        learning,
        soul,
        memoryReport: () => memoryReport({ workspace, config }),
        verify: runVerify,
      }),
      idle: () => (busy ? 0 : Date.now() - lastAt),
      busy: () => busy,
      onNotice: () => sayNotice(),
    })
    : null;
  for (const problem of jobs?.problems || []) ui.notice(problem);

  // What a finished job has to say waits in a queue until there is somewhere sensible to
  // put it. Printing into a streamed sentence, a held view or an open list is how a helpful
  // line becomes a corrupted screen, so a notice that arrives at a bad moment is simply
  // left where it is and drained by the read loop when the turn ends.
  const drainNotices = () => {
    const said = jobs?.notices({ clear: true }) || [];
    if (!said.length) return 0;
    ui.out.blank();
    for (const entry of said) ui.notice(`${entry.title}: ${entry.text}`);
    return said.length;
  };
  const sayNotice = () => {
    if (busy || viewer.active || palette || search || composer.drafting || composer.pasting) return;
    if (!drainNotices()) return;
    refreshPrompt();
    rl.prompt(true);
  };

  // Hooks and checkpoints are loaded here rather than on the first tool call, so a bad
  // hook file is reported while the user is still reading the banner, and a
  // session-start hook runs before anything is asked of the model.
  await agent.prepareLifecycle();
  await agent.fireHooks("session-start", { cwd: workspace.primary });

  startTicking();
  jobs?.start({}); // the timer does not hold the process open; see jobs.js start()
  rl.prompt();
  rl.resume(); // no await between here and the loop, so no line can slip past

  for await (const raw of rl) {
    // Everything Alt+Enter held, plus the line just sent, with any stashed paste put back
    // where its token sits. With nothing held and nothing stashed this is the line itself.
    ghost = "";
    const composed = composer.send(String(raw ?? ""));
    const line = composed.text.trim();
    interrupts = 0;
    if (search) searchClose(false); // a submitted line settles the search either way
    if (palette) paletteClose(null); // and closes any list that somehow survived it
    if (viewer.active) viewer.exit(); // a submitted line means the reading is over
    if (!line) { rl.prompt(); continue; }

    if (line === "/exit" || line === "/quit") { closing = true; break; }

    busy = true;
    started = Date.now();
    spin = 0;
    tokensAtTurn = agent.usage.completionTokens;
    phase = line.startsWith("!") ? "shell" : line.startsWith("/") ? "command" : "thinking";
    refreshPrompt();
    try {
      if (line.startsWith("!")) await runPassthrough(line.slice(1).trim(), workspace);
      else if (line.startsWith("/")) {
        const done = await handleCommand(line, { agent, config, workspace, rl, screen, viewer, history, measure, drawStatus: drawChrome, mcp, sessions, pick, learning, soul, recall, soma, jobs, onVim: (on) => { if (!on) leaveVimNormal(); else vim = createVim(); } });
        if (done === "exit") { closing = true; break; }
      } else {
        const expanded = await expandMentions(line, workspace);
        await agent.send(expanded, {
          onStatus: ({ round, tool }) => {
            phase = tool ? `${tool}` : round === 1 ? "thinking" : `round ${round}`;
            drawStatus();
          },
        });
        await recordSession();
      }
    } catch (error) {
      ui.out.blank();
      ui.error(error.message || String(error));
    } finally {
      busy = false;
      phase = "";
      // The turn is over, so this is the moment the background is allowed to speak and the
      // clock on "the prompt has been quiet for a while" starts again.
      lastAt = Date.now();
      drainNotices();
      refreshPrompt();
      drawChrome();
      ui.out.blank();
      rl.prompt();
    }
  }

  await saveHistory(rl, config);
  await agent.fireHooks("session-end", { cwd: workspace.primary, turns: agent.usage.turns });
  // The transcript is written one last time without the coalescing timer, so the final
  // turn of a session is on disk before the process leaves.
  await recordSession();
  await sessions.flush().catch(() => {});
  await sessions.prune().catch(() => {});
  stopTicking();
  jobs?.stop();
  // Sleep: the readings settle, what the session cost the agent is written down, and whatever
  // is worth saying about it is said once, on the way out, where it cannot interrupt anything.
  if (soma) {
    try {
      const rest = await soma.slumber({ reason: "exit" });
      for (const note of rest?.notes || []) ui.notice(note);
    } catch { /* a session must be able to end even if the readings cannot be written */ }
  }
  mcp.stop(); // shut down any MCP server processes we started
  unregisterTools({ group: "mcp" });
  // Nothing the agent started in the background outlives the session. A development server
  // left holding a port after the window closed would be the user's problem to find and kill,
  // and they never asked for it to still be there.
  const swept = await stopAllBackground();
  if (swept.stopped) {
    ui.notice(`Stopped ${swept.stopped} background ${swept.stopped === 1 ? "command" : "commands"}: ${swept.ids.join(", ")}.`);
  }
  if (swept.left.length) ui.notice(`Could not stop ${swept.left.join(", ")}; check for a stray process.`);
  // Isolated checkouts are the other way round: an empty one is tidied away without asking,
  // and one holding work is left exactly where it is and named. A worktree is not a process —
  // deleting it deletes the only copy of what was written there, and a stale folder is a far
  // cheaper mistake than an afternoon's work removed on the way out of a session.
  try {
    const trees = await sweepWorktrees();
    if (trees.removed.length) {
      ui.notice(`Removed ${trees.removed.length} empty ${trees.removed.length === 1 ? "checkout" : "checkouts"}: ${trees.removed.map((one) => one.id).join(", ")}.`);
    }
    for (const held of trees.kept) {
      ui.notice(held.unread
        ? `${held.id} is still at ${held.path}; what it holds could not be read, so it was left alone.`
        : `${held.id} still holds ${held.files} changed ${held.files === 1 ? "file" : "files"} (+${held.insertions} -${held.deletions}) on ${held.branch}. It is at ${held.path}, and git worktree list will still show it.`);
    }
    for (const one of trees.stuck) ui.notice(`${one.id} could not be removed: ${one.reason}`);
  } catch { /* a session must be able to end even if git cannot be reached */ }
  releaseKeys(); // whatever owned the keyboard, readline gets it back before we close
  pasteRelease?.();
  if (pasteTimer) clearTimeout(pasteTimer);
  if (rl.terminal) ui.out.transient(PASTE_OFF); // stop the terminal bracketing pasted text
  ui.setSink(null);
  if (process.stdin.isTTY) process.stdin.off("keypress", onKeypress);
  if (process.stdout.isTTY) process.stdout.off("resize", onResize);
  rl.close();
  screen.stop();
  if (closing) {
    ui.out.blank();
    const cost = agent.cost();
    if (agent.usage.turns > 0 && cost.known && cost.usd > 0) {
      ui.notice(`Session ended. ${agent.usage.turns} turn${agent.usage.turns === 1 ? "" : "s"}, ${ui.fmtCount(agent.usage.promptTokens + agent.usage.completionTokens)} tokens, about ${formatCost(cost.usd)} (estimate).`);
    } else {
      ui.notice("Session ended.");
    }
  }
  return 0;
}

// What the approval prompt offers. "View the whole change" only appears when there is
// more to see than the preview showed, because an option that does nothing is worse
// than no option.
export function approvalOptions({ more = false, hunks = false } = {}) {
  const list = [
    { key: "y", value: "once", label: "Approve", hint: "run this one" },
    { key: "a", value: "always", label: "Approve and stop asking", hint: "for this kind of action" },
    { key: "n", value: "deny", label: "Deny", hint: "tell the model no" },
  ];
  if (hunks) list.push({ key: "e", value: "review", label: "Review each change", hint: "accept or reject hunk by hunk" });
  if (more) list.push({ key: "v", value: "view", label: "View the whole change", hint: "then choose again" });
  return list;
}

// Turn a typed answer into a decision. Enter on its own approves, which is what the
// prompt has always done, so a script that pipes blank lines still behaves.
export function typedApproval(answer) {
  const choice = String(answer ?? "").trim().toLowerCase();
  if (choice === "a" || choice === "always") return "always";
  if (choice === "v" || choice === "view") return "view";
  if (choice === "e" || choice === "review") return "review";
  if (choice === "" || choice === "y" || choice === "yes") return "once";
  return "deny";
}

// Colour one diff entry the way the review pane shows it: additions green, deletions
// red, unchanged context faint, each prefixed with the sign the reader expects.
function paintDiffLine(entry) {
  const text = String(entry.text ?? "");
  if (entry.type === "add") return `  ${t.addLine(`+ ${text}`)}`;
  if (entry.type === "del") return `  ${t.delLine(`- ${text}`)}`;
  return `  ${t.faint(`  ${text}`)}`;
}

// The pinned todo panel's rows, styled and ready for screen.setPanel. A heading with
// the done/total count and any one-line note, then one row per step: a tick for done,
// the play glyph for the step in flight, a cross for a dropped step, a dot for what is
// still pending. Empty when there is no plan, which takes the panel away entirely.
export function planPanelLines(plan) {
  const steps = plan?.steps || [];
  if (!steps.length) return [];
  const done = steps.filter((step) => step.status === "done").length;
  const note = String(plan?.note ?? "").trim();
  const head = [
    t.accent2("plan"),
    t.faint(`${done}/${steps.length}`),
    note ? `${t.muted(glyph.dot)} ${t.faint(ui.truncate(note, 48))}` : "",
  ].filter(Boolean).join(" ");
  const rows = [head];
  steps.forEach((step, index) => {
    const number = t.faint(String(index + 1).padStart(2));
    const mark = step.status === "done" ? t.ok(glyph.check)
      : step.status === "active" ? t.accent(glyph.play)
      : step.status === "dropped" ? t.faint(glyph.cross)
      : t.faint(glyph.dot);
    const title = step.status === "active" ? t.text(step.title) : t.faint(step.title);
    rows.push(`  ${number} ${mark} ${title}`);
  });
  return rows;
}

// ─── the two bars ───────────────────────────────────────────────────────────────

// A bar is a list of things worth knowing, and the window decides how many of them
// fit. Rather than compose a string and let it be cut — which reliably loses whichever
// fact happens to sit on the end — each segment carries a weight, and ui.fitBar drops
// the cheapest until the row fits. So a 50-column window still shows the mode, the
// model and how full the context window is, and a wide one adds the provider, the
// token counts, the rate and the number of compactions.
//
// Both builders are pure and exported for the tests: a bar that quietly drops the
// wrong thing in a narrow window is a real defect, and this is where it is caught.
const RIGHT_SHARE = 0.55; // most a narrow window will spend on the numbers
const BAR_INDENT = 4;     // two columns of indent, two between the shoulders

// How wide each shoulder may be. The right side is fitted first and capped, because it
// is the side `shoulders` protects; the left then gets whatever is actually left.
function shoulderRoom(columns, share = RIGHT_SHARE) {
  const inner = Math.max(16, (Number(columns) || 80) - BAR_INDENT);
  return { inner, right: Math.max(12, Math.round(inner * share)) };
}

export function headerSegments(state = {}, columns = 80) {
  const { name = "Super Nastik", version = "", model = "", provider = "", roots = [], tools: toolCount = 0 } = state;
  // The header spends less of a narrow window on its right shoulder than the status bar
  // does: which folders are attached matters, but which model is answering matters more,
  // and a path is the one thing here that shortens gracefully.
  const room = shoulderRoom(columns, 0.3);
  const limit = Math.max(10, Math.min(28, room.right));
  const shown = (Array.isArray(roots) ? roots : []).map((root) => ui.shortPath(root, { max: limit }));
  const right = ui.fitBar(shown.map((root, index) => ({ text: t.muted(root), weight: 100 - index })), room.right, { separator: " " });
  const left = ui.fitBar([
    { text: t.headline(name), weight: 100 },
    { text: model ? `${t.muted(glyph.dot)} ${t.text(model)}` : t.text("no model"), weight: 90 },
    { text: version ? t.faint(`v${version}`) : "", weight: 45 },
    { text: t.faint(provider), weight: 40 },
    { text: toolCount ? t.faint(`${toolCount} tools`) : "", weight: 20 },
  ], Math.max(12, room.inner - width(right) - 2));
  return { left, right };
}

export function statusSegments(state = {}, columns = 80) {
  const {
    overlay = "", mode = "ask", model = "", vim: vimMode = "", vimOn = false,
    nativeTools = true, thinking = false, mood = "", phase = "", spin = "", busy = false,
    elapsed = 0, rate = 0, badge = "", cost = "", compactions = 0,
    usage = { promptTokens: 0, completionTokens: 0, turns: 0, toolCalls: 0 },
  } = state;
  // An overlay owns the whole bar. Sharing it with the token counts truncated the
  // legend mid-word in an 80-column window, and the part that got cut was the way out
  // of the mode — the one thing that must always be readable.
  if (overlay) return { left: overlay, right: "" };
  const room = shoulderRoom(columns);
  const turns = `${usage.turns} turn${usage.turns === 1 ? "" : "s"}`;
  const right = ui.fitBar([
    { text: badge, weight: 100 },
    { text: busy ? t.accent2(ui.fmtDuration(elapsed)) : t.faint(turns), weight: 90 },
    { text: cost, weight: 70 },
    { text: compactions ? t.faint(`${compactions} compacted`) : "", weight: 60 },
    { text: t.faint(`${ui.fmtCount(usage.promptTokens)}${glyph.arrow}${ui.fmtCount(usage.completionTokens)}`), weight: 50 },
    { text: busy && rate >= 1 ? t.faint(`${Math.round(rate)} tok/s`) : "", weight: 30 },
    { text: usage.toolCalls ? t.faint(`${ui.fmtCount(usage.toolCalls)} calls`) : "", weight: 20 },
  ], room.right, { separator: `  ${t.border(glyph.pipe)}  ` });
  const left = ui.fitBar([
    { text: t.tag(mode), weight: 100 },
    // The spinner belongs with the phase: a bar that reports "thinking" without moving
    // is indistinguishable from one that has stopped updating.
    { text: phase ? t.accent(`${spin || glyph.play} ${phase}`) : "", weight: 95 },
    { text: vimOn ? (vimMode === "normal" ? t.accent2("NORMAL") : t.faint("insert")) : "", weight: 80 },
    { text: t.text(model || "no model"), weight: 70 },
    { text: thinking ? t.faint("think") : "", weight: 40 },
    // Only shown once the session has actually gone somewhere. "calm" is the resting
    // state, and a bar that reports the resting state forever is a bar nobody reads,
    // so calm says nothing and everything else earns its place.
    { text: mood && mood !== "calm" ? (mood === "keen" ? t.ok(mood) : mood === "wary" ? t.faint(mood) : t.warn(mood)) : "", weight: 45 },
    { text: nativeTools ? t.faint("native tools") : t.faint("text tools"), weight: 30 },
  ], Math.max(12, room.inner - width(right) - 2));
  return { left, right };
}

// The approval prompt. Returns "once", "always" or "deny".
//
// On a real terminal the choices are a list the arrow keys move through, because a
// prompt answered by a single unlabelled keystroke is easy to get wrong when the thing
// being approved is a shell command. Where stdin is not a terminal — a piped session,
// the test suite — the typed prompt is used instead, so scripted input keeps working.
async function askApproval(rl, request, { capture = null } = {}) {
  ui.out.blank();
  const title = request.title || "Approve this action?";
  const lines = String(request.detail || "").split("\n");
  const shown = lines.slice(0, 32);
  ui.out.line(ui.box(shown.length ? shown : ["(no preview available)"], {
    title: request.kind === "exec" ? "run command" : "apply change",
  }));
  const more = lines.length > shown.length;
  if (more) ui.notice(`${lines.length - shown.length} more lines are not shown.`);
  ui.out.line(`  ${t.bold(t.text(title))}`);

  const interactive = Boolean(process.stdin.isTTY && rl.terminal && capture);
  // Per-hunk review only makes sense on a real terminal, and only when there is more
  // than one change block to accept or reject — a single block is just the plain prompt.
  const blocks = Array.isArray(request.hunks) ? changeBlocks(request.hunks) : [];
  const canReview = interactive && blocks.length > 1;
  const options = approvalOptions({ more, hunks: canReview });

  while (true) {
    let decision;
    if (interactive) {
      decision = await chooseWithKeys(options, { capture });
    } else {
      ui.out.line(`  ${options.map((option) => `${t.muted(option.key)} ${option.label.toLowerCase()}`).join("   ")}`);
      decision = typedApproval(await question(rl, `  ${t.accent(glyph.arrow)} `));
    }
    if (decision === "view") {
      ui.out.blank();
      ui.out.line(lines.map((line) => `  ${t.faint(line)}`).join("\n"));
      continue;
    }
    if (decision === "review") {
      if (!canReview) { decision = "once"; }
      else {
        const accepted = await reviewHunks(blocks, { capture });
        if (accepted === null) continue; // cancelled the review; ask again
        if (accepted.size === 0) { ui.warn("Every change was rejected; nothing will be written."); return "deny"; }
        ui.success(`Approved ${accepted.size} of ${blocks.length} change${blocks.length === 1 ? "" : "s"}.`);
        return { decision: "once", accepted };
      }
    }
    if (decision === "always") { ui.success("Approved; further actions of this kind will run without asking."); return "always"; }
    if (decision === "once") { ui.success("Approved."); return "once"; }
    ui.warn("Denied.");
    return "deny";
  }
}

// Walk the change blocks one at a time, letting the reader accept or reject each. The
// choices are the same arrow-key list the approval prompt uses, so the muscle memory
// carries over. Returns the set of accepted block indices, or null if the reader backed
// out of the review entirely (in which case the caller re-asks the top-level prompt).
async function reviewHunks(blocks, { capture }) {
  const accepted = new Set();
  const options = [
    { key: "y", value: "accept", label: "Accept this change", hint: "keep it" },
    { key: "n", value: "reject", label: "Reject this change", hint: "leave it out" },
    { key: "a", value: "accept-rest", label: "Accept all remaining", hint: "and finish" },
    { key: "d", value: "reject-rest", label: "Reject all remaining", hint: "and finish" },
    { key: "q", value: "cancel", label: "Cancel review", hint: "go back to the prompt" },
  ];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    ui.out.blank();
    ui.out.line(ui.box(block.lines.map(paintDiffLine), {
      title: `change ${index + 1} of ${blocks.length}  +${block.added} -${block.removed}`,
    }));
    const choice = await chooseWithKeys(options, { capture });
    if (choice === "cancel") return null;
    if (choice === "accept") { accepted.add(index); continue; }
    if (choice === "reject") continue;
    if (choice === "accept-rest") { for (let rest = index; rest < blocks.length; rest += 1) accepted.add(rest); break; }
    if (choice === "reject-rest") break;
  }
  return accepted;
}

// One arrow-key choice. The frame is written as transient output — moved over rather
// than scrolled — so the list never becomes part of the scrollback, and it is wiped
// before the answer is printed, leaving one honest line in the transcript.
function chooseWithKeys(options, { capture }) {
  return new Promise((resolve) => {
    let index = 0;
    const release = capture();
    const up = `${CSI}${options.length}A`;
    const draw = (first = false) => {
      if (!first) ui.out.transient(up);
      ui.out.transient(ui.choiceFrame(options, index));
    };
    const finish = (value) => {
      process.stdin.off("keypress", onKey);
      release();
      ui.out.transient(up);
      for (let row = 0; row < options.length; row += 1) ui.out.transient(`${CSI}2K\n`);
      ui.out.transient(up);
      resolve(value);
    };
    const onKey = (_char, key = {}) => {
      const name = key.name || "";
      const sequence = String(key.sequence || "").toLowerCase();
      if (key.ctrl && (name === "c" || name === "d")) { finish("deny"); return; }
      if (name === "escape") { finish("deny"); return; }
      if (name === "return" || name === "enter") { finish(options[index].value); return; }
      if (name === "up" || sequence === "k") { index = (index - 1 + options.length) % options.length; draw(); return; }
      if (name === "down" || name === "tab" || sequence === "j") { index = (index + 1) % options.length; draw(); return; }
      const shortcut = options.find((option) => option.key === sequence);
      if (shortcut) finish(shortcut.value);
    };
    draw(true);
    process.stdin.on("keypress", onKey);
  });
}

function question(rl, prompt) {
  return new Promise((resolve) => {
    const previous = rl.getPrompt();
    rl.setPrompt(prompt);
    rl.question(prompt, (answer) => { rl.setPrompt(previous); resolve(answer); });
  });
}

async function runPassthrough(command, workspace) {
  if (!command) { ui.notice("Usage: !<command>  — for example  !npm test"); return; }
  ui.out.blank();
  ui.out.line(`  ${t.faint(`$ ${command}`)}`);
  const isWindows = process.platform === "win32";
  const file = isWindows ? (process.env.ComSpec || "cmd.exe") : (process.env.SHELL || "/bin/sh");
  const args = isWindows ? ["/d", "/s", "/c", command] : ["-lc", command];
  await new Promise((resolve) => {
    // stdout and stderr are piped rather than inherited so the output goes through
    // ui.out, which is what puts it in the scrollback buffer — output written
    // straight to the terminal by a child could never be scrolled back to. stdin
    // stays inherited so a command that asks a question still works.
    const child = spawn(file, args, {
      cwd: workspace.primary,
      stdio: ["inherit", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout?.on("data", (chunk) => ui.out.write(chunk.toString()));
    child.stderr?.on("data", (chunk) => ui.out.write(chunk.toString()));
    child.on("error", (error) => { ui.error(error.message); resolve(); });
    child.on("close", (code) => {
      if (code !== 0) ui.warn(`Exited with code ${code}.`);
      resolve();
    });
  });
}

// Turn "@src/index.js" into an inline quotation of that file.
async function expandMentions(line, workspace) {
  const mentions = [...new Set([...line.matchAll(/(?:^|\s)@([^\s]+)/g)].map((match) => match[1]))];
  if (!mentions.length) return line;
  const blocks = [];
  for (const mention of mentions.slice(0, 8)) {
    const resolved = workspace.resolve(mention);
    if (!resolved.ok) { ui.warn(resolved.error); continue; }
    const stat = await workspace.stat(resolved.abs);
    if (!stat) { ui.warn(`No such path: ${mention}`); continue; }
    if (stat.isDirectory()) {
      const entries = await workspace.listDir(resolved.abs);
      blocks.push(`--- ${resolved.rel}/ ---\n${entries.map((entry) => (entry.isDir ? `${entry.name}/` : entry.name)).join("\n")}`);
      continue;
    }
    if (stat.size > 200_000) { ui.warn(`${mention} is too large to inline; ask the agent to read it instead.`); continue; }
    const body = await workspace.readFile(resolved.abs).catch(() => "");
    blocks.push(`--- ${resolved.rel} ---\n${body}`);
    ui.notice(`Attached ${resolved.rel} (${ui.fmtBytes(stat.size)})`);
  }
  return blocks.length ? `${line}\n\n${blocks.join("\n\n")}` : line;
}

// The live audit run. Prints each decision as it happens, because a security tool
// that only shows a verdict is a security tool you cannot check.
//
// `authorize` and `printReport` exist for front ends that are not a terminal. A window has no
// readline to type a hostname into, and it would rather draw the findings itself than show a
// table already laid out in columns. What it cannot do is decide whether the typed text
// authorizes the probe: that comparison stays here, so there is exactly one place in the
// product where a live target becomes allowed, whichever face the user is looking at.
export async function runAudit(flags, { workspace, config, rl, agent = null, authorize = null, printReport = true }) {
  if (flags.target) {
    ui.out.blank();
    ui.warn(`Probing ${flags.target} sends real requests to a real host.`);
    ui.out.line(`  ${t.muted("Only continue if you own it or have written permission to test it.")}`);
    let typed = "";
    if (authorize) typed = await authorize({ target: flags.target });
    else if (rl) typed = await question(rl, `  ${t.text(`Type the hostname to authorize it: `)}`);
    if (String(typed ?? "").trim().toLowerCase() !== flags.target.toLowerCase()) {
      ui.notice("Authorization did not match, so the audit will only read the code.");
      flags = { ...flags, target: "" };
    }
  }

  ui.heading(flags.target ? `audit ${flags.target}` : "audit");
  const started = Date.now();
  // Whether the model reads the flagged lines. Hack mode says yes unless the user said otherwise,
  // because the whole point of that mode is a report somebody can act on; every other mode waits
  // to be asked, since a review costs one model call per file.
  const wantsReview = flags.review === null ? config.mode === "hack" : Boolean(flags.review);
  const canReview = wantsReview && Boolean(agent?.consult);
  if (wantsReview && !canReview) {
    ui.warn("No model is attached to this session, so the audit can only report pattern matches.");
  }
  const controller = new AuditController({
    workspace,
    config,
    model: canReview ? config.model : "",
    // The model is reached through the agent, so the review's tokens land in this session's
    // total and the call goes out with the same provider, key and timeout as everything else.
    ask: canReview
      ? ({ system, user, signal }) => agent.consult({ system, user, signal })
      : null,
    onStep(event) {
      if (event.phase === "decide") {
        ui.out.line(`  ${t.accent(glyph.arrow)} ${t.text(event.probe.title)} ${t.faint(`(${event.probe.phase}, cost ${event.probe.weight})`)}`);
      } else if (event.phase === "review") {
        ui.out.line(`    ${t.faint(`${glyph.arrow} reading ${event.window} (${event.leads} lead${event.leads === 1 ? "" : "s"})`)}`);
      } else {
        const mark = event.count ? t.warn(glyph.warn) : t.ok(glyph.check);
        ui.out.line(`    ${mark} ${t.muted(event.note || "done")}`);
      }
    },
    onError({ probe, message }) {
      ui.out.line(`    ${t.err(glyph.cross)} ${t.muted(`${probe.id}: ${message}`)}`);
    },
  });

  try {
    await controller.run({ target: flags.target || null, deep: flags.deep, review: canReview });
  } catch (err) {
    ui.error(`The audit stopped: ${err.message}`);
    return null;
  }

  const profile = threatProfile(flags.threatModel);
  const report = controller.report({ minSeverity: flags.minSeverity, maxFindings: 200 });
  report.threatModel = profile;
  report.findings = prioritizeFindings(report.findings, profile);
  const baseline = await loadBaseline(workspace);
  report.baseline = compareSnapshots(baseline.findings, report.findings);
  if (flags.baseline === "save") {
    const savedBaseline = await saveBaseline(workspace, report.findings);
    report.baseline.savedAt = savedBaseline.updatedAt;
  }
  if (printReport) {
    ui.out.blank();
    for (const outLine of renderReport(report, { limit: ui.termWidth() })) ui.out.line(outLine);
  }

  if (flags.save) {
    const resolved = workspace.resolve(flags.save);
    if (!resolved.ok) ui.warn(resolved.error);
    else {
      const text = markdownReport(controller.report({ minSeverity: "info", maxFindings: 1000 }), { target: flags.target });
      await workspace.writeFile(resolved.abs, text);
      ui.success(`Report written to ${resolved.rel}`);
    }
  }
  ui.out.line(`  ${t.faint(`finished in ${ui.fmtDuration(Date.now() - started)}`)}`);
  ui.out.blank();
  // The target travels with the report, and it is the *effective* one: an authorization that did
  // not match has already emptied it above. A caller that drew "probed example.com" from the flags
  // it passed in would be captioning a code-only run with a hostname nobody was allowed to touch.
  return { ...report, target: flags.target, probed: Boolean(flags.target) };
}

// /range: the audit auditing itself. Every other security command reports on the user's code;
// this one reports on the detectors, by planting a weakness it already knows the answer to and
// seeing whether the scanner says so. It reads a few of the project's own files to plant into,
// copies them in memory, and writes nothing — so it needs no approval and no target.
//
// The range and the drill are returned together, and `printResult` turns the text off, because a
// front end that draws its own scoreboard still has to be scoring the same run this one prints.
export async function runRangeCommand(argument, { workspace, printResult = true } = {}) {
  const only = String(argument || "").trim();
  const started = Date.now();
  if (printResult) ui.heading(only ? `range ${only}` : "range");
  const result = await runRange({ only });
  if (!result.total) {
    if (printResult) ui.warn(`No specimen matches "${only}". The range holds ${RANGE_SIZE} — run /range on its own to see them all.`);
    return { ...result, only, drill: null };
  }
  if (printResult) for (const outLine of renderRange(result)) ui.out.line(outLine);

  // Plant into real code as well, so the proof is not confined to synthetic specimens.
  let drill = null;
  if (workspace) {
    const files = [];
    for await (const entry of workspace.walk({ maxFiles: 400, filter: (rel) => /\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(rel) })) {
      if (entry.size > 256 * 1024) continue;
      const content = await fs.readFile(entry.abs, "utf8").catch(() => null);
      if (content) files.push({ abs: entry.abs, rel: entry.rel, content });
      if (files.length >= 3) break;
    }
    drill = await runDrill(files, { only });
    if (printResult) {
      ui.out.blank();
      for (const outLine of renderDrill(drill)) ui.out.line(outLine);
    }
  }

  const took = Date.now() - started;
  if (printResult) {
    ui.out.line(`  ${t.faint(`finished in ${ui.fmtDuration(took)}`)}`);
    ui.out.blank();
  }
  return { ...result, only, drill, took };
}

// /audit takes flags rather than positional arguments, because a live target has to
// be asked for by name and never inferred.
export function parseAuditFlags(argument) {
  // `review` is a tri-state on purpose: null means nobody said, so the caller may decide from the
  // mode (hack mode reviews by default), while true and false are the user overruling that.
  const out = { target: "", deep: false, minSeverity: "low", save: "", review: null, threatModel: "general", baseline: "compare" };
  const parts = String(argument || "").trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === "--deep") { out.deep = true; continue; }
    if (part === "--review") { out.review = true; continue; }
    if (part === "--no-review") { out.review = false; continue; }
    if (part === "--target" || part === "-t") { out.target = parts[i + 1] || ""; i += 1; continue; }
    if (part.startsWith("--target=")) { out.target = part.slice(9); continue; }
    if (part === "--save") { out.save = parts[i + 1] || "AUDIT.md"; i += 1; continue; }
    if (part.startsWith("--save=")) { out.save = part.slice(7); continue; }
    if (part === "--severity" || part === "-s") { out.minSeverity = parts[i + 1] || "low"; i += 1; continue; }
    if (part.startsWith("--severity=")) { out.minSeverity = part.slice(11); continue; }
    if (part === "--profile") { out.threatModel = parts[i + 1] || "general"; i += 1; continue; }
    if (part.startsWith("--profile=")) { out.threatModel = part.slice(10); continue; }
    if (part === "--baseline") { out.baseline = parts[i + 1] || "compare"; i += 1; continue; }
    if (part.startsWith("--baseline=")) { out.baseline = part.slice(11); continue; }
    if (part.startsWith("-")) return { ...out, error: `I do not know the flag ${part}. Use /audit [--target host] [--deep] [--review|--no-review] [--profile api|web|cli|worker|container|library] [--severity level] [--save path].` };
    return { ...out, error: `Pass a live target as --target ${part}, so authorizing a host is always deliberate.` };
  }
  if (out.minSeverity && !SEVERITY.includes(out.minSeverity)) {
    return { ...out, error: `Severity must be one of ${SEVERITY.join(", ")}.` };
  }
  if (!["general", "api", "web", "cli", "worker", "container", "library"].includes(out.threatModel)) return { ...out, error: "Profile must be general, api, web, cli, worker, container or library." };
  if (!["compare", "save"].includes(out.baseline)) return { ...out, error: "Baseline must be compare or save." };
  if (out.target) {
    try { out.target = new URL(/^https?:\/\//i.test(out.target) ? out.target : `https://${out.target}`).hostname; }
    catch { return { ...out, error: `I cannot read ${out.target} as a hostname.` }; }
  }
  return out;
}

// ─── research ───────────────────────────────────────────────────────────────────

// /research: search, fetch, read, quote, check. The trace is printed as it happens for the same
// reason the audit's is — a run that only shows its conclusion is a run you have to take on trust,
// and this one is spending the user's bandwidth on somebody else's servers to reach that conclusion.
//
// `printReport` is off for front ends that draw the sources themselves; the report comes back either
// way, so a window and a terminal are always looking at the same run. `search` and `page` are here
// so this function can be exercised without a network: pass neither and it uses the real ones.
export async function runResearchCommand(flags, { workspace, config, agent = null, printReport = true, search = null, page = null } = {}) {
  // Flags win, then the project's settings, then the built-in shape of a run. Someone who set
  // researchDepth to deep should not have to type --deep every time to get what they asked for.
  const deep = flags.deep || String(config.researchDepth || "standard") === "deep";
  const rounds = Math.max(0, flags.rounds || Number(config.researchRounds) || 0);
  const pages = Math.max(0, flags.pages || Number(config.researchPages) || 0);
  const caps = deep ? RESEARCH_DEEP_LIMITS : RESEARCH_LIMITS;
  ui.heading(deep ? "research (deep)" : "research");
  ui.out.line(`  ${t.text(flags.question)}`);
  if (!agent?.consult) {
    // No model means nobody to read the pages. Fetching them anyway would burn the network to
    // produce a report with an empty answer and every claim dropped for want of a reader.
    ui.error("No model is attached to this session, so there is nobody to read the pages. Attach a model and try again.");
    return null;
  }
  if (String(config.searchProvider || "duckduckgo").toLowerCase() === "none") {
    ui.error('Web search is switched off for this project: searchProvider is "none". /set searchProvider duckduckgo to turn it back on.');
    return null;
  }

  const passes = Math.max(1, rounds || (deep ? RESEARCH_DEEP_ROUNDS : RESEARCH_ROUNDS));
  const budget = pages || caps.fetch;
  ui.out.line(`  ${t.faint(`${passes} ${passes === 1 ? "round" : "rounds"}, up to ${caps.queries} searches each through ${config.searchProvider || "duckduckgo"}, at most ${budget} pages read`)}`);
  ui.out.blank();

  const started = Date.now();
  let report;
  try {
    report = await researchRun({
      question: flags.question,
      deep,
      rounds,
      limits: pages ? { fetch: pages } : null,
      config,
      model: config.model,
      ...(search ? { search } : {}),
      ...(page ? { page } : {}),
      ask: ({ system, user, signal }) => agent.consult({ system, user, signal }),
      // If a turn is in flight its controller is the one Ctrl+C reaches, so a cancelled turn
      // cancels the fetches too. Run from an idle prompt there is nothing to relay, and null
      // says so honestly rather than handing the run a signal that can never fire.
      signal: agent.abort?.signal || null,
      onStep(event) {
        if (event.phase === "plan") {
          if (!event.queries.length) ui.out.line(`  ${t.faint(`round ${event.round}: every query this run would make has already been made`)}`);
          else ui.out.line(`  ${t.accent(glyph.arrow)} ${t.text(`round ${event.round}`)} ${t.faint(`${event.queries.length} ${event.queries.length === 1 ? "search" : "searches"}: ${event.queries.join(" · ")}`)}`);
        } else if (event.phase === "search") {
          ui.out.line(`    ${t.faint(`${glyph.dot} ${event.query} ${glyph.arrow} ${event.count} results, ${event.fresh} new (${event.engine})`)}`);
        } else if (event.phase === "nothing") {
          ui.out.line(`    ${t.warn(glyph.warn)} ${t.muted("nothing left worth fetching this round")}`);
        } else if (event.phase === "fetch") {
          ui.out.line(`    ${t.accent(glyph.arrow)} ${t.text(`[${event.n}]`)} ${t.muted(event.host)}`);
        } else if (event.phase === "dead") {
          ui.out.line(`      ${t.err(glyph.cross)} ${t.muted(`[${event.n}] ${event.reason}`)}`);
        } else if (event.phase === "read") {
          ui.out.line(`      ${t.ok(glyph.check)} ${t.muted(`${ui.fmtCount(event.chars)} characters of text`)}`);
        } else if (event.phase === "claims") {
          const note = event.relevant === false
            ? "the page did not answer the question"
            : `${event.kept} ${event.kept === 1 ? "claim" : "claims"} quoted${event.dropped ? `, ${event.dropped} dropped for a quote that was not in the page` : ""}`;
          ui.out.line(`      ${event.kept ? t.ok(glyph.check) : t.warn(glyph.warn)} ${t.muted(note)}`);
        } else if (event.phase === "budget") {
          ui.out.line(`    ${t.warn(glyph.warn)} ${t.muted(`the ${event.limit}-page budget is spent`)}`);
        } else if (event.phase === "round") {
          ui.out.line(`  ${t.faint(`round ${event.round} done: ${event.sources} pages read, ${event.claims} claims, ${event.open} ${event.open === 1 ? "part" : "parts"} still open`)}`);
        } else if (event.phase === "write") {
          ui.out.blank();
          ui.out.line(`  ${t.faint(`writing from ${event.groups} checked ${event.groups === 1 ? "claim" : "claims"} across ${event.sources} pages`)}`);
        }
      },
    });
  } catch (err) {
    ui.error(`The research run stopped: ${err.message}`);
    return null;
  }

  if (printReport) {
    ui.out.blank();
    for (const outLine of renderResearch(report, { limit: ui.termWidth() })) ui.out.line(outLine);
  }

  if (flags.save && workspace) {
    const resolved = workspace.resolve(flags.save);
    if (!resolved.ok) ui.warn(resolved.error);
    else {
      await workspace.writeFile(resolved.abs, markdownResearch(report));
      ui.success(`Report written to ${resolved.rel}`);
    }
  }
  ui.out.line(`  ${t.faint(`finished in ${ui.fmtDuration(Date.now() - started)}`)}`);
  ui.out.blank();
  return report;
}

// /research takes its question as the rest of the line, so it reads like a question rather than
// like a shell invocation. Flags may sit either side of it; anything that is not a flag is the
// question, joined back together in the order it was typed.
export function parseResearchFlags(argument) {
  const out = { question: "", deep: false, rounds: 0, pages: 0, save: "" };
  const parts = String(argument || "").trim().split(/\s+/).filter(Boolean);
  const words = [];
  const number = (value, what) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 1) return { error: `--${what} needs a number of at least 1, not ${value ?? "nothing"}.` };
    return { value: Math.floor(parsed) };
  };
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === "--deep" || part === "-d") { out.deep = true; continue; }
    if (part === "--rounds" || part === "--pages" || part === "-r" || part === "-p") {
      const what = part === "--pages" || part === "-p" ? "pages" : "rounds";
      const got = number(parts[i + 1], what);
      if (got.error) return { ...out, error: got.error };
      out[what] = got.value;
      i += 1;
      continue;
    }
    if (part.startsWith("--rounds=") || part.startsWith("--pages=")) {
      const what = part.startsWith("--pages=") ? "pages" : "rounds";
      const got = number(part.slice(part.indexOf("=") + 1), what);
      if (got.error) return { ...out, error: got.error };
      out[what] = got.value;
      continue;
    }
    if (part === "--save") { out.save = parts[i + 1] || "RESEARCH.md"; i += 1; continue; }
    if (part.startsWith("--save=")) { out.save = part.slice(7); continue; }
    if (part.startsWith("-") && part.length > 1 && !/^-\d/.test(part)) {
      return { ...out, error: `I do not know the flag ${part}. Use /research [--deep] [--rounds n] [--pages n] [--save path] <question>.` };
    }
    words.push(part);
  }
  out.question = words.join(" ").trim();
  if (!out.question) return { ...out, error: "Ask a question: /research what changed in Node 24?" };
  if (out.pages > 30) return { ...out, error: "Thirty pages is the most one run will fetch. Ask a narrower question, or run it twice." };
  if (out.rounds > 8) return { ...out, error: "Eight rounds is the most one run will make." };
  return out;
}

// ─── fitting the agent to the model ─────────────────────────────────────────────

// Settings the system prompt is built from. Changing one of these has to throw the
// cached prompt away, or the model keeps being told about a tool set or a briefing
// length that is no longer in force.
const PROMPT_KEYS = new Set(["promptStyle", "toolGroups", "toolMode", "contextTree", "memory", "memoryBudget", "skills", "mode"]);

function tuneLine(change, config) {
  const schema = describeSetting(change.key);
  const from = formatSettingValue(schema, change.from === undefined ? config[change.key] : change.from);
  return [change.key, `${from} ${glyph.arrow} ${formatSettingValue(schema, change.to)}`, change.why];
}

// What the tuner worked out, in the order a person would ask it: what the model is,
// what this machine can hold, what would change, and what it will not touch because
// the user already decided. Returned as lines so the same report can be printed by
// /tune and checked by a test without a terminal.
export function tuningReport(plan, config = {}, { verbose = true } = {}) {
  const lines = [];
  const p = plan.profile || {};
  const fit = plan.fit || {};
  const machine = plan.machine || {};
  const say = (label, value) => lines.push(`  ${t.muted(String(label).padEnd(9))} ${t.text(value)}`);

  const about = [p.params ? `${(p.params / 1e9).toFixed(1)}B parameters` : "an unstated size",
    p.quant || "", p.tierNote || ""].filter(Boolean).join(`  ${glyph.dot}  `);
  say("model", `${t.bold(t.accent2(p.id || config.model || "unknown"))}  ${t.faint(about)}`);
  say("read from", p.source || "the model's name");
  if (verbose) {
    say("machine", `${formatBytes(machine.totalBytes || 0)} of memory, ${formatBytes(machine.freeBytes || 0)} free now, ${formatBytes(machine.budgetBytes || 0)} budgeted ${machine.where === "gpu" ? "on the card" : "for the model"}`);
    if (plan.local && fit.tokens) {
      say("window", `${fit.tokens.toLocaleString("en-US")} tokens fits, limited by ${fit.limitedBy}${p.trainedContext ? `; trained for ${p.trainedContext.toLocaleString("en-US")}` : ""}`);
      say("cache", `${formatBytes(fit.kvBytesPerToken || 0)} per token${fit.kvEstimated ? " (estimated)" : ""}, ${formatBytes((fit.kvBytesPerToken || 0) * fit.tokens)} for that window, beside ${formatBytes(fit.weightBytes || 0)} of weights`);
    } else if (p.trainedContext) {
      say("window", `${p.trainedContext.toLocaleString("en-US")} tokens, as published for this model`);
    }
    // What fits cautiously and what the session is actually running in are two different
    // figures once numCtx is unlimited, and the second one is the one the turn will use.
    if (isUnlimited(config.numCtx) && plan.window) {
      say("running", `${plan.window.toLocaleString("en-US")} tokens, because numCtx is unlimited rather than a number`);
    }
    const able = Object.entries(p.capabilities || {}).filter(([, on]) => on).map(([name]) => name);
    if (able.length) say("can", able.join(", "));
  }

  lines.push("");
  if (plan.changes.length) {
    lines.push(`  ${t.accent(glyph.bullet)} ${t.text(`${plan.changes.length} setting${plan.changes.length === 1 ? "" : "s"} would change`)}`);
    lines.push(ui.table(plan.changes.map((change) => tuneLine(change, config)), { indent: 4, wrap: 2 }));
  } else {
    lines.push(`  ${t.ok(glyph.check)} ${t.text("Nothing to change: these settings already suit this model.")}`);
  }

  if (plan.locked.length) {
    lines.push("");
    lines.push(`  ${t.faint(glyph.dot)} ${t.muted("left alone, because you chose them")}`);
    lines.push(ui.table(plan.locked.map((item) => [item.key, formatSettingValue(describeSetting(item.key), item.from),
      `${SOURCE_LABELS[item.source] || item.source}; tuning would have said ${formatSettingValue(describeSetting(item.key), item.to)}`]), { indent: 4, wrap: 2 }));
  }

  const flow = (text) => ui.wrapText(text, Math.max(24, ui.termWidth() - 6)).join("\n    ");
  for (const warning of plan.warnings) lines.push(`  ${t.warn(glyph.warn)} ${t.text(flow(warning))}`);
  for (const hint of plan.hints) lines.push(`  ${t.faint(glyph.dot)} ${t.muted(flow(hint))}`);
  return lines;
}

// Profile the loaded model and work out what would fit it. Applying is a separate
// decision on purpose: a model being loaded is not permission to rewrite settings
// the user chose, so "ask" only reports and "on" is something they turned on.
// machine is normally read from this computer; passing one in is how a test asks what
// would happen on a different machine than the one running the test.
export async function tuneSession({ agent, config, measure = null, drawStatus = null, apply = false, machine = null } = {}) {
  const profile = await describeLoadedModel({ provider: agent?.provider, config });
  const plan = tune({ profile, config, sources: config.sources, machine });
  if (agent) { agent.modelProfile = profile; agent.tuning = plan; }
  if (!apply || !plan.changes.length) return plan;
  const applied = applyTuning(config, plan.changes, config.sources);
  if (agent && applied.some((key) => PROMPT_KEYS.has(key))) agent.systemPrompt = "";
  if (applied.includes("theme")) setTheme(config.theme);
  if (measure) await measure();
  if (drawStatus) drawStatus();
  return { ...plan, applied };
}

// The short form, for startup and just after the model changes: silence when the
// settings already suit the model, one line when they do not. It never blocks on a
// question and never applies anything unless autoTune says "on" — the first thing a
// session does should not be to rewrite settings the user chose. The full report is
// one command away.
export async function announceTuning({ agent, config, measure = null, drawStatus = null, machine = null } = {}) {
  const auto = String(config.autoTune || "ask");
  if (auto === "off") return null;
  let plan;
  try {
    plan = await tuneSession({ agent, config, measure, drawStatus, machine, apply: auto === "on" });
  } catch { return null; }

  const summary = plan.changes
    .map((change) => `${change.key} ${glyph.arrow} ${formatSettingValue(describeSetting(change.key), change.to)}`)
    .join(`  ${glyph.dot}  `);

  if (plan.changes.length && auto === "on") {
    ui.success(`Fitted to ${plan.profile.id || config.model}: ${summary}`);
  } else if (plan.changes.length) {
    ui.notice(`${plan.changes.length} setting${plan.changes.length === 1 ? "" : "s"} would suit ${plan.profile.id || config.model} better: ${summary}`);
    ui.notice("/tune explains why and /tune apply accepts them; /tune off stops the offer.");
  }
  // A warning is a fact about this machine rather than a proposal, so it is worth
  // saying even when there is nothing to change. Two is enough at startup; /tune has
  // the rest.
  for (const warning of plan.warnings.slice(0, 2)) ui.warn(warning);
  return plan;
}

// Which mode /hack was turned on from, so turning it off puts the session back where it
// was rather than dropping the user into a posture they never chose. Module scope because
// handleCommand is its own function, called once per command with no state of its own.
let hackReturnMode = "";

// Exported for the tests: a command that changes the session has to repaint the
// chrome, and the only honest way to check that is to run the command.
export async function handleCommand(line, ctx) {
  const [head, ...rest] = line.slice(1).split(/\s+/);
  const argument = rest.join(" ").trim();
  const command = head.toLowerCase();
  // measure() rebuilds the system prompt so every token figure agrees; drawStatus()
  // repaints the bar at once rather than waiting for the next turn. Both are the
  // REPL's own closures, handed in so a command can keep the screen honest.
  const { agent, config, workspace, rl, screen } = ctx;
  const measure = ctx.measure || (async () => { await agent.buildSystem().catch(() => {}); });
  const drawStatus = ctx.drawStatus || (() => {});

  switch (command) {
    case "help": case "?":
      ui.out.blank();
      ui.out.line(ui.commandHelp(HELP_GROUPS));
      ui.out.blank();
      ui.out.line(`  ${t.muted("!<command>")}  run a shell command yourself`);
      ui.out.line(`  ${t.muted("@path")}       attach a file or folder listing to your message`);
      return null;

    case "about":
      ui.about({
        version: PRODUCT.version || "1.0.0",
        model: config.model,
        provider: agent.provider.label,
        theme: activeTheme().name,
        paths: config.paths || {},
        tools: agent.activeToolNames().length,
      });
      ui.out.line(ui.markdown(ABOUT));
      return null;

    case "config": case "settings": {
      const wanted = argument.trim().toLowerCase();
      const groups = settingGroups();

      // Where the files are, so a user who would rather edit JSON can. Both scopes are
      // listed whether or not they exist yet: the answer to "where does this live" must
      // not depend on whether anything has been saved.
      if (wanted === "path" || wanted === "paths" || wanted === "where") {
        const global = configFile({ scope: "global" });
        const project = configFile({ scope: "project", cwd: workspace.primary });
        ui.out.blank();
        ui.heading("config files");
        ui.out.line(ui.table([
          ["global", ui.shortPath(global, { max: 60 }), Object.keys(await readConfigFile({ scope: "global" })).length ? "in use" : "empty"],
          ["project", ui.shortPath(project, { max: 60 }), Object.keys(await readConfigFile({ scope: "project", cwd: workspace.primary })).length ? "in use" : "empty"],
        ], { head: ["scope", "file", "state"] }));
        ui.out.blank();
        ui.out.line(`  ${t.muted("A project file wins over the global one, the environment wins over both, and a flag wins over everything.")}`);
        ui.out.blank();
        return null;
      }

      if (wanted === "edit") {
        const file = configFile({ scope: "global" });
        await fs.mkdir(path.dirname(file), { recursive: true });
        if (!(await workspace.stat(file))) await fs.writeFile(file, "{}\n", "utf8");
        const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "nano");
        ui.notice(`Opening ${ui.shortPath(file)} in ${editor}. Changes apply the next time you start.`);
        await new Promise((resolve) => {
          const child = spawn(editor, [file], { stdio: "inherit", shell: process.platform === "win32" });
          child.on("error", (error) => { ui.error(`${editor} could not be started: ${error.message}`); resolve(); });
          child.on("close", () => resolve());
        });
        return null;
      }

      if (wanted === "changed" || wanted === "diff") {
        const changed = settingsSnapshot(config).filter((item) => item.source !== "default");
        ui.out.blank();
        ui.heading("settings you have changed");
        if (!changed.length) ui.notice("Nothing is changed: every setting is still the built-in default.");
        else ui.out.line(ui.table(changed.map((item) => [item.key, formatSettingValue(describeSetting(item.key), item.value),
          `was ${formatSettingValue(describeSetting(item.key), item.default)}`, item.sourceLabel]), { head: ["key", "value", "default", "from"] }));
        ui.out.blank();
        return null;
      }

      if (wanted === "reset") {
        const before = await readConfigFile({ scope: "global" });
        const keys = Object.keys(before);
        if (!keys.length) { ui.notice("The global config file is already empty."); return null; }
        ui.warn(`This clears ${keys.length} saved setting${keys.length === 1 ? "" : "s"}: ${keys.join(", ")}.`);
        const answer = await question(rl, `  ${t.accent(glyph.arrow)} clear ${ui.shortPath(configFile({ scope: "global" }))}? ${t.muted("[y/N]")} `);
        if (!/^y(es)?$/i.test(String(answer).trim())) { ui.notice("Left as it was."); return null; }
        const done = await resetConfig({ scope: "global" });
        ui.success(`Cleared ${done.cleared.length} setting${done.cleared.length === 1 ? "" : "s"} from ${ui.shortPath(done.file)}. This session keeps its current values until you restart.`);
        return null;
      }

      if (wanted && !groups.includes(wanted)) {
        ui.warn(`There is no settings group called ${wanted}. The groups are: ${groups.join(", ")}.`);
        ui.notice("/config path, /config changed, /config edit and /config reset work on the files themselves.");
        return null;
      }
      const snapshot = settingsSnapshot(config);
      ui.out.blank();
      for (const group of wanted ? [wanted] : groups) {
        const items = snapshot.filter((item) => item.group === group);
        if (!items.length) continue;
        ui.heading(group);
        for (const item of items) {
          const schema = describeSetting(item.key);
          const value = formatSettingValue(schema, item.value);
          const mark = item.changed ? t.accent(glyph.bullet) : t.faint(glyph.dot);
          ui.out.line(`  ${mark} ${t.text(item.key.padEnd(18))} ${t.bold(t.accent2(value))}`);
          ui.out.line(`    ${t.faint(item.about)}`);
          const extra = [
            item.changed ? `default ${formatSettingValue(schema, item.default)}` : "",
            item.choices ? `one of ${item.choices.join(", ")}` : "",
            schema?.min !== undefined ? `${schema.min} to ${schema.max}` : "",
            // Where this value came from, and the variable that would override it. A
            // setting that will not stay changed is nearly always one being set twice.
            item.source === "default" ? "" : `from ${item.sourceLabel}`,
            item.env,
          ].filter(Boolean);
          if (extra.length) ui.out.line(`    ${t.muted(extra.join(`  ${glyph.dot}  `))}`);
        }
        ui.out.blank();
      }
      ui.out.line(`  ${t.muted("/set <key> <value>")} ${t.faint("changes one of these; --session keeps it to this run, --project to this folder, --reset puts it back.")}`);
      ui.out.blank();
      return null;
    }

    case "set": {
      const words = argument.split(/\s+/).filter(Boolean);
      const FLAGS = new Set(["--session", "--once", "--project", "--local", "--global", "--reset", "--default", "--unset"]);
      const sessionOnly = words.some((word) => word === "--session" || word === "--once");
      const toProject = words.some((word) => word === "--project" || word === "--local");
      const undo = words.some((word) => word === "--reset" || word === "--default" || word === "--unset");
      const parts = words.filter((word) => !FLAGS.has(word));
      const key = parts.shift();
      if (!key) {
        ui.notice("Say /set <key> <value>. Run /config to see every key and what it does.");
        return null;
      }
      const schema = describeSetting(key);
      if (!schema) {
        const near = SETTINGS.map((item) => item.key).filter((name) => name.toLowerCase().includes(key.toLowerCase()));
        ui.warn(`There is no setting called ${key}.${near.length ? ` Did you mean ${near.slice(0, 4).join(", ")}?` : " Run /config to see the list."}`);
        return null;
      }
      const scope = toProject ? "project" : "global";

      // Putting a setting back is its own request. The value returns to the built-in
      // default now, and the key is deleted from the file rather than written as the
      // default, so a later change to that default is inherited instead of frozen.
      if (undo) {
        config[schema.key] = DEFAULTS[schema.key];
        if (config.sources) config.sources[schema.key] = "default";
        if (schema.key === "theme") setTheme(config.theme);
        if (PROMPT_KEYS.has(schema.key)) agent.systemPrompt = "";
        await measure();
        drawStatus();
        let cleared = "for this session only";
        if (!sessionOnly) {
          try {
            const saved = await saveConfig({ [schema.key]: null }, { scope, cwd: workspace.primary });
            cleared = `removed from ${ui.shortPath(saved.file)}`;
          } catch (error) { cleared = `not saved: ${error.message}`; }
        }
        ui.success(`${schema.key} is back to ${formatSettingValue(schema, DEFAULTS[schema.key])} ${t.faint(`(${cleared})`)}`);
        return null;
      }

      const raw = parts.join(" ");
      if (!raw && schema.type !== "list" && schema.type !== "object" && schema.type !== "string") {
        const row = settingsSnapshot(config).find((item) => item.key === schema.key);
        ui.out.line(ui.keyValue({
          [schema.key]: formatSettingValue(schema, config[schema.key]),
          about: schema.about,
          from: row?.sourceLabel || "built in",
          environment: row?.env || envNameFor(schema.key),
        }));
        return null;
      }
      const parsed = coerceSetting(schema.key, raw);
      if (!parsed.ok) { ui.warn(parsed.error); return null; }
      config[schema.key] = parsed.value;
      if (config.sources) config.sources[schema.key] = sessionOnly ? "session" : scope;
      if (schema.key === "theme") setTheme(parsed.value);
      // The system prompt is the one thing that is built once and cached, so a setting
      // it was built from has to invalidate it. Everything else is read from this same
      // config object on the next turn — the provider, the tool set and the context
      // budget all hold a reference to it — so mutating it here is the whole of "apply
      // now".
      if (PROMPT_KEYS.has(schema.key)) agent.systemPrompt = "";
      await measure();
      drawStatus();
      let note = "for this session only";
      if (!sessionOnly) {
        try {
          const saved = await saveConfig({ [schema.key]: parsed.value }, { scope, cwd: workspace.primary });
          note = `saved to ${ui.shortPath(saved.file)}`;
        } catch (error) {
          note = `not saved: ${error.message}`;
        }
      }
      ui.success(`${schema.key} is now ${formatSettingValue(schema, parsed.value)} ${t.faint(`(${note})`)}`);
      return null;
    }

    case "tune": {
      // The same scope flags /set takes, for the same reason: a decision about this
      // run should not have to be written to a file to be tried out.
      const TUNE_FLAGS = new Set(["--session", "--once", "--project", "--local", "--global"]);
      const words = argument.split(/\s+/).filter(Boolean);
      const sessionOnly = words.some((word) => word === "--session" || word === "--once");
      const scope = words.some((word) => word === "--project" || word === "--local") ? "project" : "global";
      const verb = (words.find((word) => !TUNE_FLAGS.has(word)) || "").toLowerCase();

      // The three answers to "what should happen when a model loads", set like any
      // other setting so they are saved and shown in /config beside the rest.
      if (verb === "on" || verb === "off" || verb === "ask") {
        config.autoTune = verb;
        if (config.sources) config.sources.autoTune = sessionOnly ? "session" : scope;
        let note = "for this session only";
        if (!sessionOnly) {
          try {
            const saved = await saveConfig({ autoTune: verb }, { scope, cwd: workspace.primary });
            note = `saved to ${ui.shortPath(saved.file)}`;
          } catch (error) { note = `not saved: ${error.message}`; }
        }
        const said = verb === "on" ? "Settings will be fitted to each model as it loads."
          : verb === "off" ? "Models will load with your settings exactly as they are."
            : "You will be shown what would fit each model, and nothing will change until you run /tune apply.";
        ui.success(`autoTune is now ${verb} ${t.faint(`(${note})`)}`);
        ui.notice(said);
        return null;
      }

      if (verb && !["apply", "save", "show", "again", "refresh"].includes(verb)) {
        ui.warn("Use /tune to see what would fit this model, /tune apply to accept it, /tune save to keep it, or /tune on, off or ask.");
        return null;
      }

      const spin = ui.spinner("reading the model");
      let plan;
      try {
        plan = await tuneSession({ agent, config, measure, drawStatus, machine: ctx.machine || null, apply: verb === "apply" || verb === "save" });
      } finally {
        spin.stop?.();
      }

      ui.out.blank();
      ui.heading(verb === "apply" || verb === "save" ? "tuned" : "tune");
      for (const line of tuningReport(plan, config)) ui.out.line(line);
      ui.out.blank();

      if (verb === "apply" || verb === "save") {
        if (!plan.changes.length) { ui.notice("Nothing needed changing."); return null; }
        ui.success(`Applied ${plan.changes.length} setting${plan.changes.length === 1 ? "" : "s"} to this session.`);
        if (verb === "save") {
          const patch = Object.fromEntries(plan.changes.map((change) => [change.key, change.to]));
          try {
            const saved = await saveConfig(patch, { scope, cwd: workspace.primary });
            for (const key of Object.keys(patch)) if (config.sources) config.sources[key] = scope;
            ui.success(`Saved ${Object.keys(patch).length} setting${Object.keys(patch).length === 1 ? "" : "s"} to ${ui.shortPath(saved.file)}.`);
          } catch (error) { ui.error(`Applied, but not saved: ${error.message}`); }
        } else {
          ui.notice("These last for this session. /tune save writes them to your config as well.");
        }
        return null;
      }

      if (plan.changes.length) {
        ui.out.line(`  ${t.muted("/tune apply")} ${t.faint("accepts these for this session")}  ${t.muted("/tune save")} ${t.faint("keeps them")}  ${t.muted("/tune on")} ${t.faint("stops asking")}`);
        ui.out.blank();
      }
      return null;
    }

    case "theme": {
      const words = argument.split(/\s+/).filter(Boolean);
      const sessionOnly = words.some((word) => word === "--session" || word === "--once");
      let wanted = (words.find((word) => !word.startsWith("--")) || "").toLowerCase();
      // A theme is a thing you look at, so pick it from a list and see the name of the
      // one already in use. Cancelling falls through to the printed list below, which is
      // the answer to "what are my choices" rather than "change it".
      if (!wanted && ctx.pick) {
        const current = activeTheme();
        const picked = await ctx.pick("theme", [
          ...THEME_NAMES.map((name) => ({
            label: name,
            hint: `${THEMES[name].label} — ${THEMES[name].about}${name === current.name ? " (in use)" : ""}`,
            value: name,
          })),
          { label: "auto", hint: "follow whatever this terminal reports", value: "auto" },
        ]);
        wanted = String(picked?.value || "").toLowerCase();
      }
      if (!wanted) {
        const current = activeTheme();
        ui.out.blank();
        ui.heading("themes");
        for (const name of THEME_NAMES) {
          const theme = THEMES[name];
          const mark = name === current.name ? t.accent(glyph.check) : t.faint(glyph.dot);
          ui.out.line(`  ${mark} ${t.text(name.padEnd(10))} ${t.muted(theme.label.padEnd(14))} ${t.faint(theme.about)}`);
        }
        ui.out.blank();
        ui.out.line(`  ${t.muted("/theme <name>")} ${t.faint("switches at once, and auto follows what your terminal reports.")}`);
        ui.out.blank();
        return null;
      }
      const known = [...THEME_NAMES, "auto", "light", "dark"];
      if (!known.includes(wanted)) {
        ui.warn(`There is no theme called ${wanted}. The themes are: ${known.join(", ")}.`);
        return null;
      }
      const applied = setTheme(wanted);
      config.theme = wanted;
      drawStatus();
      if (!sessionOnly) {
        try {
          await saveConfig({ theme: wanted }, { cwd: workspace.primary });
        } catch { /* a theme that cannot be saved is still worth showing */ }
      }
      if (applied === "mono" && wanted !== "mono") {
        ui.notice(`This terminal reports no colour support, so mono is drawn instead of ${wanted}.`);
      } else if (applied !== wanted) {
        ui.success(`Theme is now ${applied}, which is what ${wanted} resolves to here — ${THEMES[applied].about}.`);
      } else {
        ui.success(`Theme is now ${applied} — ${THEMES[applied].about}.`);
      }
      ui.out.line(ui.pills({ model: config.model, mode: config.mode, theme: applied }));
      return null;
    }

    case "status": {
      const health = await agent.provider.health();
      await measure(); // so the context figure here matches /context and the status bar
      drawStatus();
      ui.heading("session");
      ui.out.line(ui.keyValue({
        provider: `${agent.provider.label}  ${t.faint(agent.provider.baseUrl)}`,
        model: config.model,
        "tool calling": agent.nativeTools ? "native" : "text protocol",
        mode: config.mode,
        reachable: health.ok ? "yes" : `no — ${health.detail}`,
        turns: agent.usage.turns,
        "tool calls": agent.usage.toolCalls,
        tokens: `${ui.fmtCount(agent.usage.promptTokens)} in / ${ui.fmtCount(agent.usage.completionTokens)} out`,
        cost: costLine(agent),
        messages: agent.messages.length,
        context: `${ui.contextBadge(agent.report())}${agent.contextStats?.saved ? t.faint(`  (${agent.contextStats.saved} tokens trimmed last turn)`) : ""}`,
        tools: `${agent.activeToolNames().length} offered${config.toolGroups?.length ? ` from ${config.toolGroups.join(", ")}` : ""}`,
        screen: screen?.enabled
          ? "pinned header and status bar"
          : screen?.capable
            ? "off — /screen on"
            : screen?.reason || "not available in this terminal",
        folders: workspace.roots.map((root) => ui.shortPath(root)).join("  "),
      }));
      return null;
    }

    case "model": {
      let wanted = argument;
      // Nothing after the command, and a keyboard to pick with: show the provider's own
      // list rather than only naming the model already loaded. Cancelling changes
      // nothing, which is why an empty answer returns here rather than falling through.
      if (!wanted && ctx.pick) {
        const spin = ui.spinner("listing models");
        const list = await agent.provider.listModels().catch(() => []);
        spin.stop();
        if (list.length) {
          const picked = await ctx.pick("model", list.map((name) => ({
            label: name,
            hint: name === config.model ? "loaded now" : "",
            value: name,
          })), { query: "" });
          wanted = picked?.value || "";
          if (!wanted) return null;
        }
      }
      if (!wanted) { ui.notice(`Current model: ${config.model}`); return null; }
      agent.model = wanted;
      await agent.resolveToolMode();
      await measure();
      drawStatus(); // the header names the model, so it has to change with it
      ui.success(`Model set to ${wanted}${agent.nativeTools ? "" : " (text tool protocol)"}`);
      // A different model is a different piece of arithmetic: a different trained
      // length, a different cache cost per token, a different idea of what temperature
      // means. Fitting is offered here for the same reason it is offered at startup,
      // and it still changes nothing unless autoTune says so.
      if (config.autoTune !== "off") await announceTuning({ agent, config, measure, drawStatus });
      return null;
    }

    case "models": {
      const spin = ui.spinner("listing models");
      try {
        const list = await agent.provider.listModels();
        spin.stop();
        if (!list.length) { ui.notice("The provider returned no models."); return null; }
        ui.heading(`models on ${agent.provider.label}`);
        ui.out.line(list.map((name) => `  ${name === config.model ? t.accent(`${glyph.bullet} ${name}`) : t.text(`  ${name}`)}`).join("\n"));
      } catch (error) {
        spin.stop();
        ui.error(error.message);
      }
      return null;
    }

    case "provider": {
      if (!argument) {
        ui.heading("providers");
        ui.out.line(ui.table(
          providerOptions().map((option) => [option.id === config.provider ? `${glyph.bullet} ${option.id}` : `  ${option.id}`, option.label, option.baseUrl]),
          { head: ["id", "name", "endpoint"] },
        ));
        return null;
      }
      if (!PRESETS[argument]) { ui.error(`Unknown provider "${argument}". Run /provider to see the list.`); return null; }
      ui.notice(`Restart with: super-nastik --provider ${argument}`);
      const saved = await saveConfig({ provider: argument, baseUrl: "", model: "" });
      ui.success(`Saved ${argument} as the default provider in ${ui.shortPath(saved.file)}`);
      return null;
    }

    case "mode": {
      if (!argument) { ui.notice(`Current mode: ${config.mode}  (${MODES.join(", ")})`); return null; }
      if (!MODES.includes(argument)) { ui.error(`Unknown mode "${argument}". Choose one of: ${MODES.join(", ")}`); return null; }
      agent.mode = argument;
      await measure();
      drawStatus();
      ui.success(`Mode set to ${argument}.`);
      if (argument === "yolo") ui.warn("Writes and commands will now run without asking.");
      if (argument === "plan") ui.notice("This session is read-only until you change mode again.");
      if (argument === "hack") ui.notice("Reads and scans run without asking; writes and commands still ask, and a live probe asks every time.");
      return null;
    }

    case "add": {
      if (!argument) { ui.notice("Usage: /add <folder>"); return null; }
      const added = await workspace.add(argument);
      if (!added.ok) { ui.error(added.error); return null; }
      agent.systemPrompt = "";
      agent.projectContext = await readProjectContext(workspace, config);
      await measure();
      drawStatus(); // the header lists the attached folders
      ui.success(`Attached ${added.path}`);
      return null;
    }

    case "drop": {
      if (!argument) { ui.notice("Usage: /drop <folder>"); return null; }
      if (!workspace.remove(argument)) { ui.error("That folder is not attached, or it is the only one left."); return null; }
      agent.systemPrompt = "";
      await measure();
      drawStatus();
      ui.success(`Detached ${argument}`);
      return null;
    }

    case "roots":
      ui.heading("attached folders");
      ui.out.line(workspace.roots.map((root, index) => `  ${index === 0 ? t.accent(glyph.bullet) : " "} ${t.text(root)}`).join("\n"));
      return null;

    case "tools": {
      ui.heading(`tools (${agent.activeToolNames().length} available in ${config.mode} mode)`);
      const active = new Set(agent.activeToolNames());
      const label = { safe: t.ok("safe"), write: t.warn("write"), exec: t.err("exec") };
      ui.out.line(ui.table(
        tools.map((tool) => [
          active.has(tool.name) ? tool.name : t.faint(tool.name),
          label[tool.risk] || tool.risk,
          String(tool.description || "").replace(/\s+/g, " ").trim(),
        ]),
        { head: ["name", "risk", "what it does"], wrap: 2 },
      ));
      if (config.mode === "plan") ui.notice("Greyed-out tools are disabled because plan mode is read-only.");
      return null;
    }

    case "plan":
      ui.heading("plan");
      ui.out.line(`  ${renderPlan(agent.plan).split("\n").join("\n  ")}`);
      return null;

    // What MCP servers are connected and which tools each one contributes. The
    // model calls these exactly like built-ins; this is where a user confirms a
    // connector actually came up and see its tool names.
    case "mcp": {
      const mcp = ctx.mcp;
      const configured = Object.keys(config.mcpServers || {});
      if (!configured.length) {
        ui.notice("No MCP servers are configured. Add them under the `mcpServers` key in your config, e.g. { \"mcpServers\": { \"files\": { \"command\": \"npx\", \"args\": [\"-y\", \"@modelcontextprotocol/server-filesystem\", \".\"] } } }.");
        return null;
      }
      const status = mcp?.status?.() || [];
      const live = new Map(status.map((entry) => [entry.name, entry]));
      ui.heading("MCP servers");
      for (const name of configured) {
        const note = (mcp?.notes || []).find((entry) => entry.name === name);
        const info = live.get(name);
        if (info?.alive) {
          const version = info.info?.version ? t.faint(` v${info.info.version}`) : "";
          ui.out.line(`  ${t.ok(glyph.bullet)} ${t.text(name)}${version}  ${t.faint(`${info.tools.length} tool${info.tools.length === 1 ? "" : "s"}`)}`);
          const mcpTools = tools.filter((tool) => tool.group === "mcp" && tool.server === name);
          for (const tool of mcpTools) {
            const risk = tool.risk === "safe" ? t.ok("safe") : t.err("needs approval");
            ui.out.line(`      ${t.muted(tool.title)}  ${risk}  ${t.faint(ui.truncate(String(tool.description).replace(/^\[[^\]]*\]\s*/, ""), 54))}`);
          }
        } else {
          ui.out.line(`  ${t.err(glyph.bullet)} ${t.text(name)}  ${t.warn(note?.error ? `not connected — ${note.error}` : "not connected")}`);
        }
      }
      return null;
    }

    // Full cybersecurity command suite: STRIDE threat model, audit, taint trace, PoC, hardening.
    case "security": {
      const [sub = "", ...rest] = argument.split(/\s+/).filter(Boolean);
      const subcmd = sub.toLowerCase();
      const subarg = rest.join(" ").trim();

      if (!subcmd || subcmd === "help") {
        ui.heading("Super Nastik Cyber Security Suite");
        ui.out.line("  /security audit [--target host] [--deep] [--review]  Run full security audit");
        ui.out.line("  /security soc [alert_id|--demo]                      Autonomous SOC alert triage & response (PS9)");
        ui.out.line("  /security iam [role_name|--demo]                     Autonomous Cloud IAM least-privilege mitigation (PS10)");
        ui.out.line("  /security threat-model [profile]                     Run automated STRIDE threat modeling");
        ui.out.line("  /security trace <file>                               Trace source-to-sink taint dataflow");
        ui.out.line("  /security poc [id|title]                             Synthesize safe non-destructive PoC");
        ui.out.line("  /security harden                                     Audit defense-in-depth architectural controls");
        ui.out.line("  /security range [filter]                             Test scanners against planted bugs");
        ui.out.line("  /security findings                                   View current findings with CWE and CVSS");
        ui.out.blank();
        return null;
      }

      if (subcmd === "audit") {
        const flags = parseAuditFlags(subarg);
        if (flags.error) { ui.warn(flags.error); return null; }
        await runAudit(flags, { workspace, config, rl, agent });
        return null;
      }

      if (subcmd === "threat-model" || subcmd === "threat" || subcmd === "stride") {
        const spin = ui.spinner("mapping trust boundaries and analyzing STRIDE threats");
        const tool = getTool("security_threat_model");
        const res = await tool.run({ profile: subarg || "general" }, agent.toolContext());
        spin.stop?.();
        ui.heading("STRIDE Threat Model");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }

      if (subcmd === "trace" || subcmd === "taint") {
        if (!subarg) { ui.warn("Usage: /security trace <file>"); return null; }
        const spin = ui.spinner(`tracing taint dataflow in ${subarg}`);
        const tool = getTool("security_taint_trace");
        const res = await tool.run({ file: subarg }, agent.toolContext());
        spin.stop?.();
        ui.heading("Taint Dataflow Analysis");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }

      if (subcmd === "poc") {
        const spin = ui.spinner("synthesizing safe PoC verification harness");
        const tool = getTool("security_poc");
        const res = await tool.run({ id: subarg, title: subarg }, agent.toolContext());
        spin.stop?.();
        ui.heading("Safe Verification Proof-of-Concept");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }

      if (subcmd === "harden" || subcmd === "defense") {
        const spin = ui.spinner("auditing defense-in-depth architectural controls");
        const tool = getTool("security_harden");
        const res = await tool.run({}, agent.toolContext());
        spin.stop?.();
        ui.heading("Defense-in-Depth Hardening");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }

      if (subcmd === "deps" || subcmd === "dependencies" || subcmd === "supply-chain") {
        const spin = ui.spinner("auditing dependency lockfiles and supply chain");
        const tool = getTool("security_dependencies");
        const res = await tool.run({ path: subarg }, agent.toolContext());
        spin.stop?.();
        ui.heading("Dependency Supply Chain Audit");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }

      if (subcmd === "compliance" || subcmd === "owasp" || subcmd === "asvs") {
        const spin = ui.spinner("mapping findings to OWASP Top 10 & ASVS");
        const tool = getTool("security_compliance");
        const res = await tool.run({}, agent.toolContext());
        spin.stop?.();
        ui.heading("OWASP & ASVS Compliance Scorecard");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }

      if (subcmd === "range") {
        await runRangeCommand(subarg, { workspace });
        return null;
      }

      if (subcmd === "findings") {
        const tool = getTool("security_findings");
        const res = await tool.run({}, agent.toolContext());
        ui.heading("Security Findings");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }

      if (subcmd === "soc") {
        if (subarg === "--demo" || subarg === "demo") {
          await runSocDemo();
          return null;
        }
        const spin = ui.spinner("running autonomous SOC investigation");
        const tool = getTool("security_soc_investigate");
        const res = await tool.run({ alert_id: subarg || "ALERT-2026-0841" }, agent.toolContext());
        spin.stop?.();
        ui.heading("Autonomous SOC Investigation Result");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }

      if (subcmd === "iam") {
        if (subarg === "--demo" || subarg === "demo") {
          await runIamDemo();
          return null;
        }
        const spin = ui.spinner("running autonomous cloud IAM least-privilege mitigation");
        const tool = getTool("security_iam_mitigate");
        const res = await tool.run({ role_name: subarg || "PaymentProcessorRole" }, agent.toolContext());
        spin.stop?.();
        ui.heading("Autonomous Cloud IAM Mitigation Result");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }

      ui.warn(`Unknown security subcommand "${subcmd}". Type /security for options.`);
      return null;
    }

    // Autonomous SOC Investigation (Problem Statement 9)
    case "soc": {
      const arg = argument.trim();
      if (arg === "--demo" || arg === "demo") {
        await runSocDemo();
        return null;
      }
      const spin = ui.spinner("running autonomous SOC alert triage & response");
      const tool = getTool("security_soc_investigate");
      const res = await tool.run({ alert_id: arg || "ALERT-2026-0841" }, agent.toolContext());
      spin.stop?.();
      ui.heading("Autonomous SOC Investigation Result");
      ui.out.line(res.output);
      ui.out.blank();
      return null;
    }

    // Autonomous Cloud IAM Least-Privilege Mitigator (Problem Statement 10)
    case "iam": {
      const arg = argument.trim();
      if (arg === "--demo" || arg === "demo") {
        await runIamDemo();
        return null;
      }
      const spin = ui.spinner("running autonomous cloud IAM least-privilege mitigation");
      const tool = getTool("security_iam_mitigate");
      const res = await tool.run({ role_name: arg || "PaymentProcessorRole" }, agent.toolContext());
      spin.stop?.();
      ui.heading("Autonomous Cloud IAM Mitigation Result");
      ui.out.line(res.output);
      ui.out.blank();
      return null;
    }

    // The security audit, run by the user rather than the model. Same pipeline the
    // model drives through security_audit, but the trace lands on screen live.
    case "audit": {
      const flags = parseAuditFlags(argument);
      if (flags.error) { ui.warn(flags.error); return null; }
      await runAudit(flags, { workspace, config, rl, agent });
      return null;
    }


    // The range, run by the user. Answers the question an audit cannot answer about itself:
    // does the scanner actually fire? Reads code, writes nothing, asks nobody.
    case "range": {
      await runRangeCommand(argument, { workspace });
      return null;
    }

    // Research, run by the user rather than the model. Same module the model drives through
    // deep_research, minus the approval prompt: typing the command *is* the approval.
    case "research": {
      const flags = parseResearchFlags(argument);
      if (flags.error) { ui.warn(flags.error); return null; }
      await runResearchCommand(flags, { workspace, config, agent });
      return null;
    }

    // Hack mode as a switch rather than a mode name to remember. It is the same thing as
    // /mode hack, with one extra courtesy: turning it off returns to whatever posture the
    // session had before, and turning it on says out loud what it does and does not relax.
    case "hack": {
      const wanted = String(argument || "").trim().toLowerCase();
      const on = agent.mode === "hack";
      if (!wanted) {
        ui.notice(on
          ? `Hack mode is on: ${agent.activeToolNames().length} tools offered, reads run without asking, writes still ask. /hack off to leave.`
          : `Hack mode is off. Current mode: ${agent.mode}. /hack on for a security-audit session.`);
        return null;
      }
      if (wanted === "status" || wanted === "posture") {
        const box = await probeToolbox().catch(() => ({ present: [], missing: [] }));
        const auditSession = lastAudit();
        const auditCount = auditSession?.report?.findings?.length;
        ui.heading("Cybersecurity Hack Posture Dashboard");
        ui.out.line(`  Mode:           ${on ? "HACK (Active)" : `${agent.mode} (Hack Mode Inactive)`}`);
        ui.out.line(`  Active Tools:   ${agent.activeToolNames().length} total`);
        ui.out.line(`  Local Scanners: ${box.present?.length ? box.present.join(", ") : "None (built-in Node scanner fallback active)"}`);
        ui.out.line(`  Threat Profile: ${threatProfile(config.threatModel || "general").label}`);
        ui.out.line(`  Last Audit:     ${auditCount !== undefined ? `${auditCount} findings in session` : "No audit executed yet (type /audit to scan)"}`);
        ui.out.line(`  Quick Actions:  /hack on | /hack off | /soc | /iam | /security | /audit`);
        ui.out.blank();
        return null;
      }
      if (wanted === "soc" || wanted.startsWith("soc ")) {
        const sub = argument.trim().replace(/^soc\s*/i, "");
        if (sub === "--demo" || sub === "demo") {
          await runSocDemo();
          return null;
        }
        const spin = ui.spinner("running autonomous SOC alert triage & response");
        const tool = getTool("security_soc_investigate");
        const res = await tool.run({ alert_id: sub || "ALERT-2026-0841" }, agent.toolContext());
        spin.stop?.();
        ui.heading("Autonomous SOC Investigation Result");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }
      if (wanted === "iam" || wanted.startsWith("iam ")) {
        const sub = argument.trim().replace(/^iam\s*/i, "");
        if (sub === "--demo" || sub === "demo") {
          await runIamDemo();
          return null;
        }
        const spin = ui.spinner("running autonomous cloud IAM least-privilege mitigation");
        const tool = getTool("security_iam_mitigate");
        const res = await tool.run({ role_name: sub || "PaymentProcessorRole" }, agent.toolContext());
        spin.stop?.();
        ui.heading("Autonomous Cloud IAM Mitigation Result");
        ui.out.line(res.output);
        ui.out.blank();
        return null;
      }
      if (/^(on|yes|true)$/.test(wanted)) {
        if (on) { ui.notice("Hack mode is already on."); return null; }
        hackReturnMode = agent.mode;
        agent.mode = "hack";
        await measure();
        drawStatus();
        ui.success(`Hack mode on. ${agent.activeToolNames().length} tools offered, including the audit set.`);
        ui.notice("Reading, searching and scanning run without asking. Writes and commands still ask, and a live probe asks every time.");
        return null;
      }
      if (/^(off|no|false)$/.test(wanted)) {
        if (!on) { ui.notice(`Hack mode is already off. Current mode: ${agent.mode}.`); return null; }
        const back = MODES.includes(hackReturnMode) && hackReturnMode !== "hack" ? hackReturnMode : "ask";
        hackReturnMode = "";
        agent.mode = back;
        await measure();
        drawStatus();
        ui.success(`Hack mode off. Mode is back to ${back}.`);
        return null;
      }
      ui.notice("Usage: /hack [on|off|status|soc|iam]");
      return null;
    }

    // Run the project's own checks yourself, without spending a turn on the model.
    case "verify": case "check": {
      const args = command === "check"
        ? { path: argument || "." }
        : (argument ? { command: argument } : {});
      const name = command === "check" ? "check_syntax" : "verify";
      if (config.mode === "plan" && name === "verify") {
        ui.warn("verify runs a command, which plan mode does not allow. Use /mode auto-edit first, or /check for a syntax-only pass.");
        return null;
      }
      const output = await agent.runTool({ id: `slash_${Date.now().toString(36)}`, name, args }, undefined);
      if (!output.trim()) ui.notice("Nothing to report.");
      return null;
    }

    // Where the window is going. Cheap to ask, and it usually explains a slow turn.
    case "context": case "tokens": {
      await measure(); // so the system prompt is measured, not reported as zero
      const report = agent.report();
      drawStatus(); // whatever measuring just learned belongs on the bar too
      ui.heading("context");
      ui.out.line(ui.contextMeter(report, agent.contextStats));
      return null;
    }

    // Tokens and their dollar estimate. Free for a local model, which is the point.
    case "cost": {
      const cost = agent.cost();
      ui.heading("cost");
      ui.out.line(ui.keyValue({
        model: config.model,
        provider: agent.provider.label,
        turns: `${agent.usage.turns} across ${agent.usage.toolCalls} tool call${agent.usage.toolCalls === 1 ? "" : "s"}`,
        "input tokens": ui.fmtCount(agent.usage.promptTokens),
        "output tokens": ui.fmtCount(agent.usage.completionTokens),
        rate: cost.known
          ? `${formatCost(cost.rate.in)} in / ${formatCost(cost.rate.out)} out per million tokens (${cost.rate.id})`
          : "no rate — a local model costs nothing to run",
        "estimated cost": cost.known ? `${formatCost(cost.usd)}  ${t.faint("(estimate)")}` : t.ok("free (local model)"),
      }));
      if (cost.known) ui.notice("Rates are estimates and can go stale. Override any of them with the `pricing` config key.");
      return null;
    }

    case "lean": {
      const wanted = String(argument || "").trim().toLowerCase();
      const on = Array.isArray(config.toolGroups) && config.toolGroups.length > 0;
      if (!wanted) {
        ui.notice(on
          ? `Lean tools are on: ${config.toolGroups.join(", ")}. ${agent.activeToolNames().length} tools offered.`
          : `Lean tools are off. All ${agent.activeToolNames().length} tools for this mode are offered.`);
        return null;
      }
      if (/^(on|yes|true)$/.test(wanted)) config.toolGroups = [...LEAN_GROUPS];
      else if (/^(off|no|false)$/.test(wanted)) config.toolGroups = [];
      else {
        const asked = wanted.split(/[\s,]+/).filter(Boolean);
        const unknown = asked.filter((group) => !GROUPS.some((entry) => entry.name === group));
        if (unknown.length) { ui.error(`No such tool group: ${unknown.join(", ")}. Known groups: ${GROUPS.map((g) => g.name).join(", ")}.`); return null; }
        config.toolGroups = asked;
      }
      agent.systemPrompt = "";
      await measure();
      const names = agent.activeToolNames();
      drawStatus();
      ui.notice(`${names.length} tools now offered${config.toolGroups.length ? ` from ${config.toolGroups.join(", ")}` : ""}. The system prompt was rebuilt.`);
      return null;
    }

    case "screen": {
      if (!screen) { ui.notice("This session has no screen to control."); return null; }
      const wanted = String(argument || "").trim().toLowerCase();
      const cannot = () => `This terminal cannot show a pinned header: ${screen.reason || "the output is not interactive"}.`;
      if (!wanted) {
        ui.notice(screen.enabled
          ? "The pinned header and status bar are on. /screen off returns to plain scrolling output."
          : screen.available || screen.capable
            ? "The pinned header and status bar are off. /screen on turns them back on."
            : cannot());
        return null;
      }
      if (/^(off|no|false)$/.test(wanted)) {
        screen.stop();
        ui.success("Plain scrolling output. The status bar is gone; /status and /context still report the same numbers.");
        return null;
      }
      if (/^(on|yes|true)$/.test(wanted)) {
        if (!screen.available && !screen.enable()) { ui.warn(cannot()); return null; }
        if (screen.start()) { drawStatus(); ui.success("Pinned header and status bar on."); }
        else ui.notice("They were already on.");
        return null;
      }
      ui.error("Use /screen on or /screen off.");
      return null;
    }

    case "keys": {
      ui.heading("keyboard");
      ui.out.line(ui.table(KEY_HELP.map((entry) => [entry.keys, entry.what]), { head: ["key", "what it does"], wrap: 1 }));
      ui.out.blank();
      if (!screen?.enabled) {
        ui.notice(`Reading back inside the app needs the pinned screen: ${screen?.reason || "this session has none"}. Your terminal's own scrollback still works either way.`);
      }
      return null;
    }

    case "vim": {
      const wanted = argument.toLowerCase();
      if (wanted && !/^(on|off|yes|no|true|false)$/.test(wanted)) { ui.error("Use /vim on or /vim off."); return null; }
      const next = wanted ? /^(on|yes|true)$/.test(wanted) : !config.vim;
      config.vim = next;
      await saveConfig({ vim: next }).catch(() => {});
      ctx.onVim?.(next);
      drawStatus();
      if (next) ui.success("Vim keys on. Esc for normal mode, i to insert, Enter to send. It starts in insert mode.");
      else ui.notice("Vim keys off. The prompt behaves like an ordinary line editor again.");
      return null;
    }

    case "think": {
      const wanted = argument.toLowerCase();
      if (wanted && !/^(on|off|yes|no|true|false)$/.test(wanted)) { ui.error("Use /think on or /think off."); return null; }
      const next = wanted ? /^(on|yes|true)$/.test(wanted) : !config.thinking;
      config.thinking = next;
      if (agent.config) agent.config.thinking = next;
      await saveConfig({ thinking: next }).catch(() => {});
      drawStatus();
      if (next) ui.success("Thinking shown. The model's reasoning streams dimmed above each answer, when the model exposes it.");
      else ui.notice("Thinking hidden. Reasoning is still requested but no longer printed.");
      return null;
    }

    case "scroll": {
      const viewer = ctx.viewer;
      if (!viewer) { ui.notice("This session has nothing to scroll."); return null; }
      if (!screen?.enabled) {
        ui.notice(`Scrolling inside the app needs the pinned screen: ${screen?.reason || "not available here"}. Use your terminal's own scrollback instead.`);
        return null;
      }
      const moved = viewer.scroll(argument || "up");
      if (moved === null) { ui.error("Use /scroll up, down, top or end."); return null; }
      if (!moved) ui.notice("The view is already as far that way as it goes.");
      drawStatus();
      return null;
    }

    case "diff": {
      const backup = await latestBackup(workspace, argument);
      if (!backup) { ui.notice(argument ? `No backup found for ${argument}.` : "No files have been changed in this session yet."); return null; }
      const before = await fs.readFile(backup.file, "utf8").catch(() => "");
      const after = await fs.readFile(backup.target, "utf8").catch(() => "");
      ui.out.blank();
      ui.out.line(ui.renderDiff(before, after, { path: workspace.display(backup.target) }));
      return null;
    }

    case "undo": {
      const backup = await latestBackup(workspace, argument);
      if (!backup) { ui.notice("There is nothing to undo."); return null; }
      const before = await fs.readFile(backup.file, "utf8").catch(() => null);
      if (before === null) { ui.error("The backup could not be read."); return null; }
      const after = await fs.readFile(backup.target, "utf8").catch(() => "");
      ui.out.blank();
      ui.out.line(ui.renderDiff(after, before, { path: `restore ${workspace.display(backup.target)}` }));
      const answer = await question(rl, `  ${t.accent(glyph.arrow)} restore this file? ${t.muted("[y/N]")} `);
      if (!/^y(es)?$/i.test(String(answer).trim())) { ui.warn("Left unchanged."); return null; }
      await fs.writeFile(backup.target, before, "utf8");
      await fs.rm(backup.file, { force: true });
      ui.success(`Restored ${workspace.display(backup.target)}`);
      return null;
    }

    case "init": {
      const file = path.join(workspace.primary, "NASTIK.md");
      const exists = await workspace.stat(file);
      if (exists) { ui.notice(`${ui.shortPath(file)} already exists; edit it directly.`); return null; }
      const tree = await workspace.tree({ maxEntries: 60, maxDepth: 2 }).catch(() => "");
      await fs.writeFile(file, initTemplate(workspace, tree), "utf8");
      agent.projectContext = await readProjectContext(workspace, config);
      agent.systemPrompt = "";
      await measure();
      drawStatus();
      ui.success(`Wrote ${ui.shortPath(file)}. Fill it in and Super Nastik will read it at the start of every session.`);
      return null;
    }

    case "memory": {
      const [verb = "", ...more] = argument.split(/\s+/).filter(Boolean);
      const action = verb.toLowerCase();
      const body = more.join(" ").trim();

      if (action === "add" || action === "remember") {
        const wantGlobal = /^--global\b/.test(body);
        const wantRoot = /^--root\b/.test(body);
        const text = body.replace(/^--(global|root)\b/, "").trim();
        const scope = wantGlobal ? "global" : wantRoot ? "root" : "project";
        const saved = await remember(text, { workspace, config, scope, topic: "notes" });
        if (!saved.ok) { ui.error(saved.error); return null; }
        agent.systemPrompt = "";
        await measure();
        drawStatus();
        if (saved.duplicate) ui.notice(`Already remembered in ${saved.rel}.`);
        else ui.success(`Remembered in ${saved.rel}: ${saved.line}`);
        return null;
      }

      if (action === "forget") {
        if (!body) { ui.warn("Say which text to forget, for example /memory forget port 3000."); return null; }
        const gone = await forget(body, { workspace, config });
        if (!gone.ok) { ui.error(gone.error); return null; }
        if (!gone.count) { ui.notice(`Nothing in memory matches "${body}".`); return null; }
        agent.systemPrompt = "";
        await measure();
        drawStatus();
        ui.success(`Forgot ${gone.count} note${gone.count === 1 ? "" : "s"} in ${gone.files.length} file${gone.files.length === 1 ? "" : "s"}.`);
        for (const line of gone.removed.slice(0, 10)) ui.out.line(`  ${t.faint(`${line.rel}:${line.line}`)}  ${t.muted(ui.truncate(line.text, 70))}`);
        return null;
      }

      if (action === "search" || action === "find") {
        const hits = await searchMemory(body, { workspace, config });
        if (!hits.length) { ui.notice(`Nothing in memory matches "${body}".`); return null; }
        ui.out.blank();
        ui.out.line(ui.table(hits.map((hit) => [`${hit.rel}:${hit.line}`, ui.truncate(hit.text, 80)]), { head: ["where", "note"] }));
        ui.out.blank();
        return null;
      }

      if (action && action !== "show" && action !== "list") {
        ui.warn("Use /memory, /memory add <note>, /memory forget <text> or /memory search <text>.");
        return null;
      }

      const report = await memoryReport({ workspace, config });
      ui.heading("memory");
      if (!report.files.length) {
        ui.notice("Nothing is remembered yet. /memory add <note> writes one, and the model can write its own with the remember tool.");
        return null;
      }
      ui.out.line(ui.table(
        report.files.map((file) => [file.rel, file.scope, String(file.lines), ui.fmtCount(file.tokens)]),
        { head: ["file", "scope", "lines", "tokens"] },
      ));
      ui.out.blank();
      const spend = `${ui.fmtCount(report.tokens)} of ${ui.fmtCount(report.budget)} tokens`;
      if (report.overBudget) ui.warn(`Memory is ${spend}; the oldest files are left out of the prompt. Raise memoryBudget or prune a note.`);
      else ui.out.line(`  ${t.muted(`${spend} of the memory budget. Every session starts with this.`)}`);
      ui.out.blank();
      return null;
    }

    case "skills": {
      // Read the folders directly rather than reporting agent.skills, so /skills tells the
      // truth about what is on disk even when the setting that offers them is off.
      const skills = await loadSkills({ workspace, config }).catch(() => []);
      if (!skills.length) {
        const dirs = skillsDirsFor({ workspace, config });
        const home = dirs.find((entry) => entry.scope === "project") || dirs[0];
        ui.notice(`No skills found. A skill is a folder with a SKILL.md inside ${ui.shortPath(home.dir)}: a name, a "when" line, and the steps you want followed.`);
        return null;
      }
      const wanted = argument.trim().toLowerCase();
      if (wanted) {
        const skill = findSkill(skills, wanted);
        if (!skill) { ui.warn(`There is no skill called ${wanted}. /skills lists them.`); return null; }
        ui.out.blank();
        ui.out.line(ui.markdown(renderSkill(skill)));
        ui.out.blank();
        return null;
      }
      // More than a handful of playbooks is a list worth searching rather than reading,
      // so offer the picker; whatever is chosen is shown as though it had been named.
      if (ctx.pick && skills.length > 1) {
        const picked = await ctx.pick("skill", skills.map((skill) => ({
          label: skill.name,
          hint: `${skill.scope} ${glyph.dot} ${skill.when || skill.description || ""}`.trim(),
          value: skill.name,
        })));
        if (picked?.value) {
          const skill = findSkill(skills, String(picked.value).toLowerCase());
          if (skill) {
            ui.out.blank();
            ui.out.line(ui.markdown(renderSkill(skill)));
            ui.out.blank();
            return null;
          }
        }
      }
      ui.heading(`skills (${skills.length})`);
      ui.out.line(ui.table(
        skills.map((skill) => [skill.name, skill.scope, ui.truncate(skill.when || skill.description || "", 60)]),
        { head: ["name", "scope", "when to use it"] },
      ));
      ui.out.blank();
      if (config.skills === false) ui.warn("skills is off, so the model is not told about these. /set skills true offers them again.");
      else ui.out.line(`  ${t.muted("/skills <name> shows the whole playbook. The model is told the name and when to use each one.")}`);
      ui.out.blank();
      return null;
    }

    case "learn": {
      // What working in this project has taught the agent: the episodes it recorded, the
      // failures it carries, the counted facts about the project, and the playbooks it would
      // like to write down. Nothing here is written to the project without being accepted —
      // the loop notices, the person decides.
      const store = ctx.learning;
      if (!store) { ui.notice("learn is off, so nothing is being noticed. /set learn true turns it back on."); return null; }
      const [verb = "", ...more] = argument.split(/\s+/).filter(Boolean);
      const action = verb.toLowerCase();
      const body = more.join(" ").trim();
      for (const problem of store.problems) ui.warn(problem);

      if (action === "accept" || action === "decline") {
        const proposals = await store.propose({});
        if (!proposals.length) { ui.notice("There is nothing waiting. /learn show says what has been noticed so far."); return null; }
        const wanted = body
          ? proposals.find((one) => one.name === body)
          : proposals.length === 1 ? proposals[0] : null;
        if (!wanted) {
          ui.warn(`Name which one: ${proposals.map((one) => one.name).join(", ")}.`);
          return null;
        }
        const done = action === "accept" ? await store.accept(wanted) : await store.decline(wanted);
        if (!done.ok) { ui.error(done.error); return null; }
        if (action === "decline") { ui.success(`Left ${wanted.name} alone. It will not be offered again.`); return null; }
        agent.systemPrompt = "";
        await measure();
        drawStatus();
        ui.success(`Wrote ${wanted.name} as a skill in ${ui.shortPath(done.file)}. It is offered to the model from now on.`);
        return null;
      }

      if (action === "revert") {
        if (!body) { ui.warn("Say which knack to undo, for example /learn revert run-the-checks."); return null; }
        const gone = await store.revert(body);
        if (!gone.ok) { ui.error(gone.error); return null; }
        agent.systemPrompt = "";
        await measure();
        drawStatus();
        ui.success(gone.removed ? `Removed ${gone.name} and its folder.` : `Removed ${gone.name} from the ledger; its folder was left alone.`);
        return null;
      }

      if (action === "forget") {
        const gone = await store.forget(body || "all");
        if (!gone.ok) { ui.error(gone.error); return null; }
        agent.systemPrompt = "";
        await measure();
        drawStatus();
        ui.success(`Forgot ${gone.what}. The knacks already written as skills are still there; /learn revert <name> removes one of those.`);
        return null;
      }

      if (action && action !== "show" && action !== "list") {
        ui.warn("Use /learn, /learn accept [name], /learn decline [name], /learn revert <name> or /learn forget [episodes|scars|profile|knacks|all].");
        return null;
      }

      // /learn show <name> prints the playbook exactly as it would be written to disk, so a
      // proposal can be read in full before it is accepted rather than after.
      if ((action === "show" || action === "list") && body) {
        const proposal = (await store.propose({})).find((one) => one.name === body);
        if (!proposal) { ui.warn(`Nothing called ${body} is waiting. /learn lists what is.`); return null; }
        ui.out.blank();
        ui.out.line(ui.markdown(renderKnack(proposal)));
        ui.out.blank();
        ui.out.line(`  ${t.muted(`/learn accept ${proposal.name} writes this, /learn decline ${proposal.name} means never offer it again.`)}`);
        ui.out.blank();
        return null;
      }

      const report = await store.report({ limit: 8 });
      const proposals = await store.propose({});
      ui.heading("what this project has taught me");
      if (!report.enabled) ui.warn(`Nothing can be recorded: ${ui.shortPath(report.dir)} is not writable.`);
      if (report.facts) {
        ui.out.blank();
        for (const line of String(report.facts).split("\n")) ui.out.line(`  ${t.text(line)}`);
      }
      if (report.recent.length) {
        ui.out.blank();
        ui.out.line(`  ${t.muted(`the last ${report.recent.length} of ${report.total} ${report.total === 1 ? "task" : "tasks"}`)}`);
        for (const episode of report.recent) ui.out.line(`  ${t.faint(describeEpisode(episode))}`);
      }
      if (report.scars.length) {
        ui.out.blank();
        ui.out.line(`  ${t.muted(`${report.scars.length} ${report.scars.length === 1 ? "failure" : "failures"} worth carrying`)}`);
        for (const scar of report.scars.slice(0, 6)) ui.out.line(`  ${t.warn(glyph.warn)} ${t.text(scar.tool)}  ${t.muted(ui.truncate(scar.advice || "", 70))}`);
      }
      if (report.knacks.length) {
        ui.out.blank();
        ui.out.line(`  ${t.muted(`${report.knacks.length} ${report.knacks.length === 1 ? "playbook" : "playbooks"} accepted`)}`);
        for (const knack of report.knacks) ui.out.line(`  ${t.ok(glyph.bullet)} ${t.text(knack.name)}  ${t.faint(`${knack.runs} ${knack.runs === 1 ? "run" : "runs"}, revision ${knack.revision}`)}`);
      }
      if (proposals.length) {
        ui.out.blank();
        ui.out.line(`  ${t.muted(`${proposals.length} ${proposals.length === 1 ? "playbook" : "playbooks"} waiting for you`)}`);
        for (const one of proposals) {
          ui.out.line(`  ${t.accent(glyph.arrow)} ${t.bold(t.text(one.name))}  ${t.faint(`seen ${one.runs} ${one.runs === 1 ? "time" : "times"}`)}`);
          ui.out.line(`    ${t.muted(ui.truncate(one.description || "", 76))}`);
          if (one.when) ui.out.line(`    ${t.faint(`when: ${ui.truncate(one.when, 70)}`)}`);
        }
        ui.out.blank();
        ui.out.line(`  ${t.muted("/learn accept <name> writes one as a skill, /learn decline <name> means never offer it again.")}`);
      } else if (!report.total) {
        ui.notice("Nothing has been noticed yet. Finish a task or two and this fills itself in.");
      }
      ui.out.blank();
      return null;
    }

    case "soul": {
      // The standing instructions: what the agent should always do here, who it is working
      // with, and what this project is. Three plain Markdown documents, appended to a line at
      // a time, read into the top of every prompt.
      const store = ctx.soul;
      if (!store) { ui.notice("soul is off, so standing instructions are not read. /set soul true turns it back on."); return null; }
      const [verb = "", ...more] = argument.split(/\s+/).filter(Boolean);
      const action = verb.toLowerCase();
      const body = more.join(" ").trim();
      for (const problem of store.problems) ui.warn(problem);
      const invalidate = async () => { agent.systemPrompt = ""; await measure(); drawStatus(); };

      if (action === "add") {
        const scope = /(^|\s)--global(\s|$)/.test(body) ? "global" : "";
        const rest = body.replace(/(^|\s)--global(\s|$)/, " ").trim();
        const [maybe = "", ...words] = rest.split(/\s+/).filter(Boolean);
        const target = SOUL_TARGETS.includes(maybe.toLowerCase()) ? maybe.toLowerCase() : "project";
        const text = (SOUL_TARGETS.includes(maybe.toLowerCase()) ? words.join(" ") : rest).trim();
        if (!text) { ui.warn(`Say what to write down, for example /soul add project always run node test/check.js before saying it works. Documents: ${SOUL_TARGETS.join(", ")}.`); return null; }
        const written = await store.add({ target, text, scope });
        if (!written.ok) { ui.error(written.error); return null; }
        await invalidate();
        if (written.already) ui.notice(`${written.rel} already says that.`);
        else ui.success(`${written.created ? "Started" : "Added to"} ${written.rel}: ${written.line}`);
        return null;
      }

      if (action === "init") {
        const scope = /(^|\s)--global(\s|$)/.test(body) ? "global" : "";
        const target = body.replace(/(^|\s)--global(\s|$)/, " ").trim().toLowerCase() || "soul";
        const made = await store.init(target, { scope });
        if (!made.ok) { ui.error(made.error); return null; }
        await invalidate();
        ui.success(`Wrote ${made.rel}. Edit it by hand, or add lines with /soul add ${target} <line>.`);
        return null;
      }

      if (action === "accept" || action === "decline") {
        const waiting = await store.pending();
        if (!waiting.length) { ui.notice("There is nothing waiting."); return null; }
        const wanted = body ? waiting.find((row) => row.id === body) : waiting.length === 1 ? waiting[0] : null;
        if (!wanted) { ui.warn(`Name which one: ${waiting.map((row) => row.id).join(", ")}.`); return null; }
        const done = action === "accept" ? await store.accept(wanted) : await store.decline(wanted);
        if (!done.ok) { ui.error(done.error); return null; }
        if (action === "decline") { ui.success("Turned that one down. It will not be suggested again."); return null; }
        await invalidate();
        ui.success(`Added to ${done.rel}: ${done.line}`);
        return null;
      }

      if (action === "forget") {
        const scope = /(^|\s)--global(\s|$)/.test(body) ? "global" : "";
        const what = body.replace(/(^|\s)--global(\s|$)/, " ").trim().toLowerCase() || "suggestions";
        const gone = await store.forget(what, { scope });
        if (!gone.ok) { ui.error(gone.error); return null; }
        await invalidate();
        if (what === "suggestions") ui.success("Cleared every suggestion, kept and refused alike.");
        else ui.success(gone.removed ? `Removed ${gone.rel}.` : `${gone.rel} was not there.`);
        return null;
      }

      if (action === "pending") {
        const waiting = await store.pending();
        if (!waiting.length) { ui.notice("Nothing is waiting to be accepted."); return null; }
        ui.heading(`waiting (${waiting.length})`);
        for (const row of waiting) ui.out.line(`  ${t.accent(glyph.arrow)} ${t.text(describeProposal(row))}`);
        ui.out.blank();
        ui.out.line(`  ${t.muted("/soul accept <id> writes one down, /soul decline <id> means never suggest it again.")}`);
        ui.out.blank();
        return null;
      }

      if (action && action !== "show" && action !== "list") {
        ui.warn(`Use /soul, /soul add [${SOUL_TARGETS.join("|")}] <line>, /soul pending, /soul accept <id>, /soul decline <id>, /soul init [${SOUL_TARGETS.join("|")}] or /soul forget [suggestions|${SOUL_TARGETS.join("|")}].`);
        return null;
      }

      const report = await store.report();
      // documents() lists every place a document could live, whether or not one is there, so
      // the table shows what exists and the empty case is decided on that rather than on a
      // count that is never zero.
      const written = report.documents.filter((doc) => doc.exists);
      ui.heading("standing instructions");
      if (!report.enabled) ui.warn(`Nothing can be written: ${ui.shortPath(report.dir)} is not writable.`);
      if (!written.length) {
        ui.notice(`No documents yet. /soul init soul starts one in ${ui.shortPath(report.dir)}, and /soul add project <line> writes the first line of another.`);
        return null;
      }
      ui.out.line(ui.table(
        written.map((doc) => [doc.target, doc.scope, doc.rel, String(report.lines[doc.target] ?? 0)]),
        { head: ["document", "scope", "file", "lines"] },
      ));
      ui.out.blank();
      if (report.pending.length) ui.notice(`${report.pending.length} suggestion${report.pending.length === 1 ? "" : "s"} waiting. /soul pending shows ${report.pending.length === 1 ? "it" : "them"}.`);
      ui.out.line(`  ${t.muted(`Every session begins with these, up to ${config.soulBudget} tokens. /soul add <line> is how a line gets in.`)}`);
      ui.out.blank();
      return null;
    }

    case "recall": {
      // Search over what was said in past sessions. The index lives beside the transcripts it
      // describes and is never rebuilt behind the user's back: a search answers from what it
      // has and says what it is missing.
      const store = ctx.recall;
      if (!store) { ui.notice("recall is off, so past sessions are not searchable. /set recall true turns it back on."); return null; }
      const text = argument.trim();
      const first = text.split(/\s+/)[0]?.toLowerCase() || "";
      for (const problem of store.problems) ui.warn(problem);

      if (first === "index" || first === "refresh") {
        const spin = ui.spinner("reading past sessions");
        const done = await store.refresh({});
        spin.stop?.();
        if (!done.ok) { ui.error(done.error || "The index could not be built."); return null; }
        ui.success(`${done.indexed} session${done.indexed === 1 ? "" : "s"} read, ${done.removed} dropped, ${done.docs} passages in all (${ui.fmtDuration(done.ms)}).`);
        return null;
      }

      if (first === "forget") {
        const gone = await store.forget();
        ui.success(gone.removed ? `Removed ${store.rel}. The transcripts themselves are untouched.` : "There was no index to remove.");
        return null;
      }

      if (!text || first === "status") {
        const status = await store.status({ limit: 8 });
        ui.heading("past sessions");
        if (!status.enabled) { ui.warn(status.problems[0] || "Past sessions cannot be searched here."); return null; }
        ui.out.line(`  ${t.text(`${status.sessions} of ${status.onDisk} session${status.onDisk === 1 ? "" : "s"} indexed, ${status.docs} passages, ${status.terms} distinct words`)}`);
        ui.out.line(`  ${t.faint(`${status.rel}, ${formatBytes(status.bytes)}, keeping the newest ${status.maxSessions}`)}`);
        if (status.note) ui.out.line(`  ${t.muted(status.note)}`);
        if (status.recent.length) {
          ui.out.blank();
          ui.out.line(ui.table(
            status.recent.map((row) => [String(row.at).slice(0, 10), ui.truncate(row.title || "untitled", 46), String(row.turns), String(row.passages)]),
            { head: ["when", "session", "turns", "passages"] },
          ));
        }
        ui.out.blank();
        ui.out.line(`  ${t.muted("/recall <text> searches them, /recall index reads any that are new.")}`);
        ui.out.blank();
        return null;
      }

      const found = await store.search(text, { limit: 8 });
      if (!found.ok) { ui.warn(found.note || "Nothing could be searched."); return null; }
      ui.heading(`recall: ${found.query}`);
      if (!found.hits.length) {
        ui.notice(`Nothing in ${found.sessions} indexed session${found.sessions === 1 ? "" : "s"} matches that.${found.note ? ` ${found.note}` : ""}`);
        return null;
      }
      for (const hit of found.hits) {
        ui.out.blank();
        ui.out.line(`  ${t.accent(glyph.bullet)} ${t.text(describeHit(hit))}`);
        if (hit.snippet) ui.out.line(`    ${t.muted(hit.snippet)}`);
      }
      ui.out.blank();
      if (found.note) ui.out.line(`  ${t.muted(`${found.note} /recall index brings it up to date.`)}`);
      ui.out.line(`  ${t.muted("/resume <id> opens one of these sessions where it left off.")}`);
      ui.out.blank();
      return null;
    }

    case "jobs": {
      // Upkeep that runs while the prompt is quiet. Everything here reports rather than acts:
      // a job that does more than tidy the state folder is marked unsafe and only ever runs
      // when it is asked for by name, which is what "force" below means.
      const runner = ctx.jobs;
      if (!runner) { ui.notice("jobs is off, so nothing runs in the background. /set jobs true turns it back on."); return null; }
      const [verb = "", ...more] = argument.split(/\s+/).filter(Boolean);
      const action = verb.toLowerCase();
      const name = more.join(" ").trim();
      for (const problem of runner.problems) ui.warn(problem);

      if (action === "run") {
        if (!name) { ui.warn(`Say which one, for example /jobs run recall-index. They are: ${runner.jobs().map((job) => job.name).join(", ")}.`); return null; }
        const spin = ui.spinner(`running ${name}`);
        const done = await runner.run(name, { reason: "asked", force: true });
        spin.stop?.();
        if (!done.ok && done.error) { ui.error(done.error); return null; }
        for (const line of done.log || []) ui.out.line(`  ${t.faint(line)}`);
        if (done.ok) ui.success(`${done.title}: ${done.note || "done"} (${ui.fmtDuration(done.ms)}).`);
        else ui.warn(`${done.title || done.name}: ${done.note || done.error || "it did not finish"}.`);
        for (const text of done.notices || []) ui.notice(text);
        return null;
      }

      if (action === "on" || action === "off") {
        if (!name) { ui.warn(`Say which one, for example /jobs off verify. They are: ${runner.jobs().map((job) => job.name).join(", ")}.`); return null; }
        const done = action === "on" ? await runner.enable(name) : await runner.disable(name);
        if (!done.ok) { ui.error(done.error); return null; }
        ui.success(`${done.name} is ${done.off ? "switched off" : "switched on"}.`);
        return null;
      }

      if (action === "forget") {
        const gone = await runner.forget();
        ui.success(gone.removed ? "Cleared what the jobs have done. The jobs themselves are unchanged." : "There was nothing recorded to clear.");
        return null;
      }

      if (action && action !== "show" && action !== "list") {
        ui.warn("Use /jobs, /jobs run <name>, /jobs on <name>, /jobs off <name> or /jobs forget.");
        return null;
      }

      const report = await runner.report({});
      ui.heading(`background work (${report.jobs.length})`);
      if (!report.allowed) ui.warn("jobs is off in the settings, so none of these will run on their own.");
      else if (!report.enabled) ui.warn(report.problems[0] || "The jobs folder could not be made, so nothing is recorded.");
      if (!report.jobs.length) {
        ui.notice("There is nothing to do in the background: the parts these jobs work on are all switched off.");
        return null;
      }
      ui.out.line(ui.table(
        report.jobs.map((job) => [
          job.name,
          job.whenText,
          job.off ? "off" : job.safe ? (job.due ? "due" : job.nextText || "waiting") : "on request",
          job.runs ? `${job.runs} run${job.runs === 1 ? "" : "s"}${job.fails ? `, ${job.fails} failed` : ""}` : "never",
          job.lastText || "",
        ]),
        { head: ["job", "when", "next", "runs", "last"] },
      ));
      ui.out.blank();
      for (const job of report.jobs) {
        if (job.note) ui.out.line(`  ${t.faint(`${job.name}: ${ui.truncate(job.note, 68)}`)}`);
      }
      ui.out.line(`  ${t.muted(`${report.ticking ? "Checking" : "Not checking"} while the prompt is quiet. ${report.running ? `${report.running} is running now. ` : ""}/jobs run <name> runs one at once.`)}`);
      ui.out.blank();
      return null;
    }

    case "bg": {
      // Commands the agent started that are still going. Read-only by default: this is the
      // window on to what a development server has been saying while the conversation moved
      // on, and the one lever it offers is stopping something.
      const [verb = "", ...more] = argument.split(/\s+/).filter(Boolean);
      const action = verb.toLowerCase();
      const rows = listBackground();

      if (action === "stop" || action === "kill") {
        const which = more.join(" ").trim().toLowerCase();
        const running = runningBackground();
        if (!running.length) { ui.notice("Nothing is running in the background."); return null; }
        if (!which || which === "all") {
          const swept = await stopAllBackground();
          ui.success(`Stopped ${swept.stopped} of ${swept.stopped + swept.left.length}: ${swept.ids.join(", ")}.`);
          if (swept.left.length) ui.warn(`Still running: ${swept.left.join(", ")}. Check for a stray process.`);
          return null;
        }
        const proc = getBackground(which);
        if (!proc) { ui.warn(`There is no background command called ${which}. Running: ${running.map((one) => one.id).join(", ")}.`); return null; }
        const done = await stopBackground(proc);
        if (done.stubborn) ui.warn(`${proc.id} did not end even after being killed; its process may still be running.`);
        else if (done.already) ui.notice(`${proc.id} had already finished on its own.`);
        else ui.success(`${proc.id} stopped in ${done.ms}ms${done.forced ? ", after being killed rather than asked" : ""}.`);
        return null;
      }

      if (action && action !== "show" && action !== "list") {
        const proc = getBackground(action);
        if (!proc) { ui.warn(`There is no background command called ${action}. ${rows.length ? `This session has ${rows.map((one) => one.id).join(", ")}.` : "None have been started."}`); return null; }
        ui.heading(`${proc.id} — ${proc.command}`);
        // Reading here does not move the agent's cursor: what the user looks at is theirs to
        // look at, and the model must still be told everything it has not been told.
        const read = readBackground(proc, { all: true, limit: 400, chars: 40_000, advance: false });
        for (const line of formatRead(read, proc).split("\n")) ui.out.line(`  ${t.text(line)}`);
        ui.out.blank();
        return null;
      }

      ui.heading(`background commands (${rows.length})`);
      for (const line of formatList(rows).split("\n").slice(1)) ui.out.line(t.text(line));
      if (!rows.length) ui.notice("The agent starts these with start_command, for a server or a watcher that would otherwise block a turn.");
      ui.out.blank();
      if (rows.length) ui.out.line(`  ${t.muted("/bg <id> shows what one has printed. /bg stop <id> ends it. Nothing outlives this session.")}`);
      ui.out.blank();
      return null;
    }

    case "wt": {
      // The checkouts an isolated piece of work was done in. The agent opens these; this is the
      // user's side of the same registry, and the only place where a person can look at what a
      // sub-agent built before deciding whether any of it becomes theirs.
      const [verb = "", ...more] = argument.split(/\s+/).filter(Boolean);
      const action = verb.toLowerCase();
      const rest = more.join(" ").trim();
      const rows = listWorktrees();

      const show = async (id, { patch = false } = {}) => {
        const chosen = chooseWorktree(id);
        if (!chosen.ok) { ui.warn(chosen.reason); return; }
        const changes = await worktreeChanges(chosen.wt, { patch });
        ui.heading(`${chosen.wt.id} — ${chosen.wt.label || "no label"}`);
        for (const line of formatChanges(changes, chosen.wt).split("\n")) ui.out.line(`  ${t.text(line)}`);
        ui.out.blank();
      };

      if (action === "diff" || action === "show") { await show(rest, { patch: true }); return null; }

      if (action === "merge" || action === "keep") {
        const chosen = chooseWorktree(rest);
        if (!chosen.ok) { ui.warn(chosen.reason); return null; }
        const merged = await mergeWorktree(chosen.wt, { message: "" });
        if (!merged.ok) {
          ui.warn(merged.reason);
          if (merged.conflicts?.length) ui.notice(`Nothing was merged and your tree is as it was. The clashes are in ${merged.conflicts.slice(0, 6).join(", ")}.`);
          return null;
        }
        ui.success(`${chosen.wt.branch} is in ${merged.into || "your branch"} as ${merged.commit}: ${merged.files} ${merged.files === 1 ? "file" : "files"}, +${merged.insertions} -${merged.deletions}.`);
        if (merged.borrowed) ui.notice("This repository has no configured user, so the commit is attributed to Super Nastik.");
        if (merged.left) ui.notice(merged.left);
        return null;
      }

      if (action === "drop" || action === "discard") {
        // `force` on the end rather than a prompt: the refusal already says how much would be
        // lost, and typing the word again is a clearer form of consent than pressing y to a
        // question about a number.
        const words = rest.split(/\s+/).filter(Boolean);
        const force = words.some((word) => word.toLowerCase() === "force");
        const id = words.filter((word) => word.toLowerCase() !== "force").join(" ");
        const chosen = chooseWorktree(id);
        if (!chosen.ok) { ui.warn(chosen.reason); return null; }
        const done = await discardWorktree(chosen.wt, { force });
        if (!done.ok) {
          ui.warn(done.reason);
          ui.notice(`/wt diff ${chosen.wt.id} reads it. /wt drop ${chosen.wt.id} force throws it away.`);
          return null;
        }
        ui.success(`${done.id} and ${done.branch} are gone${done.files ? `, with ${done.files} changed ${done.files === 1 ? "file" : "files"} (+${done.insertions} -${done.deletions})` : ""}.`);
        if (done.keptBranch) ui.notice(`${done.branch} could not be deleted, so the work is still reachable there.`);
        if (done.left) ui.notice(done.left);
        return null;
      }

      if (action && action !== "list") { await show(action); return null; }

      const sizes = new Map();
      for (const wt of openWorktrees()) sizes.set(wt.id, await worktreeChanges(wt));
      ui.heading(`isolated checkouts (${openWorktrees().length} open of ${rows.length})`);
      // The formatted block opens with a count of its own, and the heading has just given it, so
      // the first line goes. With nothing to list, that block says only what the heading said.
      if (rows.length) for (const line of formatWorktrees(rows, { sizes }).split("\n").slice(1)) ui.out.line(t.text(line));
      else ui.notice("The agent opens one with worktree_start, or by passing isolate to a task or a team, so a change it is unsure of never touches your files.");
      ui.out.blank();
      if (rows.length) ui.out.line(`  ${t.muted("/wt <id> says what one holds and /wt diff <id> shows it. /wt merge <id> takes it into your tree; /wt drop <id> throws it away.")}`);
      ui.out.blank();
      return null;
    }

    case "soma": {
      // How the session is going, and what that is holding back. Four dials worked out from
      // the readings: how warm the model is asked to be, whether it stops to ask, how much of
      // the window it will fill, and how many rounds it may take. This only ever explains —
      // /set somaHeat false and its siblings are how a dial is switched off.
      const body = ctx.soma;
      if (!body) { ui.notice("soma is off, so nothing is being read. /set soma true turns it back on."); return null; }
      const [verb = "", ...more] = argument.split(/\s+/).filter(Boolean);
      const action = verb.toLowerCase();
      for (const problem of body.problems) ui.warn(problem);

      if (action === "rest" || action === "sleep") {
        const rest = await body.slumber({ reason: "asked" });
        ui.success(`Rested. ${rest.mood} now, and the counters for this stretch are folded into the total.`);
        for (const note of rest.notes) ui.out.line(`  ${t.muted(note)}`);
        if (rest.jobs.length && ctx.jobs) ui.out.line(`  ${t.faint(`worth running: ${rest.jobs.join(", ")}`)}`);
        ui.out.blank();
        drawStatus();
        return null;
      }

      if (action === "forget") {
        const gone = await body.forget();
        drawStatus();
        ui.success(gone.removed ? "Forgot every reading, this session's and the total." : "There was nothing recorded to forget.");
        return null;
      }

      if (action && action !== "show" && action !== "list") {
        ui.warn("Use /soma, /soma rest or /soma forget.");
        return null;
      }

      const report = await body.report({});
      ui.heading("how this session is going");
      if (!report.allowed) ui.warn("soma is off in the settings, so none of these dials are being applied.");
      ui.out.line(`  ${t.text(report.summary)}`);
      ui.out.blank();
      for (const line of report.lines) ui.out.line(`  ${t.muted(line)}`);
      ui.out.blank();
      ui.out.line(ui.table([
        ["temperature", String(report.humours.heat), report.humours.heat === report.humours.base ? "as configured" : `configured ${report.humours.base}`],
        ["asks first", report.humours.guard === 2 ? "everything" : report.humours.guard === 1 ? "before edits" : "as the mode says", report.ward ? "fetched text is quarantined" : "the ward is off"],
        ["window", isUnlimited(config.numCtx) ? "unlimited" : `${Math.round(report.humours.ballast * 100)}% full`, `${ui.fmtCount(body.capFor(config.maxOutputChars))} chars per tool result`],
        ["rounds", String(report.humours.reach), `configured ${report.humours.rounds}`],
      ], { head: ["dial", "now", "note"] }));
      ui.out.blank();
      const life = report.lifetime;
      ui.out.line(`  ${t.faint(`${report.sessions} session${report.sessions === 1 ? "" : "s"} here in all: ${life.turns} turns, ${life.tools} tool calls, ${life.fails} failed, ${ui.fmtCount(life.promptTokens + life.completionTokens)} tokens${life.usd > 0 ? `, about ${formatCost(life.usd)}` : ""}.`)}`);
      ui.out.line(`  ${t.faint(`${report.reflexes} quick answers${report.reflexesOn ? " are offered" : " are switched off"}, and ${report.rel} keeps this between sessions.`)}`);
      ui.out.blank();
      return null;
    }

    case "hooks": {
      await agent.prepareLifecycle();
      const lines = describeHooks(agent.hooks || []);
      ui.heading(`hooks (${lines.length})`);
      for (const problem of agent.hookProblems || []) ui.warn(problem);
      if (!lines.length) {
        ui.notice(`No hooks. Write ${ui.shortPath(hookFileOf(workspace, config))} as a list like [{"event": "post-edit", "run": "npm run format"}].`);
        ui.out.line(`  ${t.muted(`events: ${HOOK_EVENTS.join(", ")}`)}`);
        ui.out.blank();
        return null;
      }
      for (const line of lines) ui.out.line(`  ${t.text(line)}`);
      ui.out.blank();
      ui.out.line(`  ${t.muted(`A pre-tool or pre-edit hook that fails stops the action; the rest only report. Budget ${config.hookBudgetMs}ms and ${config.maxHooksPerEvent} hooks per event.`)}`);
      ui.out.line(`  ${t.faint(`from ${ui.shortPath(hookFileOf(workspace, config))} and the hooks setting`)}`);
      ui.out.blank();
      return null;
    }

    case "checkpoints": {
      await agent.prepareLifecycle();
      if (!agent.checkpoints?.enabled) {
        ui.notice(config.checkpoints === false
          ? "checkpoints is off. /set checkpoints true turns it back on."
          : "Checkpoints are unavailable because the project folder is not writable.");
        return null;
      }
      const records = await agent.checkpoints.list();
      ui.heading(`checkpoints (${records.length})`);
      if (!records.length) {
        ui.notice("Nothing has been snapshotted yet. One is taken automatically before each edit.");
        return null;
      }
      for (const record of records.slice(0, 20)) ui.out.line(`  ${t.text(describeRecord(record))}`);
      ui.out.blank();
      ui.out.line(`  ${t.muted("/rewind <id> puts those files back, and rewinds the conversation with them.")}`);
      ui.out.blank();
      return null;
    }

    case "rewind": {
      await agent.prepareLifecycle();
      if (!agent.checkpoints?.enabled) { ui.notice("There are no checkpoints in this session."); return null; }
      const id = argument.trim() || agent.lastCheckpoint;
      if (!id) { ui.notice("Nothing to rewind to yet. /checkpoints lists what there is."); return null; }
      const rows = await agent.checkpoints.diff(id);
      const changed = rows.filter((row) => row.changed);
      if (!rows.length) { ui.warn(`No checkpoint matches ${id}. /checkpoints lists the ids.`); return null; }
      ui.out.blank();
      if (!changed.length) ui.notice("Nothing has changed since that checkpoint.");
      for (const row of changed.slice(0, 6)) {
        ui.out.line(ui.renderDiff(row.after ?? "", row.before ?? "", { path: `rewind ${row.rel}` }));
      }
      if (changed.length > 6) ui.notice(`and ${changed.length - 6} more file${changed.length - 6 === 1 ? "" : "s"}.`);
      const answer = await question(rl, `  ${t.accent(glyph.arrow)} put ${changed.length || rows.length} file${(changed.length || rows.length) === 1 ? "" : "s"} back? ${t.muted("[y/N]")} `);
      if (!/^y(es)?$/i.test(String(answer).trim())) { ui.warn("Left unchanged."); return null; }
      const done = await agent.checkpoints.restore(id, { messages: agent.messages });
      if (!done.ok) { ui.error(done.error); return null; }
      if (Array.isArray(done.messages)) agent.messages = done.messages;
      agent.contextStats = null;
      drawStatus();
      const parts = [];
      if (done.restored.length) parts.push(`${done.restored.length} restored`);
      if (done.deleted.length) parts.push(`${done.deleted.length} removed`);
      ui.success(`Rewound to ${done.id}${parts.length ? `: ${parts.join(", ")}` : ""}. The conversation is back to ${agent.messages.length} message${agent.messages.length === 1 ? "" : "s"}.`);
      for (const skipped of done.skipped) ui.notice(`${skipped.rel} was left alone: ${skipped.reason}`);
      return null;
    }

    case "sessions": {
      const sessions = ctx.sessions;
      if (!sessions) { ui.notice("Session history is not being kept in this session."); return null; }
      if (!sessions.enabled) { ui.notice(`Session history is off because ${ui.shortPath(sessions.dir)} is not writable.`); return null; }
      const records = await sessions.list({ limit: 20 });
      ui.heading(`sessions (${records.length})`);
      if (!records.length) {
        ui.notice("This is the first session here. It is being written as you go, and /resume will bring it back.");
        return null;
      }
      ui.out.line(ui.table(
        records.map((record) => [
          record.id === sessions.id ? `${glyph.bullet} ${record.id}` : `  ${record.id}`,
          ui.truncate(record.title, 40),
          String(record.turns),
          ui.fmtCount(record.tokens),
          record.model || "",
        ]),
        { head: ["id", "title", "turns", "tokens", "model"] },
      ));
      ui.out.blank();
      ui.out.line(`  ${t.muted("/resume <id> loads one, and carries on writing to it. /resume alone takes the most recent.")}`);
      ui.out.blank();
      return null;
    }

    case "resume": {
      const sessions = ctx.sessions;
      if (!sessions) { ui.notice("Session history is not being kept in this session, so there is nothing to resume."); return null; }
      if (!sessions.enabled) { ui.notice(`Session history is off because ${ui.shortPath(sessions.dir)} is not writable.`); return null; }
      const wanted = argument.trim();
      let id = wanted;
      if (!id && ctx.pick) {
        // A list of past sessions with their titles is a better answer than guessing at
        // the most recent one, which is only right when there is exactly one candidate.
        const records = await sessions.list({ limit: 30 }).then((list) => list.filter((record) => record.id !== sessions.id));
        if (records.length > 1) {
          const picked = await ctx.pick("session", records.map((record) => ({
            label: record.id,
            hint: `${ui.truncate(record.title, 44)} ${glyph.dot} ${record.turns} turn${record.turns === 1 ? "" : "s"}${record.model ? ` ${glyph.dot} ${record.model}` : ""}`,
            value: record.id,
          })));
          if (!picked?.value) return null;
          id = String(picked.value);
        }
      }
      if (!id) {
        const [latest] = await sessions.list({ limit: 5 }).then((list) => list.filter((record) => record.id !== sessions.id));
        if (!latest) { ui.notice("There is no earlier session in this project to resume."); return null; }
        id = latest.id;
      }
      const loaded = await sessions.resume(id);
      if (!loaded.ok) { ui.error(loaded.error); return null; }
      const session = loaded.session;
      agent.messages = Array.isArray(session.messages) ? session.messages : [];
      agent.usage = { ...agent.usage, ...(session.usage || {}) };
      agent.contextStats = null;
      await measure();
      drawStatus();
      ui.success(`Resumed ${session.id} — ${session.title}. ${agent.messages.length} message${agent.messages.length === 1 ? "" : "s"} and ${session.turns} turn${session.turns === 1 ? "" : "s"} are back, and this session writes to the same file.`);
      if (session.model && session.model !== config.model) {
        ui.notice(`That session used ${session.model}; this one is on ${config.model}. /model changes it if you want to match.`);
      }
      return null;
    }

    case "save": {
      const saved = await saveConfig({ provider: config.provider, model: config.model, mode: config.mode });
      ui.success(`Saved defaults to ${ui.shortPath(saved.file)}`);
      return null;
    }

    case "clear":
      agent.reset();
      await measure();
      screen?.refresh();
      drawStatus(); // the window is empty again, so the figures must say so
      ui.success("Conversation cleared.");
      return null;

    // Summarise the conversation so far. The recent turns are kept word for word by
    // default, because a summary of the exchange you are in the middle of is the one
    // part that is never worth losing; /compact all replaces the lot.
    case "compact": {
      const wantsAll = /^(all|full|everything)$/i.test(argument.trim());
      if (agent.messages.length < 4) { ui.notice("There is not enough history to compact yet."); return null; }
      const spin = ui.spinner("summarising the conversation");
      let done;
      try {
        done = await agent.compact({ keepRecent: wantsAll ? 0 : COMPACT_KEEP_RECENT });
      } finally {
        spin.stop();
      }
      if (!done.ok) { ui.error(done.error); return null; }
      agent.contextStats = null;
      await measure();
      drawStatus();
      const keptNote = done.kept
        ? `, keeping the last ${done.kept} message${done.kept === 1 ? "" : "s"} as they were`
        : "";
      // With no window there is no percentage of one; the tokens saved are the honest
      // measure of what a hand-run /compact achieved.
      const shrank = done.after === null || done.before === null
        ? `The transcript is about ${done.saved} tokens smaller.`
        : `Context is now ${done.after}% of the window, down from ${done.before}%.`;
      ui.success(`Summarised ${done.summarised} message${done.summarised === 1 ? "" : "s"} into ${done.words} words${keptNote}. ${shrank}`);
      if (!wantsAll) ui.out.line(`  ${t.muted("/compact all summarises the recent turns too, if you want the window as empty as it will go.")}`);
      return null;
    }

    // A team by hand. The model can already assemble one with team_run; this is the
    // same machinery under a command, for when you already know which perspectives you
    // want on a question and would rather not spend a turn asking for them.
    case "team": {
      const raw = argument.trim();
      const board = agent.blackboard;
      if (!raw || /^(roles|help|board)$/i.test(raw)) {
        ui.heading("team");
        ui.out.line(ui.table(
          ROLE_NAMES.map((name) => [name, ROLES[name].groups.join(" "), ui.truncate(ROLES[name].about, 52)]),
          { head: ["role", "tools", "what it does"] },
        ));
        ui.out.blank();
        const notes = board.read({ limit: 6 });
        if (!notes.length) {
          ui.notice("The shared board is empty. Every teammate's report is posted to it, and each teammate is briefed with it before it starts, so a finding travels without a transcript.");
        } else {
          ui.out.line(`  ${t.muted(`board — ${board.size} note${board.size === 1 ? "" : "s"}, oldest of the last six first`)}`);
          for (const note of notes) {
            ui.out.line(`  ${t.accent(`[${note.seq}]`)} ${t.text(note.role)}${note.label && note.label !== note.role ? t.muted(` ${glyph.dot} ${note.label}`) : ""}  ${t.faint(ui.truncate(note.note, 56))}`);
          }
          ui.out.blank();
        }
        ui.out.line(`  ${t.muted(`/team <roles> <what to work on> runs them, ${concurrencyOf(config)} at a time. Add --pipeline to hand each one the reports before it.`)}`);
        ui.out.line(`  ${t.faint("example: /team explorer,reviewer why does the status bar flicker when the window is resized")}`);
        ui.out.blank();
        return null;
      }

      const pipeline = /(^|\s)--(pipeline|chain)(\s|$)/i.test(raw);
      const body = raw.replace(/(^|\s)--(pipeline|chain)(\s|$)/i, " ").trim();
      const [first = "", ...rest] = body.split(/\s+/);
      const roles = [];
      const unknown = [];
      for (const name of first.split(/[,+]/).map((part) => part.trim()).filter(Boolean)) {
        const role = knownRole(name);
        if (role) roles.push(role); else unknown.push(name);
      }
      if (unknown.length || !roles.length) {
        ui.error(`${unknown.length ? `No role called ${unknown.join(", ")}. ` : ""}Name the roles first: /team explorer,coder <the task>. The roles are ${ROLE_NAMES.join(", ")}.`);
        return null;
      }
      const goal = rest.join(" ").trim();
      if (!goal) { ui.error(`Say what the team should work on: /team ${roles.join(",")} <the task>.`); return null; }

      await agent.prepareLifecycle(); // a teammate's edits are hooked and checkpointed like any other
      const team = createTeam({ spawn: (options) => agent.spawnSubagent(options), config, ui, board, goal });
      // Esc already stops a turn by aborting agent.abort, so a team borrows the same
      // handle rather than inventing a second way to interrupt.
      const controller = new AbortController();
      const previous = agent.abort;
      agent.abort = controller;

      ui.out.blank();
      ui.notice(`${roles.length} teammate${roles.length === 1 ? "" : "s"} on: ${ui.truncate(goal, 60)} — ${pipeline ? "one after another, each briefed with the reports before it" : `up to ${concurrencyOf(config)} at once`}.`);
      let results = [];
      try {
        const jobs = roles.map((role) => ({ role, prompt: goal, label: role }));
        results = pipeline
          ? await team.pipeline(jobs, { signal: controller.signal })
          : await team.parallel(jobs, { signal: controller.signal });
      } finally {
        agent.abort = previous;
        agent.mergeUsage(team.usage.total);
      }

      ui.out.blank();
      for (const result of results) {
        ui.heading(result.role);
        if (result.ok) ui.out.line(ui.markdown(result.text || "(this teammate reported nothing)"));
        else ui.error(result.error);
        ui.out.blank();
      }
      const summary = team.report();
      for (const line of summary ? summary.split("\n") : []) ui.out.line(`  ${t.faint(line)}`);

      // The reports go into the conversation as well as onto the board: a team whose
      // work the model cannot see is a team the user has to summarise by hand. The
      // acknowledgement after it keeps the roles alternating, which some providers
      // insist on.
      const reported = results.filter((result) => result.ok && result.text);
      if (reported.length) {
        agent.messages.push({
          role: "user",
          content: [
            `I ran a team of sub-agents on: ${goal}`,
            "",
            ...reported.map((result) => `── ${result.role} ──\n${result.text}`),
            "",
            "Work from these reports rather than repeating what they did.",
          ].join("\n"),
        });
        agent.messages.push({
          role: "assistant",
          content: `Read the ${reported.length} team report${reported.length === 1 ? "" : "s"} above. Tell me what you would like done with ${reported.length === 1 ? "it" : "them"}.`,
        });
      }
      const done = results.filter((result) => result.ok).length;
      ui.out.blank();
      ui.notice(`${done} of ${results.length} teammate${results.length === 1 ? "" : "s"} finished.${reported.length ? " Their reports are in this conversation and on the board." : ""} /team shows the board.`);
      agent.contextStats = null;
      await measure();
      drawStatus();
      return null;
    }

    case "exit": case "quit":
      return "exit";

    default:

      ui.error(`Unknown command "/${command}". Type /help for the list.`);
      return null;
  }
}




// One line for /status: the dollar estimate, or a plain word when the model is
// local or has no known rate, so the row never reads as a misleading "$0.00".
function costLine(agent) {
  const cost = agent.cost();
  if (!cost.known) return t.ok("free (local model)");
  return `${formatCost(cost.usd)}  ${t.faint("(estimate)")}`;
}

async function latestBackup(workspace, filter) {  let entries;
  try { entries = await fs.readdir(workspace.backupsDir); } catch { return null; }
  const wanted = String(filter ?? "").trim().toLowerCase();
  const candidates = entries
    .filter((name) => !wanted || name.toLowerCase().includes(wanted.replace(/[\\/]/g, "_")))
    .sort()
    .reverse();
  for (const name of candidates) {
    const separator = name.indexOf("__");
    if (separator === -1) continue;
    const relative = name.slice(separator + 2).replace(/_/g, "/");
    const guess = path.join(workspace.primary, relative);
    const file = path.join(workspace.backupsDir, name);
    const target = (await workspace.stat(guess)) ? guess : await findByBasename(workspace, path.basename(relative));
    if (target) return { file, target, name };
  }
  return null;
}

async function findByBasename(workspace, base) {
  for await (const entry of workspace.walk({ maxFiles: 8000 })) {
    if (path.basename(entry.abs) === base) return entry.abs;
  }
  return null;
}

function initTemplate(workspace, tree) {
  return `# Project brief for ${PRODUCT.name}

${PRODUCT.name} reads this file at the start of every session. Keep it short and
factual; anything written here is treated as a standing instruction.

## What this project is

One or two sentences describing the project and who uses it.

## How to run it

\`\`\`bash
# install
# start
# test
\`\`\`

## Conventions

- Language and framework versions that must not change.
- Formatting and linting rules the agent should follow.
- Directories that are generated and must never be edited by hand.

## Layout

\`\`\`
${tree || path.basename(workspace.primary)}/
\`\`\`
`;
}

function complete(line, workspace) {
  const text = String(line ?? "");
  if (text.startsWith("/") && !text.includes(" ")) {
    const hits = COMMANDS.map((command) => command.name.split(" ")[0]).filter((name) => name.startsWith(text));
    return [hits.length ? hits : COMMANDS.map((command) => command.name.split(" ")[0]), text];
  }
  const mention = text.match(/(?:^|\s)@([^\s]*)$/);
  const slash = text.match(/^\/(?:add|drop|diff|undo)\s+([^\s]*)$/);
  const fragment = mention?.[1] ?? slash?.[1];
  if (fragment === undefined) return [[], text];
  return [pathCompletions(fragment, workspace), fragment];
}

let completionCache = { key: "", entries: [] };

function pathCompletions(fragment, workspace) {
  const dir = fragment.includes("/") ? fragment.slice(0, fragment.lastIndexOf("/") + 1) : "";
  const key = `${workspace.primary}|${dir}`;
  if (completionCache.key !== key) {
    completionCache = { key, entries: readDirSync(path.join(workspace.primary, dir), dir) };
  }
  return completionCache.entries.filter((entry) => entry.startsWith(fragment));
}

function readDirSync(absolute, prefix) {
  try {
    // Synchronous on purpose: readline's completer cannot await.
    return readdirSync(absolute, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith("."))
      .slice(0, 200)
      .map((entry) => `${prefix}${entry.name}${entry.isDirectory() ? "/" : ""}`);
  } catch { return []; }
}

async function loadHistory(rl, config) {
  try {
    const body = await fs.readFile(config.paths.history, "utf8");
    const lines = body.split("\n").map((line) => line.trim()).filter(Boolean).slice(-(Number(config.historyLimit) || 500));
    if (rl.history) rl.history = lines.reverse();
  } catch { /* no history yet */ }
}

async function saveHistory(rl, config) {
  try {
    const lines = [...(rl.history || [])].reverse().filter(Boolean).slice(-(Number(config.historyLimit) || 500));
    await fs.mkdir(path.dirname(config.paths.history), { recursive: true });
    await fs.writeFile(config.paths.history, `${lines.join("\n")}\n`, "utf8");
  } catch { /* history is best-effort */ }
}

async function readProjectContext(workspace, config = {}) {
  const parts = [];
  // NASTIK.md is memory's own root file. When memory is on it is loaded, budgeted and
  // labelled there, so reading it again here would only pay for it twice.
  const wanted = config.memory === false ? CONTEXT_FILES : CONTEXT_FILES.filter((name) => name !== "NASTIK.md");
  for (const root of workspace.roots) {
    for (const name of wanted) {
      try {
        const body = await fs.readFile(path.join(root, name), "utf8");
        if (body.trim()) parts.push(`--- ${name} (${path.basename(root)}) ---\n${body.trim().slice(0, 8000)}`);
      } catch { /* not present */ }
    }
  }
  return parts.join("\n\n");
}

export default { startRepl, historyMatches, approvalOptions, typedApproval, KEY_HELP };
