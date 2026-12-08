# Super Nastik

A local terminal coding agent for your own models.

```
 ___ _   _ ___ ___ ___    _  _   _   ___ _____ ___ _  _
/ __| | | | _ \ __| _ \  | \| | /_\ / __|_   _|_ _| |/ /
\__ \ |_| |  _/ _||   /  | .` |/ _ \\__ \ | |  | || ' <
|___/\___/|_| |___|_|_\  |_|\_/_/ \_\___/ |_| |___|_|\_\
```

Published by **Nastik AI**. Developed by **Hardik**.

---

## About

Super Nastik is a coding agent that runs entirely in your terminal. You attach one
or more folders, describe what you want in plain language, and the agent works on
the real files: it reads them, searches them, edits them, and runs your build or
test command to check its own work.

The point of Super Nastik is that the model is yours. It was built for people
running a model locally through Ollama, LM Studio, llama.cpp or vLLM, where no
code and no prompt ever leaves the machine. The same agent also works with a
hosted API when you want more capability for a session, so you can move between a
local model and a frontier model without changing how you work.

Nothing happens behind your back. Every file change is shown as a diff and every
shell command is shown as the exact command line, and neither is applied until you
approve it. Destructive commands are refused outright, whatever the model asks for
and whatever permission mode you are in. Every file the agent overwrites is copied
into `.super-nastik/backups/` first, so `/undo` can always put it back.

It also gets better at your project rather than starting from nothing each time.
Standing facts, the playbooks you have written down, the commands you want run
around an edit, a snapshot of every file before it is changed and the transcript of
every session all live in plain text in `.super-nastik/` beside your code — readable,
committable, and deletable.

Super Nastik has no runtime dependencies. It is a single npm package built on the
Node.js standard library, which means there is no install tree to audit and
nothing to break when a transitive dependency changes.

---

## What it can do

**Understand a codebase.** It lists folders, matches files by glob, searches
contents by regular expression, and reads files with line numbers so it can refer
to exact locations. On start-up it is given a compact tree of every attached
folder, so it knows the shape of the project before it reads a single file. Beyond
plain search it can outline a file's classes and functions, find where a symbol is
declared, list every reference to it, and report what a file imports and what
imports it — so it can answer "what would this break?" without reading everything.

**Know a name from a word that looks like it.** Those four tools do not grep. Super
Nastik carries its own readers — a hand-written lexer and binding resolver for JavaScript,
TypeScript and JSX, a second pair for Python, and one cross-file index over both that
follows every relative import to the file it really lands on, trying the extension swaps
and index files that Node and TypeScript try, resolving a dotted Python module to the file
or the `__init__.py` it means, and naming a bare specifier as the package it is rather than
pretending to resolve it. There is no language server to install and no dependency to
trust. So `find_references` gives you the uses of *that* binding and not every line the
word appears on: a local shadowing an import is excluded, a string or a docstring that
happens to spell the name is excluded, and the declaration is marked as the declaration.
When you are about to rename or delete something, that is the difference between a list you
can act on and a list you have to read.

**Rename the binding, not the word.** `rename_symbol` plans a rename on that index and shows
you the plan before it writes: the declaration, every use that resolves to it, and every file
that imports it under the old name. The comment that mentions the name, the string that
spells it, the property of an unrelated object and the local inside another function that
shadows it are all left alone, because none of them is that binding. Shorthand is expanded
rather than replaced — `{ total }` is one word doing two jobs, so it becomes
`{ total: subtotal }` and the property keeps its name. A module that passed the name on keeps
offering it, so its own importers never see the change: `export { total }` becomes
`export { subtotal as total }`. An importer that renamed it locally is left with the request
it wrote. Everything goes in one write behind one approval, or nothing does: a rename that
landed in three files out of four is worse than either answer, so a name that already binds
in scope, a file that does not read cleanly, or an ambiguous target refuses the whole plan
and changes nothing. The places the index cannot follow — `require()`, an `import()` whose
specifier is built at run time, `export * from`, a name read off a namespace import — are
listed by file and line for you to check, rather than quietly rewritten or quietly skipped.
`move_file` works the same way in the other direction: it re-bases the imports inside the
file it moved and the imports elsewhere that pointed at it, keeping each specifier in the
style it was written in. Both are for JavaScript and TypeScript, and both refuse a Python
file by name rather than half rewriting it: in Python a name can be reached through
`getattr` or a string handed to `importlib`, and a module's own dotted name is what its
importers wrote down, so the rewrite would be a guess. You are pointed at
`find_references` and told to make that change yourself.

**Catch what an edit broke while it is still holding it.** A syntax check answers one
question, and a great many broken edits parse perfectly: the import whose file was renamed
away, the name taken from a module that no longer exports it, the binding declared twice,
the export deleted while four other files still ask for it by name. After every write to a
JavaScript, TypeScript or Python file those are read straight off the index and returned in
the same tool result as the write, each one with a line to open. What is checked follows the
language rather than the other way round: a duplicate declaration is a fault in JavaScript
and a normal Python idiom, so it is reported in one and not the other, and an import a Python
file never uses is reported except in the two places convention forbids saying it — an
`__init__.py`, which imports in order to re-export, and a name listed in `__all__`. Nothing is
reported that cannot be pointed at, and anything the index is unsure of is not reported at
all — a module with a `__getattr__` can answer for a name it never defined, so its surface is
treated as open rather than searched for holes. A gate that cries wolf gets switched off, and
then the one real fault it finds reads as noise. `postEditCheck` and `postEditCallers`
control it.

**Change code precisely.** Edits are exact string replacements, not regenerated
files, so a one-line fix touches one line. Several replacements in one file go
through as a single atomic write, behind a single approval, and either all land or
none do. It can also apply a unified diff, insert a block at a line number, and
move or delete files. You see the diff before anything is written. Whole-file
writes are there for new files, and a write that still contains
`// ... rest of the file` is rejected before it reaches the disk.

**Run your own commands.** It can run your test suite, your build, your linter,
`git status`, or a package manager — anything you would type yourself. Output comes
back to the model so it can react to a failing test instead of guessing.

**Check its own work.** `check_syntax` parse-checks what it just wrote and checks it
against the files around it, and `verify` finds and runs the project's own check,
lint, typecheck or build command from its manifest. The agent is told to do both
before claiming a task is finished, and to say so plainly when it could not.

**Read a failing test rather than guess at it.** `run_tests` runs the suite and reads
the output back as a list: the file, the line, the test's name, and the two values it
compared. It understands `node --test`, jest, vitest, mocha, pytest, `go test` and
`cargo test`, and it remembers the last run of the same command, so it can also say
which failures the last edit fixed and which it caused. When the same failures survive
three runs it says so and tells the agent to stop editing and read the test — the
difference between a repair loop and a model trying variations until you interrupt it.

**Run the tests that can reach the change.** A suite that takes four minutes is a suite the
model stops running, and a model that stops running tests writes code nobody checked. So
`impacted_tests` walks the import graph back from the files this turn wrote, finds the test
files that can reach them, and rebuilds the project's own test command to run those and
nothing else — `node --test test/` becomes `node --test test/cart.test.js`. It names the
tests it left out and why, and it is careful about what it does not know: a test that loads
code by a path no static reader can follow is listed as a blind spot rather than dropped
quietly, a command it cannot rebuild runs whole with that as the first line of the report,
and a change no test reaches runs nothing at all, because a suite that passes without
touching your edit has told you nothing. It is a set of tests that *can* reach the change,
never a prediction of which will fail, so the agent is told to run the whole suite with
`run_tests` before it calls the work finished.

**Start the server, keep the turn.** A development server, a file watcher, a long build: a
command that never finishes is a command that holds a turn open until it times out, and the
usual way round that is a model guessing at a sleep. So `start_command` starts it and comes
straight back, and can be told to wait for the line that means it is ready — `until:
"listening on"` returns the moment the port is bound and not a second later. Its output is
collected as it arrives; `read_output` hands back what has appeared since the last read and
moves a cursor, so the same lines never come round twice and "nothing new" is a different
answer from "no output at all". It counts what it left out in four separate numbers, because
a truncated read that looked complete would be worse than no read: how much is waiting, how
much came back, how much this read skipped, and how much the buffer had already dropped. A
line still being written is shown as unfinished rather than as a line. `stop_command` takes
the whole process group, so stopping `npm run dev` stops the server the shell spawned rather
than leaving it holding the port, and it says whether it was asked or killed. `/bg` shows
what is running and what it has been saying. Nothing outlives the session: whatever is still
running when you leave is stopped on the way out, on Ctrl-C as well as on `/exit`.

**Read its own diff before it tells you it is done.** When a turn changed files, the last
thing it does is read the change it just made against the words it just used, and hand back
anything the two do not support: a merge conflict marker left in a file, a file that no
longer parses, a credential written in as a literal, a breakpoint, a placeholder where code
belongs, a file emptied by an edit, a claim that the tests pass when nothing in the turn ran
them, or a file the reply says it changed that is nowhere in the diff. Every line is a fact
about what is on disk or what was just written, with the file and the line to open, and the
pass says plainly what it cannot see: it does not know whether the change was the one you
asked for, and it misses any fault it has no rule for. The agent gets one round to settle
what it lists or to say in a line why an item was deliberate. A clean pass costs nothing and
says nothing. `/set selfReview false` turns it off.

**Keep track of long work.** For anything longer than a couple of steps the agent
records a checklist you can see with `/plan`. When the pinned screen is on, that
checklist also rides in a panel under the header — one row per step, with a mark
for done, active, pending and dropped — so a long task never drifts off the top of
the screen. The panel is height-capped, so the conversation always keeps room.

**Work with models that cannot call tools.** Many small local models have no
native function calling. Super Nastik detects this by querying the model's
capabilities and transparently switches to a text protocol that gives the same
toolset. You do not have to configure anything.

**Undo itself.** `/diff` shows what changed since the last backup and `/undo`
restores it, with a confirmation prompt and a preview of the restore.

**Rewind to before an edit.** Before each change lands, the contents of every file
it is about to touch are snapshotted. `/checkpoints` lists them and `/rewind` puts
those bytes back — and shortens the conversation to the same moment, so the
transcript and the working tree never disagree about what happened.

**Spend the context window carefully.** A small local model has a small window,
and 25 tool schemas alone can cost a quarter of it. Super Nastik measures what the
conversation, the tool schemas and each tool result are costing, collapses a file
read three times into one copy, shrinks older results, and caps a single result to
the room actually left — so a large file cannot evict the conversation it was
fetched to inform. `/context` shows the breakdown; `/lean` and `--tools-only`
narrow the toolset; `--no-optimize` turns the whole thing off.

**Open in a window of its own.** Started by hand, Super Nastik hands itself to a
fresh terminal window — Windows Terminal, Terminal.app, or whichever of kitty,
WezTerm, Alacritty, GNOME Terminal, Konsole, Xfce Terminal and xterm your desktop
has — and gives you a pinned header with the model and folders, and a live status
bar with the mode, the context meter and the elapsed turn. Both bars fit
themselves to the window rather than being cut off by it, and a short window
trades the two rules for two more rows of conversation. A pipe, a one-shot
`-p` prompt, an editor's terminal panel, a CI runner or a machine with no desktop
keeps the session exactly where it is. `--no-window` and `--no-screen` opt out.

**Split the work across a team.** A verbose job can go to one sub-agent, and a job
with independent parts can go to several at once — an explorer reading the code
while a tester runs the suite and a reviewer reads the change — each in its own
context window, sharing notes on a board and reporting back in a few lines rather
than a few thousand tokens.

**Give risky work a checkout of its own.** Two agents editing one folder overwrite
each other, and whichever finishes last decides what the diff says. In a git
repository, `worktree_start` checks the project out again on a branch of its own,
inside the repository's own git folder so nothing else walks it, and hands the
sub-agent a workspace whose only root is that checkout — so a path outside it is
not a warning, it is refused. Two coders asked for at once get a checkout each; a
pipeline of a coder and then a reviewer shares one, because a reviewer given a
tree of its own would review the code as it was before the coder touched it.
`worktree_diff` shows everything in a checkout, committed there or not, and
`worktree_merge` lands it in one piece behind an approval of its own: a conflict is
reported and aborted, leaving your tree exactly as it was and the branch still
there to rework. Three refusals hold the promise up — a dirty tree is refused
rather than warned about, because a worktree starts from a commit and your
uncommitted work would not be in it; a discard that would lose work says what
would be lost and makes you ask twice; and nothing that still holds work is
removed when the session ends. `/wt` lists the checkouts, and outside a git
repository the agent says isolation is not available and works in the open
instead, which is the honest version of a feature that cannot run.

**Remember this project tomorrow.** Standing facts live in plain Markdown that is
read at the start of every session: `NASTIK.md` in the project, a global file for
what is true of all your work, and dated notes the agent writes itself with the
`remember` tool. `/memory` shows what is remembered and what it costs, and
`/memory add`, `/memory forget` and `/memory search` are there when you would
rather write it yourself than ask.

**Follow a playbook you wrote once.** A skill is a folder with a `SKILL.md` in it —
a name, a line on when to use it, and the steps you want followed. The agent is
told the name and the trigger for each one, and reads the whole thing only when the
job matches, so twenty playbooks cost a few hundred tokens rather than a window.

**Run your own commands at fixed points.** Hooks attach a command of yours to a
moment in a turn: a formatter after every edit, a linter before a commit, a rule
that refuses a tool outright. `/hooks` lists what is declared and when each entry
fires.

**Pick up yesterday's conversation.** Every session is written to disk as it runs,
not at the end, because the end is exactly the moment a crash takes it away.
`/sessions` lists what is here and `/resume` loads one and carries on writing to
the same file.

**Outlast the context window.** When the conversation reaches four fifths of the
window it is summarised into prose before the turn goes out, rather than failing on
the way to the provider: the recent turns are kept word for word and everything
older becomes a paragraph the model can still work from. `/compact` does it on
demand, and `/compact all` summarises the recent turns too.

**Look the way your terminal does.** Six palettes, switched live with `/theme`,
from the warm gold of the web app to no colour at all. Code blocks and diffs are
syntax-coloured, and everything degrades on its own: 24-bit colour, then 256, then
plain text; box drawing, then ASCII.

**Be changed while it is running.** Eighty-seven settings, in ten groups, all of them
readable and writable from inside the session. `/config` lists every one with its value,
its default, where the value came from and one line on what it is for; `/set` changes
one and saves it, or takes `--session`, `--project` or `--reset`. The context window,
the temperature, the tool groups, the memory budget, the search engine, the theme and the
safety mode are all yours to size to your own machine.

**Hold as much context as the machine can carry.** `/set numCtx max` stops asking for a
number and asks for everything: the window becomes the largest one this machine can back
beside the weights, and the session says which of the three real limits settled it —
memory, the length the model was trained for, or a figure you set yourself. `/set
maxTokens max` does the same for a reply, sending no cap where a provider treats silence
as "as much as you can" and the model's true ceiling where a cap is mandatory. Nothing
invents a number: `Infinity` never goes on the wire, and when an unlimited window comes
back smaller than asked, the session says so once rather than letting the model take the
blame. A hosted model needs no measuring at all — its cache is held in somebody else's
data centre, so its unlimited window is the whole length it was trained for and this
machine's memory never enters into it. `/set contextGuard off` skips the measurement even
for a local model and asks for the full trained length outright, for when you would rather
the server refuse than have this machine hold anything back. An unlimited window is also
the fast path — with no ceiling to fit inside, the transcript is sent as it stands and the
trimming passes are skipped entirely.

**Fit itself to the model you loaded.** A local model states its size, its
quantisation, its layer and head counts and the window it was trained for, and this
machine has a fixed amount of memory. `/tune` reads both, works out the largest context
window that actually fits beside the weights, and proposes the settings that suit a
model that size — and proposes is all it does. Nothing changes until you run `/tune
apply`, and a setting you chose yourself is listed as left alone rather than quietly
overwritten.

**Scale context and reasoning dynamically.** When unpinned, context budgets adapt to the model family: 1,048,576 tokens for Gemini, 200,000 for Claude, 128,000 for GPT-4o and DeepSeek, and 262,144 for Qwen. For local self-hosted models, the KV cache is calculated against host RAM and VRAM so the context scales safely without paging. Reasoning and thinking models (such as `claude-3-7`, `o1/o3`, or `deepseek-reasoner`) receive an expanded output budget up to 64,000 tokens so deep chain-of-thought derivations never truncate.

**Self-heal file lookups.** When a tool targets a file that moved or contains a typo, the agent computes string similarity distances across workspace subdirectories to suggest real paths (`"Did you mean ...?"`) instead of giving up.

**Say what it costs.** `/cost` reports the tokens this session has spent and what
they would have cost at the provider's published rate — nothing at all, for a
model running on your own hardware.

**Answer from the web without taking its word for it.** `/research` plans several
searches, spreads its reading across different sites, fetches the pages and reads them
one at a time — and every claim has to arrive with a quote copied out of the page it
came from. The quote is checked against the text that was actually fetched; a claim
whose quote is not there is printed as unsupported rather than stated. Source numbers
are assigned here and never by the model, corroboration counts sites rather than pages,
and a page that failed to load can never become a citation.

---

## Install

Requires Node.js 18.17 or newer.

```bash
cd cli
npm link          # makes `super-nastik` and `nastik` available everywhere
```

Or run it in place without installing:

```bash
node cli/bin/super-nastik.js
```

Or build something that needs no Node at all on the machine that runs it — see
[Ship it](#ship-it):

```bash
cd cli && npm run build
```

---

## Quick start

Start Ollama and pull a model that supports tool calling:

```bash
ollama serve
ollama pull qwen2.5-coder:7b
```

Then, from the project you want to work on:

```bash
super-nastik --model qwen2.5-coder:7b
```

That opens a terminal window of its own, with the current folder attached. To keep
the session in the shell you typed in:

```bash
super-nastik --no-window
```

Check the connection at any time:

```bash
super-nastik --doctor
```

Ask a single question without starting a session:

```bash
super-nastik -p "what does src/router.js do?"
```

---

## Permission modes

| Mode | File edits | Shell commands | Use it when |
| --- | --- | --- | --- |
| `ask` (default) | Prompts with a diff | Prompts with the command | You want to see everything |
| `auto-edit` | Applied silently | Prompts with the command | You trust the edits but not the commands |
| `yolo` | Applied silently | Runs silently | Throwaway branches and sandboxes |
| `plan` | Blocked | Blocked | You want a plan, not a change |
| `hack` | Prompts with a diff | Prompts with the command | You are auditing code for security weaknesses |

Switch mid-session with `/mode auto-edit`, or start there with `--auto-edit`,
`--yolo`, `--plan` or `--hack`. The denylist applies in every mode, including `yolo`.

`hack` is the security-audit posture. Reading, searching, scanning and every audit
tool run without a prompt, because an audit interrupted on each file it opens is an
audit nobody finishes; file writes and shell commands still prompt exactly as they
do in `ask`. It also adds the audit tools back to a tool set a small context window
had narrowed, since a model told to hunt for flaws with no scanner in reach invents
them instead of finding them. A live probe of a host is put to you every single
time: pointing traffic at a machine is permission you give per run, not a setting.

At an approval prompt: `y` approves once, `a` approves and stops asking for that
kind of action for the rest of the session, `n` denies and tells the model why.
Enter on its own is the same as `y`. A command on the denylist never reaches the
prompt at all, so there is nothing there to approve by accident.

---

## Commands

| Command | What it does |
| --- | --- |
| `/help` | Show every command |
| `/about` | What Super Nastik is and who made it |
| `/status` | Provider, model, mode, folders and token use |
| `/model [name]` | Show or switch the model |
| `/models` | List the models the provider offers |
| `/provider [name]` | Show the provider presets, or save a new default |
| `/mode [name]` | Switch permission mode |
| `/add <folder>` | Attach another folder to the session |
| `/drop <folder>` | Detach a folder |
| `/roots` | List the attached folders |
| `/tools` | List the tools the model can call, with their risk level |
| `/config [group]` | Every setting, its value, where it came from, and what it does |
| `/set <key> <value>` | Change a setting now and save it; `--session` to not save it |
| `/tune [apply\|on\|off\|ask\|save]` | Fit the settings to the loaded model and this machine |
| `/theme [name]` | Switch the colour theme, or list the six of them |
| `/mcp` | Show connected MCP servers and the tools they contribute |
| `/plan` | Show the current task checklist |
| `/bg [id\|stop\|stop all]` | Background commands: what is running, and what it has printed |
| `/wt [id\|diff id\|merge id\|drop id]` | Isolated checkouts: what each holds, and whether to keep it |
| `/team [roles] [task]` | Run several sub-agents with different roles on one task |
| `/security [audit\|threat-model\|trace\|poc\|harden]` | STRIDE threat model, audit, taint trace, PoC, hardening |
| `/audit [--target host] [--deep] [--review\|--no-review]` | Security audit of the attached folders |
| `/soc [alert_id\|--demo]` | Autonomous SOC investigation & incident response (PS9) |
| `/iam [role_name\|--demo]` | Autonomous Cloud IAM least-privilege mitigator (PS10) |
| `/research [--deep] [--rounds n] [--pages n] [--save path] <question>` | Research a question on the web, every claim quoted from a source |
| `/range [filter]` | Plant known bugs and check the scanners catch them |
| `/hack [on\|off\|status\|soc\|iam]` | Hack mode: scan and read freely, posture dashboard, or SOC/IAM checks |
| `/check [path]` | Parse-check a file, or every source file in the folder |
| `/verify [command]` | Run the project's own check, test or build |
| `/diff [file]` | Show what changed since the last backup |
| `/undo [file]` | Restore a file from its most recent backup |
| `/init` | Write a `NASTIK.md` project brief |
| `/memory [add\|forget\|search] …` | The notes this project remembers between sessions |
| `/skills [name]` | Saved playbooks, and what one contains |
| `/learn [show\|accept\|decline\|revert\|forget]` | What working here has taught the agent, and the playbooks it offers back |
| `/soul [add\|pending\|accept\|decline\|init\|forget]` | Standing instructions that outlive the session |
| `/recall [index\|forget\|<text>]` | Search what was said in past sessions |
| `/jobs [run\|on\|off] [name]` | Upkeep that runs while the prompt is quiet |
| `/soma [rest\|forget]` | How the session is going, and what that is holding back |
| `/hooks` | The commands your hook file runs, and when |
| `/checkpoints` | Snapshots taken before each edit |
| `/rewind [id]` | Put the files back as a checkpoint found them |
| `/sessions` | Past sessions in this project |
| `/resume [id]` | Load a past session and carry on writing to it |
| `/context` | Where the context window is going, and how to spend less |
| `/cost` | Tokens used this session and the estimated cost of them |
| `/lean [on\|off]` | Offer the model a smaller tool set, to save tokens |
| `/screen [on\|off]` | Pinned header and status bar, or plain scrolling output |
| `/scroll [up\|down\|top\|end]` | Move the transcript view without the keyboard |
| `/keys` | The keys this shell handles itself |
| `/vim [on\|off]` | Vim-style normal and insert modes for the prompt |
| `/think [on\|off]` | Show or hide the model's reasoning as it streams |
| `/save` | Save the current provider, model and mode as defaults |
| `/clear` | Clear the conversation and start fresh |
| `/compact [all]` | Summarise the conversation to free up context |
| `/exit` | Leave Super Nastik |

Two shortcuts are always available: `!command` runs a shell command yourself
without involving the model, and `@path` attaches a file's contents or a folder
listing to your message. Tab completes both commands and paths.

---

## Settings, in the app

Everything in the configuration file can be read and changed without leaving the
session. `/config` prints every setting in groups — model, machine, context, learning,
body, limits, safety, interface, tools, cost — with its current value, its default when
you have changed it, where the value came from, and one line saying what it is for. A
secret is never printed: an API key is shown as its first few characters and its length.

```
/config context            # just one group
/config changed            # only what you have moved, and what it was
/config path               # which files these values are read from and written to
/set numCtx 32k            # 32k, 32768 and 32,768 all mean the same thing
/set thinking on           # on, off, yes, no, true and false are all understood
/set toolGroups files, git # a list is commas; "none" empties it
/set numCtx 8192 --session # change it now, do not write it to the file
/set numCtx 8192 --project # write it beside the code instead of in your home folder
/set numCtx --reset        # back to the built-in default, and out of the file
```

A change takes effect on the next message, not the next session: the context
meter is re-measured and the status bar repainted as soon as the value lands. A
value out of range or outside the choices is refused with the range or the list,
and nothing is changed. A key that nearly matches a real one is answered with the
real one. `--reset` deletes the key rather than writing the default into the file, so
a later change to that default is inherited instead of frozen.

Every setting also says where its value came from — built in, your global config, this
project's config, the environment, a command-line flag, this session, or tuned for this
model — and names the environment variable that would override it. The rule is
mechanical: `SUPER_NASTIK_` followed by the key in upper snake case, so `numCtx` is
`SUPER_NASTIK_NUM_CTX` and `compactAt` is `SUPER_NASTIK_COMPACT_AT`. That is what makes
a setting that will not stay changed easy to explain: something later in the order is
setting it too.

The same settings can be given before the session starts, so a machine can be
sized once and never thought about again:

```bash
super-nastik --settings                      # every key, its default, what it does
super-nastik --set numCtx=32k --set theme=paper
super-nastik --theme midnight --num-ctx 65536
```

The checks the agent runs on itself live in the `safety` group, and each one can be
switched off on its own: `postEditCheck` for the imports and bindings read back after a
write, `postEditCallers` for the walk that names who still imports an export you removed,
and `selfReview` for the reading of a turn's own diff before it reports the work done.
They are on by default, and they cost nothing when there is nothing wrong.

## Fitting it to the model

A model you host yourself has a size, a quantisation, a layer count and a trained
context length, and the machine it runs on has a fixed amount of memory. Those numbers
decide what settings make sense, and they change every time you load a different model.
`/tune` reads them and works the answer out.

```
/tune          # what this model is, what fits on this machine, what would change
/tune apply    # accept those changes for this session
/tune save     # accept them and write them to your config
/tune ask      # be shown the offer when a model loads (the default)
/tune on       # apply it automatically instead
/tune off      # never mention it
```

What it reads: Ollama's `/api/show` for the GGUF metadata — parameter count, block
count, attention head counts, embedding length, trained context length, quantisation,
and whether the chat template can call tools — and `/api/ps` for whether the weights
are on the card, in system memory, or split. An OpenAI-compatible server is asked for
`max_model_len` or `max_context_length`, which is how vLLM and LM Studio state the same
thing. When nothing answers, the model's name is still evidence: `qwen3:30b-a3b-q4_K_M`
states a mixture of experts with three billion active parameters at four and a
five-sixths bits, and `mixtral:8x7b` is forty-seven billion parameters rather than
fifty-six.

From that it computes the size of the key-value cache per token —
`2 × layers × kv_heads × head_dim × bytes` — and the size of the weights, and works out
the largest context window that fits beside them in the memory this machine can spare.
Three limits are considered separately, and the report names the one that bound the
answer: the memory you have, the length the model was trained for, and the window you
asked for. A model whose weights do not fit at all is a warning rather than a silent
smaller window.

What it proposes, and why, in the report itself: the context window that fits, a
temperature the model family is known to want, the lean tool set when the schemas would
crowd out the file being edited, the brief system briefing for the same reason, an
earlier compaction threshold on a small window, no sub-agents for a model too small to
follow a task handed to it second-hand, a smaller memory budget, and the project tree
turned off below eight thousand tokens.

Nothing is applied unless you say so. `/tune` on its own only reports; `autoTune`
defaults to `ask`, which prints one line at startup and leaves the settings alone. A
value you set yourself is never touched: provenance is what makes that promise
keepable, so a setting that came from a flag, a file, the environment or your own `/set`
is listed as left alone, with what tuning would have said, and only settings still at
their built-in default — or tuned earlier — are open to being changed. Where a locked
setting would actually break the request, such as `thinking` on a model that has no
thinking capability, the report says so as a warning instead of changing it.

Two settings in the `machine` group are for the cases only you can know: `vramGb`, the
size of the card the weights are going on, and `ramReserveGb`, how much system memory
to leave for everything else. Set either and the arithmetic uses it instead of guessing
from this computer.

## Themes

Six palettes, switched live with `/theme`:

| Theme | What it looks like |
| --- | --- |
| `nastik` | Warm gold on near-black — the same palette as the web app |
| `midnight` | Cool blues, for a dark terminal that is not warm |
| `ember` | Red and amber, high contrast on black |
| `matrix` | Green on black, one hue and nothing else |
| `paper` | Dark ink on a light terminal |
| `mono` | No colour at all, only weight and shape — for a log or a pipe |

`/theme light`, `/theme dark` and `/theme auto` are accepted as well, and resolve
to the right palette for the terminal. A terminal that reports no colour support
is given `mono` whatever you ask for, so the layout still reads. Colour is 24-bit
where the terminal has it, 256 colours where it does not, and plain text where it
has neither; box drawing falls back to ASCII on a legacy Windows console.

---

## Keys

Super Nastik handles these itself, before the line editor sees them. `/keys`
prints the same list inside the app.

| Key | What it does |
| --- | --- |
| `PageUp` | Read back through this session inside the app |
| `Mouse wheel` | Scroll the transcript while the pinned screen is on |
| `PgUp` / `PgDn` | Move a page while reading; `k` and `j` move one line |
| `Home` / `End` | Jump to the top of the buffer, or back to the live tail |
| `q` / `Esc` | Leave the reading mode |
| `Ctrl+K` | Open the command palette and type to narrow it |
| `Ctrl+T` | Open the file list and put the one you pick on the line |
| `@` | At the start of a word, offer the files and complete the path |
| `Right` / `Ctrl+F` | Take the faint guess at the rest of the line |
| `Alt+Enter` | Keep this line and start another; `Enter` sends them all |
| `Backspace` | On an empty line, take the last held line back to edit |
| `Ctrl+R` | Search the lines you typed earlier this session |
| `Shift+Tab` | Cycle the permission mode |
| `Ctrl+L` | Clear the screen and repaint the transcript |
| `Esc` | Stop the model after the step it is on; with lines held, clear the draft |
| `Ctrl+C` | Throw away a held draft; interrupt a turn; twice at an idle prompt exits |
| `Esc` (vim on) | Enter vim normal mode; `i`, `a`, `o` return to insert |
| `Tab` | Complete a command name or a path |
| `Up` / `Down` | Walk back through what you typed |

Reading back happens inside the pinned region: the transcript you are looking at
is held still, so a tool result arriving mid-scroll cannot scribble over it, and
new output waits for the live tail. The mouse wheel opens and moves the same view
as `PageUp` while the pinned screen is on. While the mode is open the status bar
becomes the reading position and the keys that leave it. Your terminal's own
scrollback is untouched either way — Super Nastik never switches to the alternate
screen buffer, so the whole session stays in the window's history after you quit.

Where there is no pinned region — output piped to a file, a terminal too small,
`/screen off` — `PageUp` belongs to the terminal and `/scroll` says so rather
than pretending. Approval prompts fall back to a typed `y/a/n` answer when stdin
is not a terminal, so scripted runs behave.

When an approval prompt is on screen, the arrow keys or `j`/`k` move between
Approve, Approve and stop asking, Deny, and — for a change too long to show in
full — View the whole change. `Enter` takes the highlighted one, and `y`, `a`,
`n` and `v` still answer in a single keystroke.

---

## Picking from a list

`Ctrl+K` opens every command in one list and narrows it as you type. The match is
fuzzy, so `st` finds `/status` and `co se` finds `/set` through the group it
belongs to; the characters that matched are lit on each row, so it is clear why a
row is in the list. `Enter` puts the command on the prompt line with its arguments
still to fill in, and `Esc` closes the list and leaves the line as it was.

`Ctrl+T` opens the same list over the files in your folders and writes `@path` for
the one you take, which is how you hand the model a file without typing the whole
path. The folder is walked in the background, so the list opens straight away and
fills in; whatever you typed while it loaded is applied to it rather than thrown
away.

Four commands open a list of their own when you give them nothing to work with:

| Command | What it offers |
| --- | --- |
| `/model` | The models the provider reports, with the one loaded marked |
| `/theme` | The themes, each with what it is for; `Esc` prints the list instead |
| `/skills` | The playbooks it found, with when to use each one |
| `/resume` | The earlier sessions in this project, with their titles and sizes |

The keys are the same in every list: `↑`/`↓` or `Ctrl+P`/`Ctrl+N` move, `Tab` and
`Shift+Tab` move too, `PgUp`/`PgDn` jump a page, `Home`/`End` go to the ends,
`Ctrl+U` clears what you typed, `Ctrl+W` deletes a word, `Enter` takes the
highlighted row and `Esc` closes without choosing. Nothing you type while a list
is open reaches the prompt line behind it, so a `j` typed to move down cannot end
up in your next message.

A list needs a terminal, so where there is none — output piped to a file, a
`--print` run, a script — these commands answer in words instead: `/model` names
the model loaded, `/theme` and `/skills` print their tables, and `/resume` takes
the most recent session.

---

## The prompt line

Four things happen on the line itself, none of which you have to ask for.

**A faint guess at the rest of the line.** Type two characters and the rest of the
last line that began that way is drawn after the cursor in grey. `Right` or
`Ctrl+F` takes it; anything else ignores it, and it is gone by the next keystroke.
The lines you typed this session come first, newest first, and a line starting
with `/` falls back to the command names — so `/th` offers `/theme` on a fresh
session with no history at all. The guess stops at the command name, because the
arguments are yours to write. It is never drawn while the cursor is in the middle
of the line, or while a list is open, or while a turn is in flight.

**`@` offers the files.** An `@` where a word begins opens the file list and
writes the path you take after it, which is the same list `Ctrl+T` opens. An `@`
in the middle of a word is left alone, because that is what an address looks like.
Whatever you name this way is read and attached to the message when you send it.

**`Alt+Enter` keeps the line and starts another.** The held line moves into the
transcript above the prompt, faint and numbered, and the prompt itself is numbered
so it is plain that `Enter` will send more than the row on screen. `Backspace` on
an empty line takes the last held line back to edit; `Esc` or `Ctrl+C` throws the
whole draft away and says how much it threw. A draft holds sixty lines, which is a
message rather than a file. A trailing `\` does the same thing as `Alt+Enter`, for
the habit of it.

**A paste arrives as one block.** Super Nastik asks your terminal to bracket
pasted text, so a paste containing newlines is read as text rather than as forty
presses of `Enter`. Anything with a newline in it — or one line long enough to
wrap into a mess — is held aside and named on the line as `[#1 pasted 12 lines]`,
which you can type around, delete, or leave where it is; the full text goes out
when you send, in the place its name sits. A short single line is simply typed
onto the line, since there is nothing to hide. Pasting into an open list or into
`Ctrl+R` searches with the first line of it instead.

---

## What the window shows

Every tool call is one block: a line saying what is about to happen, a line
saying how it went, and — where there is anything to see — what came back.

```
● Run command  npm test -- --reporter dot
  │ tests/unit/context.test.js tests/unit/diff.test.js
  ✔ 214 passed, 0 failed  4.2s
  ▌ ..............................................................
  ▌ … 96 more lines (12.4 kB in all)
  ▌ 214 passing (3.9s)
```

The detail wraps rather than being cut: a command line or a search pattern is
exactly the part you are being asked to trust, and ending it in an ellipsis is
the one thing not to do with it. Long output is shown head **and** tail, because
the end of a build log is where the failure is, with a marker naming the rows
left out and the size of the whole thing. A file read is coloured as source —
the language comes from the path that was asked for. Timing appears once a call
takes a tenth of a second or more, so it stays information instead of decorating
every read. Calls run together in a batch are numbered `2/3` as they print, and
the mark takes the colour of the risk — which is a hint, not the announcement:
anything needing consent is still asked for out loud.

The header and the status bar fit themselves to the window instead of being
truncated by it. Each thing on a bar carries a weight, and the cheapest are
dropped until the row fits, so the mode, the model and how full the context
window is survive into a narrow terminal while a wide one also shows the
provider, the token counts, the rate and how many times the window has been
compacted:

```
 Super Nastik · qwen2.5-coder:14b  v1.0.0  Ollama  34 tools        ~/work/api
 ask  ⠙ thinking  NORMAL  qwen2.5-coder:14b  think    42% │ 4.2s │ 38 tok/s
```

A short window gets the same chrome with the two rules dropped — the gap between
the shoulders does the rule's job instead — which hands two more rows back to the
conversation. Below eight rows or forty columns there is no chrome at all and the
plain renderer is used; `/screen` says which of those you are looking at and why.
The pinned checklist, when the model is keeping one, never squeezes the
transcript below three rows however long the plan gets.

---

## Providers

| id | Provider | Endpoint | API key from |
| --- | --- | --- | --- |
| `ollama` | Ollama | `http://127.0.0.1:11434` | not needed |
| `lmstudio` | LM Studio | `http://127.0.0.1:1234/v1` | not needed |
| `llamacpp` | llama.cpp | `http://127.0.0.1:8080/v1` | not needed |
| `vllm` | vLLM | `http://127.0.0.1:8000/v1` | not needed |
| `nvidia` | NVIDIA NIM | `https://integrate.api.nvidia.com/v1` | `NVIDIA_API_KEY` |
| `openai` | OpenAI | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `openrouter` | OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |
| `groq` | Groq | `https://api.groq.com/openai/v1` | `GROQ_API_KEY` |
| `deepseek` | DeepSeek | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` |
| `mistral` | Mistral | `https://api.mistral.ai/v1` | `MISTRAL_API_KEY` |
| `together` | Together | `https://api.together.xyz/v1` | `TOGETHER_API_KEY` |
| `gemini` | Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` |
| `anthropic` | Anthropic | `https://api.anthropic.com/v1` | `ANTHROPIC_API_KEY` |

```bash
super-nastik --provider groq --model llama-3.3-70b-versatile
super-nastik --provider lmstudio --base-url http://127.0.0.1:1234/v1
```

---

## Options

```
-m, --model <name>       Model to use, for example nastik-pico:base
-P, --provider <id>      Provider preset
    --base-url <url>     Override the provider endpoint
    --api-key <key>      API key for a hosted provider
    --mode <name>        ask | auto-edit | yolo | plan | hack
    --auto-edit          Apply file edits without asking
    --yolo               Apply edits and run commands without asking
    --plan               Read-only session
    --hack               Security-audit session: scan freely, still ask before writing
-p, --print <prompt>     Run one prompt, print the answer, exit
-C, --add <folder>       Attach another folder
    --temperature <n>    Sampling temperature (default 0.25)
    --num-ctx <n>        Context window for local models (default 16384)
    --max-rounds <n>     Tool rounds allowed per turn (default 30)
    --tool-mode <name>   auto | native | text
    --theme <name>       Colour theme, or light | dark | auto
    --set key=value      Change any setting; run --settings for the list
    --thinking           Show the model's reasoning when it exposes it (toggle later with /think)
    --no-tree            Do not include the folder tree in the prompt
    --lean               Offer a smaller tool set, to spend fewer tokens
    --tools-only <list>  Offer only these tool groups, for example files,shell
    --no-optimize        Send the whole transcript, without trimming it to fit
    --no-screen          Plain scrolling output, no pinned header or status bar
    --no-window          Run in this terminal instead of opening a new window
    --window             Open a new terminal window even when not expected
    --save               Save the given provider, model and mode as defaults
    --providers          List the provider presets
    --settings           List every setting, its default and what it does
    --tools              List the tools the model can call
    --doctor             Check the provider connection and exit
    --about              What Super Nastik is and who made it
-v, --version            Print the version
-h, --help               Print the help
```

---

## Configuration

Settings are merged in this order, each layer overriding the one before it:

1. Built-in defaults
2. `~/.super-nastik/config.json` — your global preferences
3. `./.super-nastik/config.json` — per-project settings, safe to commit
4. Environment: `SUPER_NASTIK_<KEY>` for every setting there is — `SUPER_NASTIK_MODEL`,
   `SUPER_NASTIK_NUM_CTX`, `SUPER_NASTIK_AUTO_TUNE` and so on — plus `OLLAMA_HOST`
5. Command-line flags

Whichever layer won is recorded, which is what `/config` prints beside each value and
what `/tune` reads before it proposes anything.

```json
{
  "provider": "ollama",
  "model": "nastik-pico:base",
  "mode": "ask",
  "theme": "nastik",
  "temperature": 0.25,
  "numCtx": 16384,
  "autoTune": "ask",
  "vramGb": 0,
  "ramReserveGb": 0,
  "promptStyle": "full",
  "maxRounds": 30,
  "commandTimeoutMs": 120000,
  "optimizeContext": true,
  "autoCompact": true,
  "compactAt": 0.8,
  "memory": true,
  "memoryBudget": 8000,
  "skills": true,
  "checkpoints": true,
  "maxCheckpoints": 50,
  "maxSessions": 100,
  "teamConcurrency": 3,
  "toolGroups": [],
  "screen": true,
  "window": true,
  "mouse": true,
  "thinking": false,
  "searchProvider": "duckduckgo",
  "researchDepth": "standard"
}
```

`optimizeContext` trims the transcript on its way to the model, `autoCompact` and
`compactAt` decide when the older half of it is summarised instead, `memory` and
`skills` load what the project has written down, `checkpoints` snapshots a file before
it is edited, `teamConcurrency` caps how many teammates run at once, `toolGroups`
narrows the tool set (empty means all of them), `promptStyle` chooses the full system
briefing or the brief one that keeps only the rules that stop code being destroyed,
`autoTune` decides what happens when a model loads, `vramGb` and `ramReserveGb` tell the
arithmetic about this machine, `screen` draws the pinned header and status bar, `mouse`
lets the wheel scroll the transcript while that screen is on, `theme` picks the palette,
and `window` opens a terminal window of its own. `searchProvider` chooses the engine the
web tools query — `searchApiKey` for Brave, `searchUrl` for your own SearXNG, `none` to
switch searching off altogether — while `researchDepth`, `researchRounds` and
`researchPages` size a research run when the call itself does not.

`/config` lists every key with its value, its default, where it came from and one line
on what it is for; `/config changed` lists only what you have moved; `/config path`
names the two files; `/config edit` opens the global one in `$EDITOR`; `/config reset`
empties it, after asking. `/set` writes one key without you opening the file — `--session`
does not save it, `--project` saves it beside the code, `--reset` puts it back and
removes it — and `/save` writes the current provider, model and mode.

### What lives in `.super-nastik/`

Everything the project remembers between sessions is in one folder beside your code,
in plain text you can read, commit or delete:

| Path | What it holds |
| --- | --- |
| `config.json` | Per-project settings, safe to commit |
| `NASTIK.md`, `memory/*.md` | What the project remembers (`/memory`) |
| `skills/<name>/SKILL.md` | Playbooks the agent may follow (`/skills`) |
| `hooks.json` | Your commands, and when they run (`/hooks`) |
| `checkpoints/*.json` | Files as they were before an edit (`/rewind`) |
| `sessions/*.json` | Past conversations (`/resume`) |
| `backups/` | The previous version of every file that was overwritten (`/undo`) |

The same folder under your home directory holds the layers that apply everywhere:
`~/.super-nastik/config.json`, `~/.super-nastik/NASTIK.md` and
`~/.super-nastik/skills/`.

### Project instructions

If a folder contains `NASTIK.md`, `AGENTS.md`, `CLAUDE.md` or
`.super-nastik/context.md`, its contents are added to the agent's instructions at
the start of every session. Use it for the things a newcomer would need to be
told: how to run the tests, which directories are generated, which versions must
not change. `/init` writes a starting template.

---

## Tools the model can call

Sixty-eight tools in twelve groups, plus whatever a connected MCP server adds.
`safe` tools never modify anything and never prompt. `write` tools show a diff and
wait for approval. `exec` tools show the exact command line and wait for approval.

**files**

| Tool | Risk | What it does |
| --- | --- | --- |
| `read_file` | safe | Read a file with line numbers, with optional offset and limit |
| `list_dir` | safe | List a folder's entries |
| `glob` | safe | Find files by pattern, most recently modified first |
| `grep` | safe | Search file contents by regular expression, with context lines |
| `write_file` | write | Create a file or replace its contents |
| `edit_file` | write | Replace one exact string in a file |

**code** — understanding a codebase without reading all of it

| Tool | Risk | What it does |
| --- | --- | --- |
| `outline` | safe | Map a file's classes, functions, types and imports with line numbers |
| `find_symbol` | safe | Find where a function, class, type or variable is declared |
| `find_references` | safe | Find every use of an identifier, grouped by file, declarations marked |
| `deps` | safe | What a file imports and what imports it, or the project's manifest |
| `project_map` | safe | The whole import graph: what depends on what, entry points, cycles |
| `call_tree` | safe | Hierarchical tree of callers and callees up to five levels deep |
| `type_def` | safe | Structural definition, fields, and methods of a type or class |

**patch** — changing code precisely

| Tool | Risk | What it does |
| --- | --- | --- |
| `multi_edit` | write | Several exact replacements in one file, in one atomic write |
| `apply_patch` | write | Apply a unified diff across one or more files, in one approval |
| `insert_at` | write | Insert lines at a line number, or append to the end |
| `rename_symbol` | write | Rename a binding and every resolved use of it, across the files that import it |
| `move_file` | write | Move or rename a file and rewrite the imports that pointed at it |
| `delete_file` | write | Delete a file or folder, backing up everything first |
| `patch_multi_file` | write | Apply atomic multi-file changes with transactional rollback |

**verify** — checking its own work

| Tool | Risk | What it does |
| --- | --- | --- |
| `check_syntax` | safe | Parse-check a file or a whole folder without running it |
| `run_tests` | exec | Run the tests and read the failures back with file, line and values |
| `impacted_tests` | exec | Run only the test files that can reach what this turn changed |
| `verify` | exec | Run the project's own check, test, lint, typecheck or build |

**git**

| Tool | Risk | What it does |
| --- | --- | --- |
| `git_status` | safe | Branch, upstream, and what is staged, modified or untracked |
| `git_diff` | safe | Uncommitted changes as a unified diff, or a per-file summary |
| `git_log` | safe | Recent commits, or the history of one path |
| `git_branch` | safe | List branches with their last commit, marking the current one |

**worktree** — giving work a checkout of its own

| Tool | Risk | What it does |
| --- | --- | --- |
| `worktree_start` | write | Check the repository out again on a branch of its own, to work without touching your files |
| `worktree_diff` | safe | Everything a worktree changed, committed there or not — the whole of what a merge would bring |
| `worktree_merge` | write | Take a worktree's branch into the tree it came from, all of it or none of it |
| `worktree_discard` | write | Throw a worktree away, after saying what would be lost |
| `worktree_list` | safe | The checkouts this session opened, what each holds, and what became of the finished ones |

**agent** — delegating work that would otherwise fill the window

| Tool | Risk | What it does |
| --- | --- | --- |
| `task` | safe | Hand a self-contained job to one sub-agent and get back only its report |
| `team_run` | safe | Run several roles on one goal at once, each in its own context |
| `blackboard` | safe | Post and read the notes a team shares while it works |

**knowledge** — what the project has already learned

| Tool | Risk | What it does |
| --- | --- | --- |
| `remember` | write | Write a durable note about this project |
| `recall` | safe | Read the notes back, by topic or in full |
| `recall_sessions` | safe | Search what was said in past sessions and quote the passages |
| `suggest_standing` | write | Offer a standing instruction for you to accept or refuse |
| `list_skills` | safe | List the saved playbooks available here |
| `use_skill` | safe | Load a playbook's steps into the current task |

**audit** — a security pass over the attached folders

| Tool | Risk | What it does |
| --- | --- | --- |
| `security_audit` | exec | Scan the code for the usual classes of flaw |
| `security_findings` | safe | Read the findings back, filtered by severity or file |
| `judge_finding` | safe | Record whether a finding is real, and why |
| `fuzz_finding` | safe | Plan the payloads that would prove a finding, and judge if input reaches it |
| `remediate_finding` | safe | Explain a finding, propose a one-line fix, and re-run the detector to prove it holds |
| `audit_plan` | safe | Order the work the findings imply |
| `audit_range` | safe | Plant a known bug for every rule and check the scanners catch it |
| `security_threat_model` | safe | Run an automated STRIDE threat model across the codebase |
| `security_taint_trace` | safe | Trace source-to-sink dataflow across files and imports |
| `security_poc` | safe | Synthesize a safe non-destructive Proof-of-Concept harness |
| `security_harden` | safe | Scan for defense-in-depth architectural security controls |
| `security_dependencies` | safe | Audit dependency lockfiles for known CVE advisories and typosquats |
| `security_compliance` | safe | Map findings to OWASP Top 10 (2021) and ASVS compliance scorecard |
| `security_soc_investigate` | exec | Autonomous SOC triage, log correlation, critical infrastructure conflict handling and containment |
| `security_iam_mitigate` | write | Autonomous Cloud IAM least-privilege analysis, dependency simulation and policy mitigation |

**web**, **plan**, **shell**

| Tool | Risk | What it does |
| --- | --- | --- |
| `fetch_url` | exec | Fetch one http or https URL and return its readable text |
| `web_search` | exec | Search the web through the endpoint you configured |
| `deep_research` | exec | Search, fetch and read pages, and answer with every claim tied to a quoted source |
| `update_plan` | safe | Record or update the visible task checklist |
| `run_command` | exec | Run a shell command in an attached folder |
| `start_command` | exec | Start a command that keeps running, and come back at once |
| `read_output` | safe | Read what a background command has printed since the last read |
| `stop_command` | write | End a background command, and everything it started |
| `list_commands` | safe | The background commands this session started, and what is unread |
| `daemon_monitor` | safe | Watch background command streams for regex triggers and errors |
| `system_info` | safe | Platform, Node.js version, shell, CPU count and attached folders |

In `plan` mode only the `safe` tools are offered to the model at all. `/lean` narrows
the set to `files, code, patch, verify, plan, shell` — thirty-two tools — and
`--tools-only` takes any list of group names. `/tools` shows what is currently
offered.

### A team, rather than one sub-agent

`task` gives a job to one sub-agent: useful when the work is verbose and only the
conclusion matters. `team_run` gives one goal to several roles at once, each with
its own context window and its own tool set, and returns their reports together:

| Role | Tools | What it is for |
| --- | --- | --- |
| `explorer` | files, code, git, web | Reads and reports; never edits |
| `planner` | files, code, plan | Turns a goal into an ordered plan |
| `coder` | files, code, patch, verify | Makes the change and checks that it parses |
| `reviewer` | files, code, git, verify | Reads a change critically; never edits |
| `tester` | files, code, patch, verify, shell | Writes and runs tests |
| `security` | files, code, audit | Audits and judges the findings |
| `docs` | files, code, patch | Writes the prose: README, comments, release notes |
| `threat-modeler` | files, code, audit | Maps trust boundaries and builds STRIDE threat models |
| `exploit-analyst` | files, code, audit | Analyzes reachability and synthesizes safe PoCs |
| `blue-team` | files, code, patch, verify, audit | Hardens architecture with defense-in-depth controls |

Each role is a tool set plus a brief, because a reviewer holding edit tools starts
editing and a coder without a brief starts explaining. The team shares the
parent's provider, workspace and approval flow — a sub-agent cannot write a file
or run a command that you would not have been asked about yourself — and shares
notes through `blackboard` rather than through one enormous transcript.

The exception to the shared workspace is `isolate`, which the model sets on
`team_run` when more than one teammate will edit: every writing role then gets a
checkout of its own, the readers stay in your tree, and each branch comes back as a
diff you approve separately. In pipeline mode the chain shares one checkout instead,
so each teammate sees what the one before it did.

You can assemble a team yourself rather than spending a turn asking for one:

```
/team                                        # the roles, the board, and how to use both
/team explorer,reviewer why does the bar flicker
/team explorer,planner --pipeline add a --json flag   # each one briefed with the last
```

Without `--pipeline` the teammates run at once, `teamConcurrency` at a time (three
by default, eight at most), because a row of eight against a rate-limited provider
is a row of eight refusals. With it they run in order, and each is handed the
reports posted before it. Either way their reports are printed, posted to the
board, and added to the conversation, so the model can work from them without you
retyping anything. Esc stops a team the same way it stops a turn, and the tokens
the teammates spend are added to `/cost`.

---

## Research, with the quote attached

A model with a search tool can already search and then summarise, and the summary reads
exactly the same whether it came from the page or from memory. `/research` is the same
loop with one rule bolted to the end of it: nothing comes back as a fact unless a page
was fetched and a span of that page can be shown for it.

```bash
/research what changed in Node 24?
/research --deep --pages 12 how do the major hosts price egress in 2026?
/research --save notes/webauthn.md is WebAuthn conditional UI supported everywhere yet?
```

A run plans several searches from the question — the question as typed first, because a
search engine is better at natural language than any reduction of it — then picks pages
from as many different sites as it can, fetches them, and reads them one at a time. Each
page is read on its own, with its own source number in front of the model, and each claim
must arrive with a quote copied out of that page. Then the checking:

- **The quote is checked against the text that was fetched.** Whitespace and typography
  are flattened first, because a page is full of curly quotes and non-breaking spaces
  that a model will normalise without meaning to; a match after punctuation is removed
  as well is marked as the weaker match it is. A claim whose quote is in neither is
  dropped, and printed under *Dropped, because the quote was not in the page* — with the
  page it came from — rather than deleted quietly.
- **Source numbers are assigned by the run, never by the model.** A number the answer
  invents is cut out of the sentence and reported. It is never renumbered onto a real
  page: that would attribute a sentence to whichever page arithmetic landed on.
- **A number is only usable if a claim from that page survived its quote check.** A page
  that loaded but proved nothing has nothing for a marker to point at.
- **Corroboration counts sites, not pages.** Three pages on one domain are one voice, and
  often literally one article syndicated three times. Only a claim found on two different
  hosts is reported as backed by more than one site.
- **A page that failed to load is kept, with the reason, and can never be cited.** Six
  pages fetched and four read is reported as six and four, not as four.
- **What the run did not answer is printed.** A compound question answered in three of its
  four parts is listed as having one part still open, because the alternative is prose
  that fills the gap from memory.

The report shows the answer, then the sources with their character counts and how many
claims each yielded, then what the pages actually say with the quote under each claim,
then everything dropped, everything unreadable, and everything still open. `--save`
writes the whole thing as Markdown, with real links, so the markers stay clickable
wherever the file ends up.

`--deep` is a bigger run rather than a different one: more searches per round, more
rounds, more pages, more of each page read. A later round searches whatever the last one
left open, and no round repeats a query the run has already made. `--rounds` and
`--pages` set either directly, and thirty pages is the ceiling on one run.

The model can start the same run itself with the `deep_research` tool, which asks you
once — for the run as a whole, not for every page — and describes the run it is about to
make, including the parts your settings decided. `researchDepth` chooses standard or
deep when nobody says; `researchRounds` and `researchPages` override the shape of a run;
`searchProvider` chooses the engine, with `searchApiKey` for Brave and `searchUrl` for
your own SearXNG. Setting `searchProvider` to `none` switches searching off, and both
`/research` and `deep_research` then refuse with a reason rather than quietly reaching
DuckDuckGo instead.

---

## What it remembers

Three layers of plain Markdown are read at the start of every session and placed in
the system prompt, in this order:

| Layer | Where | What belongs in it |
| --- | --- | --- |
| global | `~/.super-nastik/NASTIK.md` | What is true of all your work: your style, your tools |
| root | `NASTIK.md` in each attached folder | How to run this project's tests, what is generated |
| notes | `.super-nastik/memory/*.md` | Short dated facts, written as they are learned |

A line of the form `@docs/style.md`, alone on its line, splices that file in — three
levels of imports at most, and a cycle is reported in place rather than followed. The
whole thing is held to `memoryBudget` tokens, 8,000 by default. Over that, layers are
dropped from the top of the list until it fits, so the global file gives way to the
project's own and a single oversized file is clipped rather than allowed to evict the
conversation. `/memory` says when that has happened, because a memory file that
quietly eats a third of the window is worse than one you were told about.

```
/memory                       # every file, its scope, its lines and its tokens
/memory add the tests are npm test, not npm run test   # a dated bullet in memory/notes.md
/memory add --global I prefer zero dependencies        # or --root for this folder's NASTIK.md
/memory forget port 3000      # removes matching lines from every file
/memory search port           # where a fact is written down
```

A note is appended as `- 2026-08-25 the tests are npm test`, and a fact already written
in the same words is reported rather than added twice, because the way a memory file
turns into noise is by saying the same thing four times.

The agent writes its own notes with the `remember` tool and reads them back with
`recall`, so a fact learned the hard way on Tuesday is still known on Wednesday.
`/set memory false` stops the whole layer being loaded.

### Skills

A skill is a folder with a `SKILL.md` in it, under `.super-nastik/skills/` for this
project or `~/.super-nastik/skills/` for every project:

```markdown
---
name: release
description: Cut a release of this package
when: the user asks to release, tag or publish a version
---

1. Run `npm test` and stop if anything fails.
2. Bump the version in package.json, patch unless told otherwise.
3. Write the changelog entry from the commits since the last tag.
```

Only the name and the `when` line reach the system prompt. The steps are read when the
job actually matches — by the model calling `use_skill`, or by you running
`/skills release` — so twenty playbooks cost a few hundred tokens rather than a
window. `/skills` lists what is on disk with the trigger for each, and `/set skills
false` stops them being offered without deleting anything.

---

## Hooks

A hook is a command of yours attached to a moment in a turn: a formatter after every
edit, a linter before a commit, a rule that refuses a tool outright. Declare them in
`.super-nastik/hooks.json`, as a list or as an object keyed by event:

```json
[
  { "event": "post-edit", "match": "src/**/*.js", "run": "npx prettier --write \"$NASTIK_FILE\"" },
  { "event": "pre-tool", "match": "run_command", "run": "node scripts/allow-command.mjs" },
  { "event": "session-end", "run": "git status --short" }
]
```

The eight events are `session-start`, `user-prompt`, `pre-tool`, `post-tool`,
`pre-edit`, `post-edit`, `response-end` and `session-end`. Only `pre-tool` and
`pre-edit` run before the thing they describe, so only those two can stop it: a
non-zero exit, or `{"block": true, "reason": "…"}` printed on stdout, refuses the
action and hands your reason to the model. A hook that fails on any other event is
reported and the turn carries on, because by then there is nothing left to veto. Set
`"blocking": false` on a `pre-` hook to have it report without ever refusing.

`match` is a glob tested against the tool name and against the changed file written
every way you might reasonably type it. One hook gets ten seconds unless it sets its
own `timeoutMs`, every hook on one event shares `hookBudgetMs` (30 seconds), and at
most `maxHooksPerEvent` (ten) run. The rest are skipped and said to be skipped. A hook
runs through the same shell `run_command` uses — `cmd.exe` on Windows, `$SHELL`
elsewhere — so write `%NASTIK_FILE%` there and `"$NASTIK_FILE"` everywhere else, or
read the JSON on stdin and avoid the question.

**What a hook is told, and how.** The payload never appears in the command line.
`NASTIK_EVENT`, `NASTIK_TOOL`, `NASTIK_FILE`, `NASTIK_PROMPT`, `NASTIK_MODE`,
`NASTIK_CWD` and `NASTIK_HOOK` are placed in the environment for the length of the
call, and the whole payload arrives on stdin as JSON with long strings clipped. This
is deliberate rather than incidental: a prompt is attacker-controlled the moment
someone pastes a web page into it, and interpolating one into a shell string would be
a command injection in your own shell. The command line stays exactly what you wrote.

`/hooks` lists what is loaded, in the order it will run, and prints a sentence about
any entry it could not read — a hook that is silently ignored is worse than one that
is refused out loud.

---

## Rewinding, resuming, and a full window

**Rewind an edit.** Before a change lands, the contents of every file it is about to
touch are written to `.super-nastik/checkpoints/` as one small self-contained JSON
record. `/checkpoints` lists them; `/rewind <id>` shows the diff, asks, then puts the
bytes back — and shortens the conversation to the same moment, so the model is not
left believing in an edit that no longer exists. `/rewind` with no id takes this
session's last snapshot. A file over 2 MB, or one that is not text, is recorded as
skipped rather than stored, because half a file restored is worse than none.
`maxCheckpoints` (fifty) bounds the history; `/set checkpoints false` stops it.

**Carry on tomorrow.** Each session is written to `.super-nastik/sessions/` while it
runs rather than at the end, because the end is exactly the moment a crash or a closed
terminal takes it away. Writes are skipped when nothing changed and a burst of them is
coalesced into one, so the transcript is never a hot path. `/sessions` lists the last
twenty with their title, turns, tokens and model, marking the one you are in;
`/resume <id>` loads one and carries on writing to the same file, and `/resume` alone
takes the most recent other than this one. `maxSessions` (a hundred) bounds it.

**Outlast the context window.** When the conversation about to be sent passes
`compactAt` — four fifths of the window by default — the older half is replaced by a
summary *before* the request goes out, rather than after the provider refuses it. The
last six messages are kept word for word, because a summary of the exchange you are in
the middle of is the one part never worth losing.

The cut is always taken at a legal boundary. A tool result is never kept without the
assistant message that announced the call, the boundary steps over a whole run of
results in one go, and a round interrupted with Esc has its unanswered calls stripped
and replaced with a line saying so — most providers reject either shape outright, and
a failed turn is a worse outcome than a shorter one.

`/compact` does it on demand and reports how many messages became how many words, and
what the window is now against what it was. `/compact all` summarises the recent turns
too, for when you want the window as empty as it will go. `/set autoCompact false`
turns the automatic pass off: nothing is ever summarised, and long sessions rely on
`optimizeContext` trimming the copy on the wire instead.

---

## Reading the code, not the rule table

A scanner rule carries a sentence describing what its pattern usually means. That
sentence was written months ago about nobody's code in particular, and printing it
under one of your filenames is the single most misleading thing a security tool can
do: it reads exactly like analysis, and it is not. So the audit keeps the two voices
apart and labels every one of them. An unread lead prints `the rule claims:` and
`the rule's stock fix:` followed by `unread: this is a pattern match`, and the report
says on its first line that nothing below has been read.

`--review` is the pass that changes that. Every lead is taken back to the file it came
from, a window of real lines is cut around it — fourteen either side, forty with
`--deep` — and the model is asked one question per file: in these exact lines, is this
reachable, what is the untrusted expression, and what would you change. The answer is
stamped with the model that wrote it and the line range it was shown, so a verdict can
be opened and checked. It is on by default in hack mode, because a report of pattern
matches is not what someone in hack mode asked for.

Four rules hold the pass honest:

- **A dismissal is a result.** Most scanner leads are false. A reviewer that never
  clears anything is a reviewer whose confirmations mean nothing, so `safe` rejects
  the lead at a score of 5 and the briefing says out loud that this is expected.
- **Unread is not cleared.** A lead the answer never mentioned, a file that could not
  be re-read, a call that failed, an answer that was not JSON, a lead past the line
  cap — each one is counted in `skipped` and named in the closing note. Nothing is
  quietly assumed clean.
- **Reading source cannot prove reachability.** A confirmed verdict earns `likely` and
  no more; `confirmed` is kept for the probes that actually ran something. Quoting the
  expression that carries the untrusted value earns the top of that band, because a
  reviewer who can point at where the data enters has done the work the rule could not.
- **A model may argue one rung, not rewrite the report.** `clampSeverity` lets a low
  become a medium when the input turns out to be a constant. No number of confident
  sentences turns a low into a critical in one step.

The pass also asks the opposite question — what is wrong in these lines that no rule
mentioned — because a scanner only ever finds what somebody already wrote a rule for,
and the reason to have a model read the file at all is that it is not limited to the
list. Those come back as `source: model` findings with a `model-` rule name, capped at
`possible`, with `detail` and `fix` left empty because there is no rule here to quote:
the model's sentences live in `analysis`, printed under the model's own name.

Judging a lead by hand counts as a read too. `judge_finding` records an `analysis`
entry, so a model that opens the file itself gets the same honest presentation the
automatic pass gets, and the rule's stock wording stops being printed for that lead.

### STRIDE threat modeling & attack kill-chain graphs

`security_threat_model` maps trust boundaries across HTTP endpoints, database clients, subprocess execution boundaries, authentication gates, and sensitive data access to classify Spoofing, Tampering, Repudiation, Information Disclosure, Denial of Service, and Elevation of Privilege risks.

Beyond static counts, it synthesizes an end-to-end multi-stage attack kill-chain:
1. **Stage 1: Ingress & Initial Access** (unverified identity headers, exposed HTTP routes)
2. **Stage 2: Exploitation & Execution** (command parameter tampering, SQL injection, ReDoS)
3. **Stage 3: Privilege Escalation & Lateral Movement** (mass assignment of roles, filesystem access)
4. **Stage 4: Exfiltration & Impact** (credential leaks, stack trace disclosure, unlogged state modifications)

It evaluates overall kill-chain feasibility (`CRITICAL`, `HIGH`, `MODERATE`, `LOW`), correlates traversal attack paths across files, and identifies the single **critical chokepoint** where fortifying input validation or boundary controls breaks downstream exploitation.

In the terminal, `/hack` provides immediate security posture management:
- `/hack status` renders a cybersecurity posture dashboard (active mode, audit tool count, local scanner availability, threat profile, and last audit findings).
- `/hack soc` and `/hack iam` trigger autonomous incident response alert triage (PS9) and cloud IAM least-privilege mitigation (PS10).

---

## Proving the scanners work

A clean security report is ambiguous. It can mean the code is sound, or it can mean
the scanner was asleep, and from the outside those look identical. `/range` removes
the ambiguity: it plants a weakness it already knows the answer to and checks the
answer comes back.

There is one specimen for every rule the built-in scanners claim — twenty-eight of
them, from interpolated SQL to a container left running as root — and each is a pair:
a line with a real flaw in it, and the same line written safely. A run reports two
numbers that point in opposite directions. How much of what was planted was found,
and how often the safe twin was accused anyway. A detector that fires on everything
is as useless as one that fires on nothing, and the range is where both show up.

Detection is only the first stage. Each hit is carried through the rest of the
pipeline and checked at every step: flagged at the planted line, rated at the
expected severity, classified into the expected sink class, judged reachable by the
fuzz planner, and taken to the remediation outcome the specimen states. Six classes
can really be cleared by a one-line patch; the rest resolve to written guidance or
to nothing mechanical at all, and the range asserts exactly that rather than the
flattering answer. A bug found but misclassified is not a pass.

Then the drill. Synthetic specimens prove the regular expressions work; the drill
proves they work on your code. It takes one of the project's own files, copies the
text in memory, inserts a single bug line below the imports, and checks the finding
lands on that line — and that nothing new appears anywhere else in the file. Findings
that were already there are expected at their shifted position, so "collateral" means
a genuinely new accusation. Nothing is executed and nothing is written; the file on
disk is never opened for writing at all.

```
/range              the whole range, then the drill on real code
/range sql          only the SQL specimens
/range command      only the shell-injection ones
```

Coverage is derived from the scanner rule tables rather than kept in a list by hand,
so adding a detector without planting a specimen for it fails the test suite instead
of passing quietly. Two rules are declared out of range and say so in the output: the
dependency checks need a real lockfile and a real advisory feed, and a planted one
would prove nothing. The model has the same thing as `audit_range`, and it is told to
reach for it before describing a quiet audit as a safe codebase.

What the range does not tell you is anything about your own code, and its last line
says so: a clean range means the rules fire when a known bug is put in front of them,
not that your project is free of the things they look for. Those are two different
claims, and reading the first as the second is the mistake the whole feature exists to
prevent.

---

## Safety

**Paths are contained.** Every path a tool receives is resolved and checked
against the attached folders. Anything outside them is refused with an
explanation, including absolute paths, `~`, and paths that escape through `..`.

**Writes are backed up.** Before a file is overwritten, the previous version is
copied to `.super-nastik/backups/` with a timestamp. `/undo` restores it. Deleting
and moving go through the same backup, so nothing the agent removes is gone.

**Incomplete code is refused.** A write whose body contains a placeholder —
`// ... rest of the file`, `// existing code unchanged`, a bare ellipsis where code
belongs — is rejected before it touches the disk, because applying it would delete
working code. The model is told why and is expected to send an edit instead.

**Commands are screened.** A command is matched against a denylist before the
approval prompt is even shown, so a blocked command never reaches the shell.
Refused categories include recursive and forced deletes, disk formatting and
partitioning, writing to block devices, shutdown and reboot, piping a download
into a shell, privilege escalation, force pushes, `git reset --hard`,
`git clean -f`, `npm publish`, dropping databases, changing system accounts or
firewall rules, and fork bombs. This applies in every mode, including `yolo`.

**Reads are bounded.** Binary files are detected and skipped. Files above the
size limit are refused with a suggestion to search them instead. Command output is
trimmed before it reaches the model.

**Ignored by default.** `node_modules`, `.git`, `.hg`, `.svn`, `dist`, `build`,
`out`, `.next`, `.nuxt`, `__pycache__`, `.venv`, `target`, `vendor` and common
binary file types are skipped when searching and walking.

---

## Use it as a library

```js
import { createAgent } from "super-nastik";

const agent = await createAgent({
  folders: ["./my-project"],
  model: "qwen2.5-coder:7b",
  mode: "auto-edit",
  io: {
    // Called for anything that needs approval. Return "once", "always" or "deny".
    confirm: async (request) => {
      console.log(request.title);
      console.log(request.detail);
      return "once";
    },
  },
});

const result = await agent.send("add a /health endpoint that returns 200");
console.log(result.text);
```

---

## Development

```bash
npm run check    # the unit suites: diffs, globs, the denylist, containment, themes, settings
npm test         # the unit suites plus the integration tests against a mock provider
npm run doctor   # verify the configured provider is reachable
npm run test:pty # a real terminal, driven by keystrokes (needs util-linux `script`)
```

Unit suites live in `test/suites/` and are discovered automatically: drop a file
there that exports `register(test, { assert })` and it runs. They cover the
palettes and the drawing primitives, syntax highlighting, the settings schema
against the defaults in both directions, the `/config`, `/set` and `/theme`
commands, the team roles and their shared board, the prompt line's faint guess,
held lines and stashed pastes, where a long conversation is cut and what the
summariser is shown, the lexer and the binding resolver against code written to
confuse them, the post-edit gate's findings and the false positives it declines to
report, seven test runners' output read back as failures, the self-review's rules
against text a tool really leaves behind, and what the build script promises.

The integration suite starts a fake Ollama server and drives the real agent loop
against a real temporary folder, covering native tool calls, the text-protocol
fallback, approval and denial, plan-mode enforcement, command screening, path
containment, argument repair, truncation recovery, transcript trimming, automatic
and manual compaction, a real team of sub-agents reporting back, a failing project
repaired through node's own test runner, a turn handed its own diff before it is
allowed to call the work done, every surface agreeing on the same context figure,
and the pinned chrome and scroll commands degrading cleanly when there is no
terminal. Nothing in the suite needs a real model, a network connection or a
desktop.

A piped stdin never receives a control sequence, so the keys are checked
separately: `npm run test:pty` borrows a real pty from `script`, types `PageUp`,
`Ctrl+R`, `Ctrl+K`, an SGR mouse-wheel report, a `Right` arrow that takes the faint
guess, an `@` that opens the file list, an `Alt+Enter` that holds a line and a
bracketed paste with a newline inside it, and reads the bytes that come back. Each
run is given a home folder of its own, so it reads and writes none of your own
configuration or history. It skips itself with a message where `script` is not
available, which is why it is not part of `npm test`.

### Layout

```
cli/
  README.md             This file
  IDE.md                Why the desktop app is built the way it is, and what it reuses
  NASTIK.md             The project brief this agent reads about itself
  bin/super-nastik.js   Command-line entry point: flags, help, diagnostics
  scripts/
    build-exe.mjs       The portable folder and the single-file build
  src/
    theme.js            Six palettes, as 24-bit ANSI with degradation
    highlight.js        Syntax colouring for code blocks and diffs
    ui.js               Everything on screen: banner, About, panels, diffs, markdown, adaptive bars,
                        and the sink and watcher another front end draws from
    screen.js           The pinned header and status bar, drawn around the transcript
    scrollback.js       A bounded copy of the transcript, re-wrapped to the window
    viewer.js           The reading mode: what PageUp and the mouse wheel open, and End closes
    palette.js          The Ctrl+K list and every other picker: fuzzy scoring, rows, keys
    compose.js          The prompt line: the faint guess, `@path`, held lines, pasted blocks
    vim.js              The vim layer for the prompt line and for scrollback
    window.js           Opening in a terminal window of its own
    diff.js             Line diff, hunks, unified output
    lex.js              Turning JavaScript, TypeScript and JSX into tokens, with no dependencies
    symbols.js          Scopes, declarations and resolved references, one file at a time
    python.js           The same two readings for Python: indentation as blocks, and its own binding rules
    go.js               Go tokenizer, symbol extractor, and outline analyzer
    rust.js             Rust tokenizer, symbol extractor, and outline analyzer
    language.js         Which language a file is written in, and which reader answers about it
    codeindex.js        The cross-file index: declarations, uses, module resolution, the import graph
    refactor.js         Renames and moves planned on the index, refused whole rather than half applied
    diagnostics.js      The post-edit gate: what an edit broke, in the same result that reported it
    impact.js           Which test files can reach a change, and the run narrowed down to them
    testrun.js          Test output read as failures, and a loop that notices when it is stuck
    selfreview.js       A turn's own diff, read back against what it just said about it
    workspace.js        Attached folders, path containment, backups, walking
    config.js           Defaults, the settings schema, provider presets, file merging
    providers.js        Ollama, OpenAI-compatible and Anthropic adapters
    prompt.js           System prompt and product identity, in full and in brief
    tune.js             Reading the loaded model, and fitting the settings to it and to this machine
    repair.js           Argument repair, truncation recovery, transient retries
    context.js          Token estimation, budgets, trimming and where to cut a conversation
    research.js         Search, fetch, read, check the quote, count the sites, write the answer
    pricing.js          Token accounting and the price of a session
    mcp.js              Connecting to MCP servers and adopting their tools
    team.js             The roles a team is made of, and how their reports come back
    memory.js           Durable project notes
    skills.js           Saved playbooks
    learn.js            What each task did, whether it worked, and what this project has learned from it
    soul.js             SOUL.md, and what is known about you and about this project
    recall.js           A searchable index of every session this project has had
    jobs.js             Work that happens when nobody is waiting for it
    background.js       Commands that keep running after the call that started them
    worktree.js         A checkout per piece of work: what it changed, and merging it back whole
    soma.js             How the session is going, and the four dials it moves
    hooks.js            Commands run around a tool call
    checkpoints.js      Snapshots to rewind to
    session.js          Saving and resuming a conversation
    agent.js            The agent loop
    repl.js             Interactive shell and slash commands
    index.js            Library entry point
    security/
      toolbox.js        What security tooling this machine has, and what to do without it
      scanners.js       The built-in zero-dependency scanners
      findings.js       The one shape every scanner speaks
      fuzz.js           Mutation fuzzing: payloads, sink models, and proof a finding is real
      recon.js          Live-target recon, behind an explicit authorisation
      orchestrator.js   The goal-driven audit controller and its visible trace
      review.js         Handing every lead back to the model with the real lines around it
      rootcause.js      Grouping findings by shared cause, so one fix can resolve many
      remediate.js      Detect, explain, patch, verify, retry — a fix proven against the detector
      range.js          Planted bugs and the drill that proves the scanners still fire
      report.js         The terminal report and the Markdown one
      threatmodel.js    Threat profiles and automated STRIDE threat modeling
      dataflow.js       Conservative taint tracing from untrusted source to sensitive sink
      poc.js            Safe Proof-of-Concept synthesis and reachability verification
      harden.js         Defense-in-depth architectural hardening advisor
      cvss.js           Automated CVSS v3.1 scoring and CWE classification
      compliance.js     OWASP Top 10 (2021) and ASVS compliance mapping engine
      advanced.js       AST-level pattern scanning and structural security checks
      authorization.js  Authorization gap detection and role boundary inspection
      cicd.js           CI/CD pipeline workflow configuration security scanner
      dependency.js     Dependency graph reachability analysis
      invariants.js     Semantic invariant and assertion safety checks
      regression.js     Security snapshot baselines and regression tracking
      soc.js            Autonomous SOC alert triage, log correlation, critical conflict adaptation, and containment (PS9)
      iam.js            Autonomous Cloud IAM least-privilege mitigator, dependency simulation, and policy refinement (PS10)
      demo.js           Turnkey agentic demonstration harness for hackathon presentation and video recording
    tools/
      files.js          read_file, write_file, edit_file, list_dir, glob, grep
      code.js           outline, find_symbol, find_references, deps, project_map
      patch.js          multi_edit, apply_patch, insert_at, rename_symbol, move_file, delete_file
      verify.js         check_syntax, run_tests, impacted_tests, verify
      git.js            git_status, git_diff, git_log, git_branch
      worktree.js       worktree_start, worktree_diff, worktree_merge, worktree_discard, worktree_list
      web.js            fetch_url, web_search
      research.js       deep_research
      shell.js          run_command, start_command, read_output, stop_command, list_commands, system_info
      plan.js           update_plan
      task.js           task, team_run, blackboard
      knowledge.js      remember, recall, recall_sessions, suggest_standing, list_skills, use_skill
      audit.js          security_audit, security_findings, judge_finding, fuzz_finding, remediate_finding, audit_plan, audit_range, security_threat_model, security_taint_trace, security_poc, security_harden
      index.js          Tool registry: every built-in tool, grouped, plus MCP
  test/
    check.js            Unit checks
    suites/             Unit suites, discovered automatically
    run.js              Integration tests with a mock provider
    pty.js              A real terminal, driven by keystrokes
```

---

## Ship it

Two builds, both from one script, and neither needs anything installed on the
machine that will run the result:

```bash
npm run build            # the portable folder and, if it can, a single file
npm run build:portable   # only the folder
```

**The portable folder** — `dist/super-nastik-<version>-<platform>-<arch>/` — holds
the Node binary the build was made with, the source tree, and a launcher
(`super-nastik.cmd` on Windows, `./super-nastik` elsewhere). Copy it to a machine
with no Node at all and it runs.

**The single file** — `dist/super-nastik.exe`, or `dist/super-nastik` — is Node's
own single-executable format. The sources travel as one embedded asset and are
unpacked to `~/.super-nastik/runtime/<version>/` the first time you run it, once
per version. Injecting the asset into the binary needs `postject`, which is a
build-time tool and deliberately not a dependency of the product:

```bash
npm install --no-save postject
npm run build
```

Without it the script says so and leaves the portable folder, which already runs
anywhere. Single-file builds need Node 20 or newer; the portable folder does not.

---

## The desktop app

The agent core does not know that a terminal is drawing it, and `../app` is what that fact
makes possible: the same core in a window, loaded by a plain `import` rather than spoken to
over a socket. Every tool, approval, memory, standing instruction, recall index and learned
playbook is shared, because it is the same code reading the same folders — a turn in the window
and a turn in this terminal are the same turn, drawn differently.

Drawn differently is now literal. `ui.setSink(fn)` tees every line the product writes, and
`ui.setWatcher(fn)` does the same for tool calls: the renderers here offer the call, its result
and its output as objects before they draw a row of any of them, and a front end that returns
true has taken it, so nothing is printed. That is how the window shows a tool call as a card it
animates while the call runs and resolves in place when it finishes, and how a proposed write
arrives there as grouped hunks it can draw line by line rather than as the text of a diff. With
no watcher installed it costs one null check, so this terminal prints exactly what it always did.

Nothing is hosted and there is no account: the app runs the core in its own process, so the
only request that leaves the machine is the one to your own model provider. `app/README.md` is
how to run it and what it does. `IDE.md` in this folder is the design note behind it — why
Electron rather than the three alternatives, which of these files travel unchanged, the channel
the window speaks, the build order, and the risks worth naming.

---

## Licence

Proprietary — All Rights Reserved. Copyright (c) 2026 Sai Ram Dash. See [LICENSE](./LICENSE).

Super Nastik is published by Nastik AI and developed by Hardik.
