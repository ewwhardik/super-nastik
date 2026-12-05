# The desktop app

**Decided, not ideation.** An earlier draft of this file weighed three shapes and recommended
an editor extension. That is superseded: the product gets a **desktop application**, built
with Electron, that loads the existing agent core directly. This document is the plan.

Super Nastik is published by Nastik AI. This is the same product wearing a window.

---

## 1. The idea in one paragraph

Super Nastik is already an agent core with a terminal attached, not a terminal program with an
agent inside it. `src/agent.js` takes a config, a workspace and an `io` object, and
`agent.send(text)` runs a whole turn without caring what draws it. The desktop app is a second
front end on that same core: the same conversation, the same tools, the same approvals, the
same memory and standing instructions and recall index and learned playbooks — drawn with a
real editor, a real terminal and a real diff view instead of a grid of characters. The CLI
keeps existing and keeps its zero-dependency promise. The app is a separate package where
dependencies are welcome, because that is what buys the speed and the showcase.

## 2. There is no server to pay for

Worth stating plainly, because it nearly cost us the architecture. In this design the word
"server" never meant a machine somebody rents. It meant a process on the user's own computer.

With Electron there is not even a socket: the agent core runs in the app's own main process,
which *is* Node, and talks to the window over Electron's internal IPC. Nothing is hosted, no
domain is registered, no account exists, no request leaves the machine except the one the user
already makes — the call to whichever model provider their own API key belongs to. Point it at
Ollama and even that is free. **Hosting cost of this product: zero, permanently.** That is not
a concession; it is the product's whole position.

## 3. Why Electron, and why not the other three

| Shape | Why not |
| --- | --- |
| **Electron** | **Chosen.** The agent is Node ESM, and Electron's main process is Node, so the core loads with a plain `import` — no port, no protocol, no second copy of the state directory. It also produces the Windows `.exe` that is wanted anyway. |
| Tauri | Smaller binaries, but the agent is Node. It would mean shipping a Node sidecar and installing a Rust toolchain to arrive back where Electron starts, and the sidecar reintroduces exactly the local-socket plumbing Electron lets us skip. |
| An editor extension | Highest reach, lowest cost, and we do not own the surface. The UI budget is whatever the host allows, and "better showcase" is the requirement — so the surface has to be ours. |
| A fork of VS Code | What Cursor and Windsurf did. Total control, and the largest permanent cost on the list: upstream rebases forever, signing, an update channel, and Open VSX instead of Microsoft's marketplace. Wrong bet before any of this is proven. |

The deciding sentence: three of the four options spend their first month on plumbing that has
nothing to do with the agent. Electron spends its first month on the window.

## 4. The dependencies, and what each one buys

Every one of these lives in `app/package.json`, pinned to an exact version. `cli/` gains
nothing and keeps its promise.

| Package | What it draws | Why not hand-rolled |
| --- | --- | --- |
| `electron` | The window, and a Node main process to run the core in | It is the decision above |
| `electron-builder` | The NSIS installer and the portable `.exe` | Code signing, update metadata and per-platform packaging are not a weekend |
| `@xterm/xterm`, `@xterm/addon-fit` | The embedded terminal pane | Terminal emulation done properly is a multi-year project; this is the one everybody uses, including VS Code |
| `node-pty` | A real pty behind that pane, so interactive commands work | The only native module in the list, and the only real build risk |
| `@codemirror/*` and `@codemirror/merge` | The editor and the side-by-side diff, per hunk | An editor with syntax highlighting, folding and a merge view is the second multi-year project on this page. It also brings a vim mode, which retires `vim.js` |
| `markdown-it` | The transcript | Rendered with HTML disabled — see section 8 |
| `motion` | The animation the web client already commits to | Small, and consistency with `nastik-ai/public` matters more than saving it |

Three of those — terminal emulation, an editor with a merge view, a Markdown renderer — are
each a large project done properly and a liability done badly. That is precisely what the
dependency budget is being spent on, and it is why the app can be worth looking at in weeks
rather than in a year.

## 5. What travels from the CLI unchanged

The split is unusually clean, because the terminal was always kept in its own files. These are
already headless — they read the filesystem, the config and the model, and they return data:

`workspace.js` (attached folders and path containment), `config.js`, `providers.js`,
`prompt.js`, `tune.js`, `repair.js`, `context.js`, `pricing.js`, `mcp.js`, `team.js`,
`memory.js`, `skills.js`, `learn.js`, `soul.js`, `recall.js`, `jobs.js`, `soma.js`,
`hooks.js`, `checkpoints.js`, `session.js`, `diff.js`, all thirty-nine tools under
`src/tools/`, and the whole of `src/security/`.

That is most of the product, and it is why the app is a front end rather than a second
codebase. It is also why the app is not allowed to fork any of it: a bug fixed in `cli/`
must be a bug fixed in the app on the next build.

## 6. What the app draws for itself

Every one of these files is a decision about a grid of characters, and the app re-solves each
in its own idiom rather than porting it: `theme.js`, `highlight.js`, `ui.js`, `screen.js`,
`scrollback.js`, `viewer.js`, `palette.js`, `compose.js`, `vim.js`, `window.js`.

Three of them get a better answer rather than a translated one. The command palette becomes a
real palette with fuzzy search over the same command list. `vim.js` becomes CodeMirror's vim
mode, which is a relief. `highlight.js` becomes CodeMirror's languages.

One of them travels in spirit: `theme.js` holds the palette the whole product is coloured
with, and those colours become CSS custom properties, generated from the same source, so the
terminal and the app are visibly one product rather than two that agree.

## 7. The one refactor that has to come first

**Extract a headless command layer from `repl.js`.** It is the largest file in the project and
it carries two jobs: it owns the terminal, which the app does not want, and it is also the only
caller of a great deal the app does want — `learning.propose`, `soul.accept`, `recall.search`,
`jobs.run`, `checkpoints.rewind`, the tuning proposals, the session list. Every slash command
today parses its arguments, does the work and prints the result in one function body. The app
cannot reach any of that without duplicating it.

Each command becomes a function taking parsed arguments and a context, returning a result
object. `repl.js` keeps one renderer per command and becomes a thin skin. The app writes its
own renderer against the same results. Guarded by the eighty integration tests, the unit suites
and the pty suite, and the definition of done is that a terminal user cannot tell it happened.

**Turn output into events.** Today `agent.js` calls `ui.out.line(...)` and
`ui.streamRenderer(...)` as the answer arrives. It should emit events — a token of prose, a
tool starting, a diff proposed, a plan updated — with the terminal as one subscriber that
happens to draw them.

There is a cheap shortcut worth knowing about and not worth stopping at. `ui.setSink(fn)`
already tees every line the product writes, and the integration tests use exactly that to
assert on what a command printed; the app could ship a working transcript on day one from sink
capture alone. But a sink hands over *rendered* text with the colour stripped. That is enough
for a transcript pane and useless for "open this in the merge view", so the order is: tool
calls and diffs become structured events first, prose stays Markdown text last, because
Markdown is already the right wire format for prose.

**What was actually done, and what is still owed.** The shortcut was taken, deliberately: the
app in `../app` captures the sink and calls `repl.handleCommand` directly, which is why it had
every slash command on its first day and why the split above has not happened.

Half of the order above has since been walked properly. `ui.setWatcher(fn)` is the sink's
counterpart for tool calls: the three renderers — the call, its result, its output — offer what
they were told as an object before they draw a row of it, and a watcher that returns true has
taken the call, so nothing is printed. The app installs one and turns it into three events with an
id shared between them, which is what lets the window draw a card it animates and resolves in
place rather than a paragraph of terminal text. Diffs went with them: an approval carries the
grouped hunks, so the window renders the change itself. Six unit tests hold the contract in the
terminal, eight checks and four live steps hold it in the app, and with no watcher installed it
costs one null check, so the terminal is byte-identical to what it was.

What is still owed is narrower than it was. The window answers a whole approval rather than a hunk
of one — it now has the hunks to draw, and no way to answer them one at a time. Command results
are still rendered text rather than result objects, so the app cannot lay `/status` out
differently from the way the terminal does. The split is therefore still real work, not an
abandoned idea, and the phase it unblocks is section 10's phase 3.

## 8. The channel between the window and the core

`contextBridge` in a preload script. `ipcRenderer.invoke` for requests, `webContents.send` for
notifications. No socket, no port, no token, because there is no network in the picture at all.

The vocabulary is still worth defining as a protocol rather than as ad-hoc channel names, so
that if a socket is ever wanted — a second window, a workspace on another machine — the
transport changes and nothing else does.

**Window to core, requests.** `session/open` (attach to a workspace, resume or start),
`turn/send` (one message with whatever context is attached), `turn/stop` (what escape does
today), `command/run` (any slash command, headless, returning the result object),
`context/attach` (this file, this selection), `approval/answer`, `config/set` (the same
session, project and global scopes), `checkpoint/rewind`.

**Core to window, notifications.** `turn/phase` (thinking, requesting, running a tool, round
*n*), `turn/text` (a delta of Markdown), `turn/thinking`, `tool/start` and `tool/end` (name,
arguments, one-line summary, duration, whether it worked), `edit/proposed` (a path and its
hunks), `plan/updated`, `status/vitals` (the four soma dials, tokens, window remaining, cost),
`notice` (everything `ui.notice` says today, including finished background jobs).

**Core to window, requests.** The inversion that separates an agent in an editor from a chat
box beside one: `buffer/get`, `selection/get`, `save/all`. The agent asks what the user is
actually looking at instead of being told.

**New tools, in a new group.** `open_buffer`, `read_selection`, `reveal` and
`apply_workspace_edit` belong to an `editor` group registered only when the front end
advertises the capability. No new machinery: `registerTool` and `unregisterTools` in
`src/tools/index.js` exist so tools can appear at runtime, which is how MCP tools already come
and go.

**The security rules are not optional, because this window has a filesystem behind it.**

`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. The renderer never gets
`require` and never gets `fs`. A strict CSP with no remote origins; every asset ships inside
the app, and nothing is loaded from a CDN. `will-navigate` and `setWindowOpenHandler` both
refuse, so external links open in the system browser. The renderer asks for actions by name and
never hands over a path or a command the main process does not re-validate through
`workspace.js` containment and `screenCommand` — the shell denylist applies in the app in every
mode including `yolo`, through the same code path. Model output, file contents and tool output
are untrusted text: `markdown-it` runs with HTML disabled, and nothing arriving from the window
is treated as an instruction from the user.

## 9. The surfaces, each with the rule it obeys

**The conversation.** Markdown, with tool calls collapsed to one line each and expandable. The
rule: it is the same transcript. A session started in the terminal at lunchtime opens here in
the afternoon and carries on.

**Diff review.** The per-hunk approval already in the terminal, in a CodeMirror merge view with
accept and reject per hunk. The rule, unchanged: nothing reaches a file without a visible diff
first.

**The approval modal.** Names the risk, shows the exact command, offers once, always and no.
The rule: a denied command is not clickable. Clicks are cheaper than typing, so approval
fatigue is a worse hazard here than in a terminal — which is exactly why the risk word stays.

**The status strip.** Mood, temperature, context window and cost, from the same
`soma.report()` and `agent.cost()` that `/soma` and `/cost` read. The four dials get to be
actual dials here. The rule survives the upgrade: it says something only when it has something
to say, which is why the terminal shows the mood word only when it is not the ordinary one.

**The timeline.** Checkpoints as a list you rewind to — `/checkpoints` and `/rewind` with dates
instead of ids.

**The plan panel.** Whatever `update_plan` last produced, live.

**The queues.** Learned playbooks awaiting a decision, standing instructions awaiting a
decision, memory notes. A small panel rather than a feature, because `/learn` and `/soul
pending` were designed from the start as accept-or-refuse lists: the agent proposes and never
applies. Two buttons finish the design.

**The terminal.** Embedded, not reimplemented. The CLI keeps existing and stays the better tool
for some sessions.

## 10. Build order

Each phase has to be worth having on its own. If one is not, that is where to stop.

**Phase 0 — the split.** The headless command layer out of `repl.js`, and the event channel in
`agent.js`. Nothing in `app/` yet. *Done when:* the terminal behaves identically and both
`node test/check.js` and `node test/run.js` are green.

**Phase 1 — the window.** `app/` with Electron, the preload bridge, a transcript pane and a
prompt. *Done when:* one complete turn runs end to end against the mock provider.

**Phase 2 — hands.** The terminal pane on xterm and node-pty, and the approval modal. *Done
when:* a command can be run, approved and watched without leaving the window.

**Phase 3 — the diff.** CodeMirror's merge view, per hunk, wired to `edit/proposed`. *Done
when:* a real change is proposed, reviewed hunk by hunk and accepted.

**Phase 4 — the panels.** Status strip with the dials, plan, timeline, queues.

**Phase 5 — the executable.** `electron-builder`, an NSIS installer and a portable `.exe`.

### Where this actually stands

Phase 1 is built and verified: `../app` runs one window with the core in its own process, a
transcript, a prompt with the command list, the dials, an approval dialog and every slash
command, proved by 61 static checks and 16 real steps in `app/scripts/live.js`. Phase 4's status
strip came with it, because the dials were already in `agent.report()`.

Half of phase 3 arrived early and without CodeMirror. Tool calls reach the window as structured
events and are drawn as cards it animates and resolves in place; a proposed write crosses the
bridge as grouped hunks and is drawn line by line, numbered and signed. What is missing is the
answering: the window accepts or refuses the whole change, where the terminal takes it a hunk at
a time. That is a smaller piece of work than the phase was written as, and it no longer needs a
merge-view dependency to finish.

Phase 0 was skipped rather than finished — see section 7 — and phases 2 and 5 are not started.
One thing phase 1 was asked to decide and did not: the state-directory lock in section 11. A
terminal and a window in the same folder still write the same files, and nothing yet stops them.
That is the first correction to make.

## 11. Risks, and the honest unknowns

**`node-pty` is a native module.** It has to be rebuilt for each Electron version, and on
Windows that has historically been the step that goes wrong. If it fights back, phase 2 ships
with a `child_process` pipe instead and loses only interactivity — a fallback worth keeping
even after the pty works, because the pane should degrade rather than fail.

**Bundle size.** An Electron app is a browser in a folder: expect roughly 150 MB installed. That
is the price of the decision in section 3 and it was paid deliberately for development speed. It
is also the one thing a Tauri rewrite would fix, if it ever becomes the binding constraint.

**Two front ends on one state directory.** Sessions, checkpoints and the recall index are files,
and a terminal and a window writing them at once will corrupt something eventually. The cheapest
honest answer: a lock file in `.super-nastik/`, taken by whichever starts first, and a CLI that
finds the app already attached to this workspace either joins it or says so and refuses to
write. Decide this in phase 1, not in phase 4.

**More untrusted text.** A window feeds the agent far more attacker-controlled content than a
terminal does: file contents, task output, whatever is on the clipboard. The rule the hooks
already follow — payloads reach a command through environment variables and stdin, never
interpolated into a command line — applies to everything the window sends.

**The split itself.** `repl.js` is the most used file in the product and the one with the most
behaviour only a person notices. The tests cover a great deal of it but not the feel of it.
Expect a fortnight of small corrections after phase 0 and do not schedule around their absence.

**Scope.** The CLI is the thing that works today. Phase 0 improves it whether or not the app
ever ships, which is the main reason it is first.

## 12. Not in scope

No browser automation, no voice, no vision — the same three left out of the learning and memory
work, for the same reason: they are separate products wearing this one's clothes. No cloud sync,
no accounts, no multiplayer, no telemetry, and no editor core of our own — CodeMirror is the
editor. Local-first, single-user, one machine.

---

The window in `../app` is built against this document and verified without one; what it still
owes is section 7's split and section 11's lock, in that order, and nothing in `cli/` changes
behaviour for anyone until each lands with both test runners green.

Built by Nastik AI.





