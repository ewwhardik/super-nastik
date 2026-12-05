# Super Nastik — the desktop app

The same coding agent as the terminal, in a window. Not a port and not a rewrite: the app loads
`cli/src` directly and runs it in its own process, so a turn here goes through the same agent
loop, the same tools, the same approvals, the same memory, standing instructions, recall index
and learned playbooks as `super-nastik` on the command line. Change one, and both change.

Published by Nastik AI.

## There is no server, and nothing to pay for

Worth saying plainly, because it looks like the kind of product that would have one. Electron's
main process *is* Node, so the agent core is loaded with a plain `import` — there is no socket,
no port, no localhost service, no account and no hosting bill, now or later. The only request
that leaves the machine is the call to whichever model provider your own API key belongs to.
Point it at Ollama and even that stays on your desk.

## Running it

```sh
cd app
npm install          # electron and electron-builder, both pinned
npm start            # the app
npm run dev          # the same, with devtools, the menu bar and output echoed to the terminal
npm start -- --folder=D:\work\my-project
```

The app opens on the folder it had last time. With none remembered it shows a welcome panel and
asks for one, because an app started from an icon has no meaningful working directory. The folder
you choose is the boundary: every tool call is contained to it by the same workspace code the
terminal uses.

## What is in the window

A header carrying the product name, the open folder, and live chips for provider and model,
mode, context used, turns and money spent. A transcript in the middle: your messages, the
model's prose rendered as markdown with coloured code fences, and each tool call folded into a
card you can open. A side panel with the full dials, a security card described below, the five
stores that outlive a turn — the learning loop, standing instructions, recall, the body,
background work — each shown as on or off with the command that reports on it, and an About
section. A prompt at the foot that grows as you type, remembers what you sent with the arrow
keys, and offers the command list as soon as you type `/`.

Every slash command the terminal has works here, because the window calls the same
`handleCommand`: `/status`, `/cost`, `/model`, `/mode`, `/theme`, `/memory`, `/soul`, `/learn`,
`/recall`, `/soma`, `/jobs`, `/skills`, `/checkpoints`, `/team`, `/audit`, `/range`, `/hack`,
`/tune` and the rest.
Their output is shown as written, in columns, because it was laid out for reading. `/theme`
repaints the window as well as the terminal — the palette is generated from the same `THEMES`
table, handed to the page as CSS custom properties.

## Watching it work

A tool call is drawn as it happens rather than reported after the fact. The terminal's three
renderers — the call, its result, its output — tee what they were told to a watcher, and this app
installs one, so a call arrives as structure instead of as rows of text. The window opens a card
the moment a tool starts, with a dot that breathes while it runs, a pill saying whether the call
reads, writes or runs something, and the tool's own one-line summary of what it was pointed at. A
parallel batch labels each card with its place in it. When the result comes back the same card is
resolved where it stands: the dot fills green or red, the label becomes the summary — with the
time beside it only when the call took long enough for that to be worth reading — and a failure
opens itself, because the reason is the point of the card. What came back is folded in underneath,
coloured as source when the core said what language it is.

The contract is one line long: a watcher that takes a call returns true, and nothing is printed.
That is the same contract the output sink already had, and it is what stops a window drawing every
call twice — once as a card, once as the text of a card. A watcher that throws drops itself and
the call falls back to text, because a front end that cannot draw a call is a reason to show the
words, not to lose them.

Bodies are cut in the core, which is the last place that can see a whole tool result and the last
place before it crosses the bridge: four hundred lines or forty thousand characters, always on a
line boundary, and the card says how many lines it is not showing rather than leaving you to
guess. Reading a large file is an ordinary thing to do, and moving all of it through IPC to draw
something you will fold shut is not.

The side panel keeps a rail of every file the session touched, newest first, marked with `+n -m`
where a write reported it and read counts where it only looked. Opening a different folder clears
it, because carrying it over would credit this session with changes to a project it is no longer
looking at.

An approval is a dialog with three buttons rather than a keypress: allow once, always allow this
kind, or refuse. A write shows the real diff — the changed lines and the few around them, numbered,
signed and tinted, with only the hunks travelling rather than the whole file. Refusing is an
answer, not a cancellation: the turn carries on and the model is told it was refused. Escape
refuses. Closing the window mid-question refuses everything outstanding, so a lost window can
never read as a hang.

Everything that moves has a still counterpart under `prefers-reduced-motion`. A call that has been
running for a minute still has to look different from one that finished, so the ring the dot would
have pulsed with is simply left on.

Keys worth knowing: Enter sends, Shift+Enter makes a new line, `/` opens the command list,
Tab or Enter takes the highlighted one, Up and Down walk your history from an empty prompt, and
Ctrl+K puts the cursor back in the prompt from anywhere.

## The security work, in the window

The side panel carries a security card: a hack mode switch, a field for a live target, a severity
floor, a deep-pass tick, and two buttons — Audit and Range. Everything behind them is the code
`/audit`, `/range` and `/hack` run in the terminal. The window supplies fields instead of flags,
and they are turned back into flags so `parseAuditFlags` is the thing that validates them; an
unknown severity is refused by the same line that refuses it on the command line.

The switch goes through `/hack on` rather than setting the mode itself, so the posture, the tool
set and the cached briefing all change together. A toggle that assigned the mode would leave the
model reading yesterday's system prompt. Hack mode widens a narrowed tool set rather than
accepting it — an audit with the audit tools withheld does not find less, it invents more.

An audit reads the code in the open folder and nothing else unless you name a host, and naming
one is not enough. Typing a hostname into the field asks for a probe; a dialog then asks you to
type that hostname again, and the window sends back exactly the characters you typed. Whether
they authorize anything is decided in the core, by the same comparison the terminal makes, so
there is one place in the whole product where a live target becomes allowed and neither front end
can widen it. Everything that is not an exact match — the Skip button, Escape, closing the
window, or the run ending — sends the empty string, which cannot match a hostname, and the audit
falls back to reading code. When that happens the report says so above the findings, because a
run captioned with a host it never reached would be a lie in the one place it matters.

The trace streams into the transcript line by line as the terminal prints it, because an audit
that shows only a verdict is an audit you cannot check. The findings do not: the window draws
them from the report object — severity pills on the core's own ladder, a confidence score, the
file and line, why it matters, what an attacker gets, the fix, the shared root cause where
several findings have one, and the snippet. One run, two renderings, and no way for them to
disagree. Every value goes in through `textContent`: a finding quotes your code and carries a
justification written by a model, and neither is something this window should parse as HTML.

Range is the audit auditing itself — the detectors turned on bugs the product plants for them,
scored as detected, misclassified or missed, with a meter for the rate and a note naming the
rules nothing plants for yet. It executes nothing, writes nothing and contacts no host, which is
why it is a button rather than a command with flags.

## How it is put together

```
app/
  src/main.js       the Electron main process: one window, the IPC surface, external links
  src/core.js       the agent core in this process — stores, approvals, vitals, tool events, the sink
  src/preload.cjs   the bridge: thirteen named actions and one subscription, nothing else
  ui/index.html     the page, under a strict content security policy
  ui/style.css      the whole look, built on the palette core.js generates
  ui/app.js         the renderer: presentation only
  ui/markdown.js    markdown and syntax colouring for text nobody vouched for
  scripts/check.js  71 checks: parsing, byte hygiene, the wiring, the renderer, this README
  scripts/dom.js    just enough DOM to test the renderer in Node
  scripts/live.js   16 steps: a real turn, a real audit and the real range, with no Electron
```

The renderer is buildless — plain ES modules, no bundler, no framework, no network. `preload.cjs`
is CommonJS on purpose: a sandboxed preload has no module loader.

## The rules this app keeps

The window is treated as untrusted, because it draws text nobody vouched for. It runs sandboxed
with context isolation, no Node integration and no module system; it cannot navigate away from
the bundled page or open a second window; its content security policy allows nothing remote and
no inline script, style or event handler. The bridge exposes named actions, never a channel the
page can choose. A link in the transcript is handed to the system browser by the main process.

Nothing in `ui/` builds an HTML string, and `innerHTML` appears nowhere: the markdown renderer
builds real nodes and every piece of text goes in through `textContent`, so a `<script>` in a
file the agent read is a paragraph. Only `http` and `https` become links.

A click never widens what the agent may do. Paths are still contained to the open folders, the
shell denylist still applies in every mode, and an approval still has to be answered before the
tool runs — all in the main process, on the same code paths the terminal uses.

The dependency fence: `cli/` has zero dependencies and keeps them, `app/` may have them and
pins them exactly, and nothing in the core imports the app. Tests fail the build if any of the
three stops being true.

An Electron app is a browser you ship, so the pin is a security decision rather than a
preference. Electron patches only its newest three stable majors, and everything older keeps
whatever Chromium and V8 holes were published after it fell out of that window. The app is on
`electron` 43.4.1 and `electron-builder` 26.15.3, and a check refuses any pin below Electron 41
so the version cannot quietly rot again. After changing either pin, run `npm install` to refresh
`package-lock.json` and fetch the matching Electron binary.

## Verifying it

```sh
npm run check        # app: 71/71 — parsing, no control bytes, the wiring, the renderer
npm run live         # live: 16/16 — a real turn, a real audit and the range, in plain Node
npm run verify       # both
```

`check.js` cross-checks the four files that have to agree: every element id the renderer looks
up exists in the page, every bridge action it calls is exposed by the preload, every channel the
preload can invoke has a handler in the main process, and every event the main process sends has
a handler in the window. Drift between them fails the run instead of showing up as a dead button.
It also holds the security surface to its rules: the authorization comparison must be in the
core, the window may only send what was typed or nothing at all, no severity rung may be drawn
without a colour, and nothing in `ui/` may assign `innerHTML`. The live view has rules of its own
there: every tool event the core emits must be taken by the watcher and returned true, a card must
be resolved in place rather than appended a second time, `capOutput` must cut on a line boundary
and report what it dropped, and no animation may loop forever without a still counterpart in the
reduced-motion block. The chat surface is held to three more: the three columns must each be
foldable and the transcript must never be the column that folds, every picker and switch under the
prompt must have a style — including the two states that show themselves with an edge or a moved
knob rather than with colour alone — and no control may write a setting itself instead of running
the slash command that owns it.

`live.js` proves the product works rather than merely lines up: it starts a mock model server on
localhost, opens a scratch folder, takes an `edit_file` call through an approval, checks the file
on disk changed, watches the call arrive as a card with a diff the window could draw, reads a file
and checks the contents reached that card and were not streamed beside it, runs `/status`, reads
the dials, turns hack mode on and off, audits a folder with a hole planted in it and checks the
report is something a window can draw, runs the range and checks it wrote nothing, and shuts the
background work down again. One step exists for the case that matters most: it answers the
authorize dialog with the wrong hostname and proves the run reached no host, still reported on the
code, and still remembers what was asked for. It redirects `HOME` first, so it never reads or
writes the settings of whoever runs it.

The core's own suites still apply and are the larger part of the evidence: `node test/check.js`
and `node test/run.js` in `cli/`.

## Not here yet

Per-hunk diff review — the window shows a write as a real diff and answers it whole, where the
terminal lets you accept one hunk and refuse the next. An editor pane and a terminal pane. The
packaged installer, which is the next piece of work. The design note behind all of this, including
what was decided and why, is `cli/IDE.md`.

Built by Nastik AI. Developed by Hardik.
