// The app's checks: no Electron, no window, no model.
//
// Three kinds of thing are proved here. First, that every file parses and carries no control
// bytes. Second, that the wiring lines up — every element the renderer looks up exists in the
// page, every bridge action it calls is exposed by the preload, every channel the preload can
// invoke has a handler in the main process. Third, that the markdown renderer does what it
// claims with text nobody vouched for, which is tested against the small DOM in `dom.js`.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { install, html } from "./dom.js";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const repo = path.resolve(root, "..");

install();

const { renderMarkdown, renderInline, highlight } = await import(pathToFileURL(path.join(root, "ui", "markdown.js")).href);
const { coreDir, themeVars, capOutput } = await import(pathToFileURL(path.join(root, "src", "core.js")).href);

const read = (...parts) => fs.readFile(path.join(root, ...parts), "utf8");
const box = () => document.createElement("div");
// Rendered into a throwaway element, then unwrapped, so a test reads as the markup the block
// actually contains.
const md = (text) => html(renderMarkdown(text, box())).replace(/^<div>/, "").replace(/<\/div>$/, "");

const SOURCES = [
  "src/main.js",
  "src/core.js",
  "src/preload.cjs",
  "ui/app.js",
  "ui/markdown.js",
  "ui/index.html",
  "ui/style.css",
  "scripts/check.js",
  "scripts/dom.js",
  "scripts/live.js",
  "package.json",
  "README.md",
];

const results = [];
const test = (name, fn) => results.push({ name, fn });

test("every script parses", async () => {
  for (const file of SOURCES.filter((name) => /\.(?:js|cjs)$/.test(name))) {
    await run(process.execPath, ["--check", path.join(root, file)]);
  }
});

// The CLI forbids raw escape and NUL bytes in source and enforces it with a byte sweep. The same
// rule holds here: an escape written as a literal byte is invisible in review and survives copy
// and paste into places it should not reach.
test("no escape or NUL bytes anywhere in the app", async () => {
  for (const file of SOURCES) {
    const bytes = await fs.readFile(path.join(root, file));
    assert.equal(bytes.indexOf(0x1b), -1, `${file} contains a raw escape byte`);
    assert.equal(bytes.indexOf(0x00), -1, `${file} contains a NUL byte`);
  }
});

test("the preload stays CommonJS, because a sandboxed preload has no module loader", async () => {
  const source = await read("src", "preload.cjs");
  assert.match(source, /require\("electron"\)/);
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /^\s*export\s/m);
});

test("the window cannot name its own channel", async () => {
  const source = await read("src", "preload.cjs");
  const calls = source.match(/invoke\(([^)]*)/g) || [];
  assert.ok(calls.length >= 8, "the bridge should expose the actions the window needs");
  for (const call of calls) {
    assert.match(call, /invoke\("[a-z/]+"/, `every channel must be a literal: ${call}`);
  }
  assert.doesNotMatch(source, /exposeInMainWorld\([^)]*ipcRenderer\s*\)/);
});

test("the page forbids remote content", async () => {
  const page = await read("ui", "index.html");
  const policy = /content="([^"]*default-src[^"]*)"/.exec(page);
  assert.ok(policy, "index.html must carry a content security policy");
  for (const rule of ["default-src 'none'", "script-src 'self'", "connect-src 'none'", "form-action 'none'"]) {
    assert.ok(policy[1].includes(rule), `the policy is missing ${rule}`);
  }
});

test("the page has no inline script, style or handler", async () => {
  const page = await read("ui", "index.html");
  assert.doesNotMatch(page, /<script(?![^>]*\ssrc=)[^>]*>/, "no inline script");
  assert.doesNotMatch(page, /<style/, "no inline stylesheet");
  assert.doesNotMatch(page, /\sstyle="/, "no style attributes");
  assert.doesNotMatch(page, /\son[a-z]+="/, "no event handler attributes");
});

test("the page loads nothing over the network", async () => {
  const page = await read("ui", "index.html");
  const remote = page.match(/(?:src|href)="https?:\/\/[^"]*"/g) || [];
  assert.deepEqual(remote, []);
});

test("the renderer has no dependencies", async () => {
  for (const file of ["app.js", "markdown.js"]) {
    const source = await read("ui", file);
    for (const match of source.matchAll(/(?:^|\n)import[^;]*?from\s*"([^"]+)"/g)) {
      assert.ok(match[1].startsWith("./"), `${file} may only import its own siblings, not ${match[1]}`);
    }
  }
});

test("every element the renderer looks up exists in the page", async () => {
  const page = await read("ui", "index.html");
  const source = await read("ui", "app.js");
  const present = new Set([...page.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
  const wanted = [...source.matchAll(/\bat\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.ok(wanted.length > 20, "the renderer should be reading the page it ships with");
  for (const id of wanted) assert.ok(present.has(id), `app.js looks for #${id}, which the page does not have`);
});

test("every bridge action the renderer calls is exposed by the preload", async () => {
  const preload = await read("src", "preload.cjs");
  const source = await read("ui", "app.js");
  const exposed = new Set([...preload.matchAll(/^\s{2}(\w+):/gm)].map((match) => match[1]));
  const used = new Set([...source.matchAll(/\bbridge\.(\w+)\(/g)].map((match) => match[1]));
  assert.ok(used.size >= 7, "the window should be using the bridge");
  for (const name of used) assert.ok(exposed.has(name), `app.js calls nastik.${name}, which the preload does not expose`);
});

test("the main process handles every channel the preload can invoke", async () => {
  const preload = await read("src", "preload.cjs");
  const main = await read("src", "main.js");
  const asked = new Set([...preload.matchAll(/invoke\("([^"]+)"/g)].map((match) => match[1]));
  const handled = new Set([...main.matchAll(/ipcMain\.handle\("([^"]+)"/g)].map((match) => match[1]));
  for (const channel of asked) assert.ok(handled.has(channel), `nothing in main.js answers ${channel}`);
  for (const channel of handled) assert.ok(asked.has(channel), `main.js answers ${channel}, which nothing can reach`);
});

// The other direction of the same wiring. Events travel one way — main to window — so nothing
// fails loudly when the two sides stop agreeing: an event nobody handles is a feature that
// silently does nothing, and a handler for an event nobody sends is dead code that reads as
// support for something the product does not do.
test("the window handles every event the main process sends, and no others", async () => {
  const main = await read("src", "main.js");
  const core = await read("src", "core.js");
  const source = await read("ui", "app.js");
  const sent = new Set([
    ...[...main.matchAll(/\bsend\("([^"]+)"/g)].map((match) => match[1]),
    ...[...core.matchAll(/\bemit\("([^"]+)"/g)].map((match) => match[1]),
  ]);
  sent.delete("event"); // the envelope every event rides in, not an event itself
  const handled = new Set([...source.matchAll(/channel === "([^"]+)"/g)].map((match) => match[1]));
  assert.ok(sent.size >= 8, "the core should be telling the window what is happening");
  for (const channel of sent) assert.ok(handled.has(channel), `nothing in app.js reacts to ${channel}`);
  for (const channel of handled) assert.ok(sent.has(channel), `app.js waits for ${channel}, which nothing sends`);
});

test("both sides of the bridge agree on the envelope events ride in", async () => {
  const main = await read("src", "main.js");
  const preload = await read("src", "preload.cjs");
  assert.match(main, /webContents\.send\("event",/);
  assert.match(preload, /ipcRenderer\.on\("event",/);
});

// A folder that has been moved or renamed is the ordinary way an open fails, and the window
// answers a failure by falling back to its welcome panel. If the failure did not carry the
// recent folders that panel would come up empty and the one place the user could click is the
// file picker — for a folder they had open a minute ago.
test("a failed open still offers the folders that opened before", async () => {
  const main = await read("src", "main.js");
  const failure = /send\("session\/failed",\s*\{([^}]*)\}/.exec(main);
  assert.ok(failure, "main.js must tell the window when a folder cannot be opened");
  assert.match(failure[1], /recent:/, "the failure has to carry the recent folders with it");
});

// ---- the security surface ---------------------------------------------------------------------
//
// The window can now start an audit, run the range and turn on hack mode, which means the product
// has two front ends able to begin a security run. What follows holds them to one rule: the
// decision that lets a real host be probed is made in the core, in one place, and the window can
// only carry a typed string to it and draw what comes back.

test("the rule that authorizes a live probe lives in the core, not in the window", async () => {
  const audit = await fs.readFile(path.join(coreDir(), "repl.js"), "utf8");
  assert.match(
    audit,
    /String\(typed \?\? ""\)\.trim\(\)\.toLowerCase\(\) !== flags\.target\.toLowerCase\(\)/,
    "repl.js must be the one place a typed hostname is judged against the target",
  );
  const source = await read("ui", "app.js");
  const answers = [...source.matchAll(/(?<!function )\bsendHost\(([^)]*)\)/g)].map((match) => match[1]);
  assert.ok(answers.length >= 4, "every way out of the dialog should answer it");
  for (const argument of answers) {
    assert.ok(
      argument === "dom.hostTyped.value" || argument === '""',
      `the window may only send what was typed or nothing at all, not ${argument}`,
    );
  }
});

test("the window forwards the typed text and nothing else", async () => {
  const source = await read("ui", "app.js");
  assert.match(source, /bridge\.authorized\(request\.id, typed\)/, "the answer travels as it stands");
  const body = /function sendHost\(typed\) \{([\s\S]*?)\n\}/.exec(source);
  assert.ok(body, "app.js must have a sendHost");
  assert.doesNotMatch(body[1], /target/, "the window must not judge the answer it is carrying");
});

// A finding quotes the user's own code and a justification written by a model. Neither is
// something this window should hand to an HTML parser, so the renderer has no way to do it.
test("nothing in the renderer turns text into markup", async () => {
  for (const file of ["app.js", "markdown.js"]) {
    const source = await read("ui", file);
    assert.doesNotMatch(source, /innerHTML\s*=/, `${file} assigns innerHTML`);
    assert.doesNotMatch(source, /insertAdjacentHTML\(|outerHTML\s*=|document\.write\(/, `${file} writes markup`);
  }
});

test("the app audits through the core's own auditor, with no terminal attached", async () => {
  const source = await read("src", "core.js");
  assert.match(source, /repl\.parseAuditFlags\(/, "the flags must be checked by the code the terminal uses");
  // The agent is handed over as well as the workspace, and that is not decoration. The review pass
  // asks the configured model about the real lines behind every lead, and the only way it can ask
  // is through the agent — which is also what puts those tokens on this session's meter instead of
  // spending them somewhere nothing counts.
  assert.match(source, /repl\.runAudit\(flags, \{ workspace, config, rl: null, agent, authorize, printReport: false \}\)/);
  assert.match(source, /parts\.push\(input\.review \? "--review" : "--no-review"\)/, "the window's tick must beat the mode's default, in both directions");
  assert.match(source, /input\.threatModel/, "the window must pass its threat profile to the core");
  assert.match(source, /input\.baseline/, "the window must pass its baseline choice to the core");
  assert.match(source, /repl\.runRangeCommand\(String\(only \|\| ""\), \{ workspace, printResult: false \}\)/);
  assert.match(source, /command\(on \? "\/hack on" : "\/hack off"\)/, "hack mode goes through the command that owns it");
});

test("the audit IPC preserves profile and baseline choices", async () => {
  const source = await read("src", "main.js");
  const handler = source.slice(source.indexOf('ipcMain.handle("audit/run"'), source.indexOf('ipcMain.handle("audit/authorized"')) ;
  assert.match(handler, /threatModel: String\(input\?\.threatModel/);
  assert.match(handler, /baseline: String\(input\?\.baseline/);
});

test("the app wires threatmodel, dependencies, and compliance across core, preload, main and ui", async () => {
  const core = await read("src", "core.js");
  const main = await read("src", "main.js");
  const preload = await read("src", "preload.cjs");
  const ui = await read("ui", "app.js");

  assert.match(core, /auditDependencies/);
  assert.match(core, /auditCompliance/);
  assert.match(core, /threatModel/);

  assert.match(main, /ipcMain\.handle\("audit\/dependencies"/);
  assert.match(main, /ipcMain\.handle\("audit\/compliance"/);
  assert.match(main, /ipcMain\.handle\("audit\/threatmodel"/);

  assert.match(preload, /dependencies:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("audit\/dependencies"\)/);
  assert.match(preload, /compliance:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("audit\/compliance"\)/);
  assert.match(preload, /threatModel:\s*\(profile\)\s*=>\s*ipcRenderer\.invoke\("audit\/threatmodel",\s*profile\)/);

  assert.match(ui, /bridge\.dependencies\(\)/);
  assert.match(ui, /bridge\.compliance\(\)/);
  assert.match(ui, /bridge\.threatModel\(/);
});

test("the security card provides quick buttons for STRIDE, supply-chain and OWASP audits", async () => {
  const html = await read("ui", "index.html");
  assert.match(html, /id="threatRun"/);
  assert.match(html, /id="depsRun"/);
  assert.match(html, /id="complianceRun"/);
});

test("reactivating the app restores the remembered workspace", async () => {
  const source = await read("src", "main.js");
  const activate = source.slice(source.indexOf('app.on("activate"'), source.indexOf('app.on("before-quit"')) ;
  assert.match(activate, /createWindow\(\)/);
  assert.match(activate, /readLast\(\)/);
  assert.match(activate, /openFolders\(folders\)/);
});

test("glass styling keeps semantic notice and error surfaces", async () => {
  const source = await read("ui", "style.css");
  assert.match(source, /\.block\.error\s*\{[^}]*background:/s);
  assert.match(source, /\.block\.notice\s*\{[^}]*background:/s);
  assert.match(source, /\.block\.error\.block\.error/);
  assert.match(source, /\.block\.notice\.block\.notice/);
});

// A parked question is a dialog the window has already closed and a promise nothing will settle.
// The next audit would wait behind it forever, so both the run and the shutdown release them.
test("no authorize question outlives the run that asked it", async () => {
  const source = await read("src", "core.js");
  const drains = source.match(/for \(const \[, resolve\] of authorizing\) resolve\(""\);/g) || [];
  assert.ok(drains.length >= 2, "the audit's finally and dispose must both release the dialog");
});

test("the security channels refuse before a folder is open", async () => {
  const main = await read("src", "main.js");
  for (const channel of ["audit/run", "range/run", "hack/set"]) {
    const start = main.indexOf(`ipcMain.handle("${channel}"`);
    assert.ok(start > 0, `main.js does not answer ${channel}`);
    const next = main.indexOf("ipcMain.handle(", start + 1);
    const handler = main.slice(start, next === -1 ? main.length : next);
    assert.match(handler, /No folder is open yet\./, `${channel} would run with nothing to read`);
  }
});

test("the severity ladder the window draws is the core's, not a second copy", async () => {
  const findings = await import(pathToFileURL(path.join(coreDir(), "security", "findings.js")).href);
  const core = await read("src", "core.js");
  assert.match(core, /severity: \[\.\.\.findings\.SEVERITY\]/, "info() must publish the ladder it was handed");
  assert.match(core, /specimens: range\.RANGE_SIZE/, "the scoreboard's total comes from the range");
  const source = await read("ui", "app.js");
  const fallback = /const LADDER = \[([^\]]*)\]/.exec(source);
  assert.ok(fallback, "app.js needs a ladder for the paint before the core has answered");
  const rungs = fallback[1].split(",").map((word) => word.trim().replace(/^"|"$/g, "")).filter(Boolean);
  assert.deepEqual(rungs, [...findings.SEVERITY], "the window's fallback ladder has drifted from the real one");
  assert.match(source, /state\.info\?\.security\?\.severity \|\| LADDER/, "the drawn ladder must come from the core");
});

test("every severity pill the window can draw has a colour", async () => {
  const findings = await import(pathToFileURL(path.join(coreDir(), "security", "findings.js")).href);
  const sheet = await read("ui", "style.css");
  for (const rung of findings.SEVERITY) {
    assert.ok(sheet.includes(`.pill.sev-${rung}`), `style.css has no colour for a ${rung} finding`);
  }
});

// Asking to probe a host and being refused is the interesting case: the audit still runs, still
// finds things, and the caption above them must not read as though the host had been reached.
test("a report says what was asked for as well as what was reached", async () => {
  const audit = await fs.readFile(path.join(coreDir(), "repl.js"), "utf8");
  assert.match(
    audit,
    /return \{ \.\.\.report, target: flags\.target, probed: Boolean\(flags\.target\) \}/,
    "runAudit must report the effective target, which an unmatched authorization has already emptied",
  );
  const core = await read("src", "core.js");
  assert.match(core, /requested: flags\.target/, "the window still needs the hostname that was asked for");
  const source = await read("ui", "app.js");
  assert.match(source, /report\?\.requested && !report\?\.target/, "the window must say when a probe was refused");
});

// ---- the live view ----------------------------------------------------------------------------
//
// A window draws a tool call as a card it can animate rather than as rows of terminal text. The
// terminal's three renderers tee what they were told to a watcher, the core turns that into three
// events, and the window resolves one card from them. What follows holds that path to the two
// things that would break it quietly: a call arriving as both a card and the text of the card, and
// a tool result large enough that drawing it means moving a file through IPC to be folded shut.

test("the terminal offers a tool call before it prints one", async () => {
  const source = await fs.readFile(path.join(coreDir(), "ui.js"), "utf8");
  assert.match(source, /export function setWatcher\(/, "ui.js must let a front end watch tool calls");
  for (const kind of ["start", "result", "output"]) {
    assert.match(source, new RegExp(`watched\\(\\{ kind: "${kind}"`), `a ${kind} is not offered to the watcher`);
  }
  // Returning true absorbs, exactly as the sink does, which is the whole reason a window never
  // receives a card and the text of that card both.
  assert.match(source, /return watcher\(event\) === true;/, "the absorb contract must be a strict true");
  assert.match(source, /catch \{ watcher = null; return false; \}/, "a faulting watcher must drop itself, not the call");
});

test("the core takes every tool call it is offered, and stamps one id across the three events", async () => {
  const source = await read("src", "core.js");
  assert.match(source, /ui\.setWatcher\(\(event\) => \{/, "the core must install a watcher");
  for (const [kind, channel] of [["start", "tool/start"], ["result", "tool/end"], ["output", "tool/output"]]) {
    const branch = new RegExp(`if \\(event\\.kind === "${kind}"\\) \\{([\\s\\S]*?)\\n {6}\\}`);
    const found = branch.exec(source);
    assert.ok(found, `the watcher ignores a ${kind}`);
    assert.match(found[1], new RegExp(`emit\\("${channel}",`), `a ${kind} must reach the window as ${channel}`);
    assert.match(found[1], /\bid: openCall\b/, `${channel} must name the call it belongs to`);
    assert.match(found[1], /return true;/, `a ${kind} the window has taken must not be printed as well`);
  }
  assert.match(source, /ui\.setWatcher\(null\)/, "dispose must take the watcher down with the sink");
});

test("a tool result is cut before it crosses the bridge, and says how much was cut", () => {
  const small = capOutput("one\ntwo\nthree");
  assert.equal(small.text, "one\ntwo\nthree", "output that fits is handed over untouched");
  assert.equal(small.dropped, 0);
  assert.equal(small.truncated, false);

  const long = capOutput(Array.from({ length: 500 }, (unused, index) => `line ${index + 1}`).join("\n"), { lines: 400 });
  assert.equal(long.text.split("\n").length, 400);
  assert.equal(long.dropped, 100, "the window is told what it is not being shown");
  assert.equal(long.truncated, true);
  assert.match(long.text, /^line 1\n/, "the head is what survives");

  const wide = capOutput(Array.from({ length: 5 }, () => "x".repeat(29)).join("\n"), { lines: 10, chars: 50 });
  assert.ok(wide.text.length <= 50, `${wide.text.length} characters is over the allowance`);
  // A cut that lands mid-line hands the window half a line of somebody's source and calls it a
  // result, so the character allowance gives ground back to the last newline before it.
  for (const row of wide.text.split("\n")) assert.equal(row.length, 29, `a line was cut in half: ${row.length} of 29`);
  assert.equal(wide.dropped, 4);
  assert.equal(wide.truncated, true);
});

test("a write shows the change itself, and only the changed part of it travels", async () => {
  const source = await read("src", "core.js");
  assert.match(source, /hunks: groupHunks\(request\?\.hunks\)/, "an approval must carry the change as hunks");
  assert.match(source, /diff\.hunks\(flat, 3\)/, "the grouping is the core's, not a second copy of it");
  assert.match(source, /if \(rows \+ group\.lines\.length > DIFF_LINES && kept\.length\) break;/,
    "a diff is cut between hunks, because half a hunk reads as a change nobody made");

  const window = await read("ui", "app.js");
  assert.match(window, /const drawn = drawDiff\(request\.hunks\);/, "the window must draw the hunks it is sent");
  assert.match(window, /dom\.askDetail\.hidden = drawn;/,
    "the rendered diff and the plain text are two views of one change, so exactly one is shown");
});

// The card is the only thing on screen that changes after it has been drawn. Everything else the
// window prints is appended and left alone, so a mistake here is the one that shows a call twice.
test("a card is finished where it stands rather than drawn a second time", async () => {
  const source = await read("ui", "app.js");
  for (const name of ["finishCall", "callOutput"]) {
    const body = new RegExp(`function ${name}\\(payload\\) \\{([\\s\\S]*?)\\n\\}`).exec(source);
    assert.ok(body, `app.js must have a ${name}`);
    assert.match(body[1], /state\.calls\.get\(payload\.id\)/, `${name} must find the card the id belongs to`);
    assert.doesNotMatch(body[1], /dom\.blocks\.appendChild/, `${name} appends a block instead of resolving one`);
  }
  assert.match(source, /while \(state\.calls\.size > 200\)/, "an all-day session must not keep every card it drew");
});

test("a new folder starts with an empty rail, not the last project's", async () => {
  const source = await read("ui", "app.js");
  const body = /function applyInfo\(info, announce\) \{([\s\S]*?)\n\}/.exec(source);
  assert.ok(body, "app.js must have an applyInfo");
  assert.match(body[1], /state\.files\.clear\(\)/, "the files rail belongs to the folder that was open");
  assert.match(body[1], /state\.calls\.clear\(\)/, "and so do the cards still waiting to be resolved");
});

// Reduced motion is a request to stop things moving, not a request to lose the information the
// movement was carrying. A call that runs for a minute has to stay distinguishable from one that
// finished, which means every endless animation needs a still counterpart in the same stylesheet.
test("nothing animates forever without something to read in its place", async () => {
  const sheet = await read("ui", "style.css");
  const at = sheet.indexOf("@media (prefers-reduced-motion: reduce)");
  assert.ok(at > 0, "the stylesheet must answer prefers-reduced-motion");
  const quiet = sheet.slice(at);
  let endless = 0;
  for (const [, selector, body] of sheet.slice(0, at).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/\binfinite\b/.test(body)) continue;
    endless += 1;
    assert.ok(quiet.includes(selector.trim()), `${selector.trim()} loops forever with nothing said for a still window`);
  }
  assert.ok(endless >= 2, "the phase dot and the running call both pulse, so both should have been found");
});

test("every part of the live view the window builds has a style", async () => {
  const sheet = await read("ui", "style.css");
  for (const selector of [
    ".call", ".call.running > summary .tick", ".call.went > summary .tick", ".call.broke > summary .tick",
    ".call > summary .took", ".call .out > pre", ".ask .diff", ".ask .diff .hunk", ".files", ".files .row.wrote",
    "@keyframes breathe",
  ]) {
    assert.ok(sheet.includes(selector), `style.css has no rule for ${selector}`);
  }
  // Colour alone would be no use to a reader who cannot separate red from green, so an added line
  // and a removed one differ by their sign and their border as well as by their tint.
  for (const [side, expect] of [[".in", "--ok"], [".out", "--err"]]) {
    const rule = new RegExp(`\\.ask \\.diff \\${side} \\{([^}]*)\\}`).exec(sheet);
    assert.ok(rule, `style.css has no rule for a ${side} line`);
    assert.match(rule[1], /border-left-color/, `a ${side} line needs an edge, not only a tint`);
    assert.ok(rule[1].includes(expect), `a ${side} line should be tinted with var(${expect})`);
  }
  const window = await read("ui", "app.js");
  assert.match(window, /const SIGN = \{ add: "\+", del: "-", equal: " " \};/, "and a sign in the text itself");
});

// The window is a chat interface with a terminal's manners, and both halves of that are testable.
// The layout is three columns that can each be folded away, and the transcript is two shapes — what
// you typed and what came back — so a long session can be skimmed rather than read.
test("the window lays out as three foldable columns with a chat-shaped transcript", async () => {
  const sheet = await read("ui", "style.css");
  for (const selector of [
    ".body {", ".body.solo {", ".body.norail {", ".body.norail.solo {",
    ".block.you {", ".block.prose {", ".rail {", ".rails {", ".bars,", ".wordmark {",
    ".folders", ".lane", ".family", ".links", ".licence {",
  ]) {
    assert.ok(sheet.includes(selector), `style.css has no rule for ${selector.replace(/[ ,{]+$/, "")}`);
  }
  // Both sides fold to the conversation, never the other way about: the transcript is the thing
  // the window is for, so it is the one column with no rule that can hide it.
  assert.doesNotMatch(sheet, /\.stream \{[^}]*display:\s*none/, "the transcript may never be the thing that folds away");
  const three = /\.body \{([^}]*)\}/.exec(sheet);
  assert.ok(three, "style.css has no .body rule");
  assert.match(three[1], /grid-template-columns:\s*var\(--lane\) minmax\(0, 1fr\) var\(--rail\)/, "rail, conversation, panel");
});

// Four decisions belong under the prompt because all four are made mid-conversation: which model
// answers, how much it may do unasked, the palette, and whether the reasoning is shown. Each needs
// a style, and the two that carry state need to show it without relying on colour alone.
test("the composer bar's pickers and the thinking switch are all styled", async () => {
  const sheet = await read("ui", "style.css");
  for (const selector of [
    ".bar {", ".menu {", ".bar .pick, .bar .switch {", ".bar .pick .val {", ".bar .pick[aria-expanded=\"true\"]",
    ".sheet {", ".sheet[hidden]", ".list {", ".list .row {", ".list .row.on", ".list .row small",
    ".bar .switch .track {", ".bar .switch .knob {", ".bar .switch[aria-pressed=\"true\"]", ".bar .switch.idle",
    ".tick.wide {",
  ]) {
    assert.ok(sheet.includes(selector), `style.css has no rule for ${selector.replace(/[ ,{]+$/, "")}`);
  }
  // The chosen model is marked by a bar down the row's edge as well as by the accent, because a
  // menu that says which one is live using colour alone says nothing to a reader who cannot see it.
  const on = /\.list \.row\.on::before \{([^}]*)\}/.exec(sheet);
  assert.ok(on, "the current row needs an edge, not only a tint");
  assert.match(on[1], /background:\s*var\(--accent\)/);
  // And the switch moves its knob, so "on" is a position as well as a colour.
  const knob = /\.bar \.switch\[aria-pressed="true"\] \.knob \{([^}]*)\}/.exec(sheet);
  assert.ok(knob, "the switch must move something when it is on");
  assert.match(knob[1], /transform:\s*translateX/);
});

// A picker that writes a setting behind the core's back is a second source of truth. There is
// exactly one place a mode or a model can change, and it is the slash command that owns it.
test("every control under the prompt goes through the command that owns it", async () => {
  const window = await read("ui", "app.js");
  assert.match(window, /bridge\.setControl\(name, value\)/, "the pickers hand a name and a value to the core");
  assert.match(window, /await refreshInfo\(\);/, "and read the setting back rather than trusting the click");
  for (const id of ["modelBtn", "modeBtn", "themeBtn", "thinkToggle", "modelSheet", "modeSheet", "themeSheet", "thinkState"]) {
    assert.ok(window.includes(`at("${id}")`), `the window never looks up #${id}`);
  }
  const core = await read("src", "core.js");
  for (const [control, command] of [["model", "/model"], ["mode", "/mode"], ["theme", "/theme"], ["thinking", "/think"]]) {
    assert.match(core, new RegExp(`${control}: \\(value\\) => \`${command}`), `setControl has no route for ${control} through ${command}`);
  }
});

// ---- the mark and the About card --------------------------------------------------------------

// The logo in the header is the company's own artwork, layered and masked so each band can turn at
// its own rate, not a ring drawn with border-radius that happens to look like it. That distinction
// is worth a test because the CSS version is the easy thing to fall back to, and it is not the
// logo. The artwork has to be on disk, both instances have to be built from it, and the warp it is
// filtered through has to exist in the page, because CSS has no displacement map.
test("the mark is the company's artwork, layered, warped and quicker while a turn runs", async () => {
  const sheet = await read("ui", "style.css");
  const page = await read("ui", "index.html");
  const window_ = await read("ui", "app.js");

  // Every image the stylesheet asks for is shipped beside it. A url() that resolves to nothing
  // leaves three empty boxes where the mark should be, and nothing else in the window says so.
  const wanted = [...sheet.matchAll(/url\("([^"#)]+)"\)/g)].map((found) => found[1]);
  assert.ok(wanted.includes("logo-320.webp"), "the mark has to be built from the artwork, not from CSS shapes");
  for (const file of new Set(wanted)) {
    await assert.doesNotReject(fs.access(path.join(root, "ui", file)), `style.css asks for ui/${file}, which is not there`);
  }

  // Three bands and a highlight, in both places the mark appears.
  for (const id of ["brandLogo", "welcomeLogo"]) {
    const mark = new RegExp(`id="${id}"[^]*?</span>\\s*</span>`).exec(page);
    assert.ok(mark, `index.html has no mark with id ${id}`);
    for (const part of ["layer outer", "layer mid", "layer core", "class=\"sweep\"", "class=\"glow\""]) {
      assert.ok(mark[0].includes(part), `#${id} is missing its ${part}`);
    }
  }

  // The displacement map is what makes it read as metal. It is an SVG filter because there is no
  // CSS equivalent, it is defined once, and both marks point at the same one.
  assert.match(page, /<filter id="chrome"/, "the page has no warp filter for the mark to use");
  assert.match(page, /<feDisplacementMap/, "a turbulence with nothing displacing by it does nothing");
  assert.match(sheet, /filter:\s*url\(#chrome\)/, "the mark never reaches the filter the page defines");
  assert.ok(sheet.includes(".filters {"), "the filter host needs a rule that keeps it off the screen");

  // Speed is the one thing the mark says out loud, so it is driven from the turn state rather than
  // left as decoration, and the class it is driven with has to exist.
  assert.match(sheet, /\.logo\.busy \{[^}]*--spin:/, "there is no faster state for the mark to be put into");
  assert.match(window_, /classList\.toggle\("busy", state\.busy\)/, "nothing ever puts the mark into it");
});

// The About card is the only card in the rail that says nothing about the session in front of you,
// so it takes the least room — but taking less room may not mean losing the attribution. The rule
// is that the tagline, the links and who built it stay in view, and only the prose folds.
test("the About card folds its prose and keeps its attribution in view", async () => {
  const page = await read("ui", "index.html");
  const sheet = await read("ui", "style.css");
  const window_ = await read("ui", "app.js");

  const opens = page.indexOf('<details class="more" id="aboutMore">');
  const shuts = page.indexOf("</details>", opens);
  assert.ok(opens > 0 && shuts > opens, "the About card has no fold");
  for (const id of ["aboutText", "aboutFamily"]) {
    const where = page.indexOf(`id="${id}"`);
    assert.ok(where > opens && where < shuts, `#${id} is long, and belongs inside the fold`);
  }
  // Attribution is not something to put behind a click.
  for (const id of ["aboutTagline", "aboutSite", "aboutContact", "credit", "aboutLicence"]) {
    const where = page.indexOf(`id="${id}"`);
    assert.ok(where > 0 && (where < opens || where > shuts), `#${id} must stay in view, not fold away`);
  }
  assert.ok(page.includes('class="card tight" id="aboutCard"'), "the card that says the least should take the least room");
  for (const selector of [".card.tight {", ".more {", ".more > summary {", ".more[open] > summary::before"]) {
    assert.ok(sheet.includes(selector), `style.css has no rule for ${selector.replace(/[ ,{]+$/, "")}`);
  }

  // The welcome screen used to be handed the whole description, which pushed the button it exists
  // to offer below the fold. It gets a sentence now, and the fold keeps the rest.
  assert.doesNotMatch(window_, /welcomeAbout\.textContent = info\.about/, "the welcome screen is not the place for the whole page");
  assert.match(window_, /welcomeAbout\.textContent = firstSentence\(/, "and it should still say what the program is");
  assert.match(window_, /aboutText\.textContent = rest\.join/, "the fold is where the description goes");
});

// ---- the fence --------------------------------------------------------------------------------
//
// The app may depend on npm, the core may not, and neither may the core reach into the app.
// Breaking any of the three would make the CLI's promise — clone it and run it — false.

test("the app ships no runtime dependencies and pins the ones it builds with", async () => {
  const manifest = JSON.parse(await read("package.json"));
  assert.equal(Object.keys(manifest.dependencies || {}).length, 0);
  const dev = Object.entries(manifest.devDependencies || {});
  assert.ok(dev.length >= 2);
  for (const [name, range] of dev) {
    assert.match(range, /^\d+\.\d+\.\d+$/, `${name} must be pinned exactly, not ${range}`);
  }
});

// Electron supports the newest three stable majors and nothing older, so a pin that falls
// behind that window ships a browser with known, published, unpatched holes in it. The floor is
// checked here rather than trusted to memory: 31 had been out of support for a year and a dozen
// Chromium security releases by the time this test was written.
const ELECTRON_FLOOR = 41;
const BUILDER_FLOOR = 26;

test("the pinned Electron is still a supported major", async () => {
  const manifest = JSON.parse(await read("package.json"));
  const electron = Number(String(manifest.devDependencies?.electron || "").split(".")[0]);
  assert.ok(
    electron >= ELECTRON_FLOOR,
    `electron ${manifest.devDependencies?.electron} is out of support; ${ELECTRON_FLOOR} or newer still receives security fixes`,
  );
  const builder = Number(String(manifest.devDependencies?.["electron-builder"] || "").split(".")[0]);
  assert.ok(
    builder >= BUILDER_FLOOR,
    `electron-builder ${manifest.devDependencies?.["electron-builder"]} predates ${BUILDER_FLOOR}, the line that packages a current Electron`,
  );
});

test("the core package still has no dependencies at all", async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(repo, "cli", "package.json"), "utf8"));
  assert.equal(Object.keys(manifest.dependencies || {}).length, 0);
  assert.equal(Object.keys(manifest.devDependencies || {}).length, 0);
});

test("nothing in the core imports the app", async () => {
  const dir = path.join(repo, "cli", "src");
  const walk = async (at) => {
    const found = [];
    for (const entry of await fs.readdir(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) found.push(...await walk(full));
      else if (entry.name.endsWith(".js")) found.push(full);
    }
    return found;
  };
  for (const file of await walk(dir)) {
    const source = await fs.readFile(file, "utf8");
    assert.doesNotMatch(source, /from\s*"[^"]*\bapp\/(?:src|ui)\//, `${path.basename(file)} reaches into the app`);
  }
});

test("the core is where core.js expects to find it", async () => {
  const dir = coreDir();
  await fs.access(path.join(dir, "index.js"));
  await fs.access(path.join(dir, "repl.js"));
});

test("themeVars turns a terminal palette into custom properties", async () => {
  const theme = await import(pathToFileURL(path.join(coreDir(), "theme.js")).href);
  const made = themeVars(theme.THEMES, "nastik");
  assert.equal(made.name, "nastik");
  assert.equal(made.dark, true);
  for (const key of Object.keys(theme.THEMES.nastik.raw)) {
    assert.match(made.vars[`--${key}`], /^rgb\(\d+ \d+ \d+\)$/, `--${key} should be a colour`);
  }
});

test("themeVars falls back to a theme that exists", async () => {
  const theme = await import(pathToFileURL(path.join(coreDir(), "theme.js")).href);
  const made = themeVars(theme.THEMES, "no-such-theme");
  assert.ok(made.vars["--accent"], "an unknown name must still yield a usable palette");
});

test("every custom property the stylesheet reads is defined somewhere", async () => {
  const theme = await import(pathToFileURL(path.join(coreDir(), "theme.js")).href);
  const sheet = await read("ui", "style.css");
  const defined = new Set([...sheet.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]));
  for (const key of Object.keys(themeVars(theme.THEMES, "nastik").vars)) defined.add(key);
  for (const match of sheet.matchAll(/var\((--[\w-]+)([^)]*)\)/g)) {
    if (match[2].includes(",")) continue; // a fallback is its own definition
    assert.ok(defined.has(match[1]), `${match[1]} is read but never set`);
  }
});

test("markdown renders headings, paragraphs and rules", () => {
  assert.equal(md("## Title\n\nA line."), "<h2>Title</h2><p>A line.</p>");
  assert.equal(md("###### deep"), "<h3>deep</h3>");
  assert.equal(md("---"), "<hr>");
});

test("a newline inside a paragraph is kept as a break", () => {
  assert.equal(md("one\ntwo"), "<p>one<br>two</p>");
});

test("markdown renders emphasis, code spans and strikethrough", () => {
  assert.equal(md("**bold** and *thin* and ~~gone~~ and `code`"),
    "<p><strong>bold</strong> and <em>thin</em> and <del>gone</del> and <code>code</code></p>");
});

test("underscores are left alone, because identifiers use them", () => {
  assert.equal(md("call read_file_now once"), "<p>call read_file_now once</p>");
});

// The renderer never produces HTML from its input, so a tag in the text is text.
test("markup in the text stays text", () => {
  const out = md("look: <script>fetch('http://x')</script> and <b>no</b>");
  assert.ok(out.includes("&lt;script&gt;"), "the tag must be escaped");
  assert.doesNotMatch(out, /<script|<b>/);
});

test("a code span keeps its contents verbatim", () => {
  assert.equal(md("use `a<b> && c` here"), "<p>use <code>a&lt;b&gt; &amp;&amp; c</code> here</p>");
});

test("only http and https become links", () => {
  const good = md("see [the docs](https://nastik.ai/docs) please");
  assert.ok(good.includes('<a href="https://nastik.ai/docs" rel="noreferrer noopener" data-external="1">the docs</a>'));
  const bad = md("see [click](javascript:alert(1)) please");
  assert.doesNotMatch(bad, /<a /);
  assert.ok(bad.includes("click"));
});

test("a bare URL becomes a link the main process will open", () => {
  const out = md("read https://nastik.ai for more");
  assert.ok(out.includes('data-external="1"'));
  assert.ok(out.includes(">https://nastik.ai</a>"));
});

test("lists nest by indent", () => {
  assert.equal(md("- one\n  - inner\n- two"),
    "<ul><li>one<ul><li>inner</li></ul></li><li>two</li></ul>");
  assert.equal(md("1. first\n2. second"), "<ol><li>first</li><li>second</li></ol>");
});

test("a table becomes a table", () => {
  const out = md("| a | b |\n| --- | --- |\n| 1 | 2 |");
  assert.equal(out, "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>");
});

test("a blockquote is markdown of its own", () => {
  assert.equal(md("> **careful**\n> now"), "<blockquote><p><strong>careful</strong><br>now</p></blockquote>");
});

test("rendering twice replaces, never appends", () => {
  const into = box();
  renderMarkdown("first", into);
  renderMarkdown("second", into);
  assert.equal(html(into), "<div><p>second</p></div>");
});

test("a fenced block carries its language and is coloured", () => {
  const out = md("```js\nconst x = 1; // note\n```");
  assert.ok(out.startsWith('<pre><code class="lang-js" data-lang="js">'), out.slice(0, 60));
  assert.ok(out.includes('<span class="k">const</span>'), "keywords are marked");
  assert.ok(out.includes('<span class="n">1</span>'), "numbers are marked");
  assert.ok(out.includes('<span class="c">// note</span>'), "comments are marked");
});

test("a language name that is not a word is dropped rather than trusted", () => {
  const out = md('```js" onload="x\ncode\n```');
  assert.doesNotMatch(out, /onload/);
});

test("an unclosed fence still renders", () => {
  assert.equal(md("```\nleft open"), "<pre><code>left open</code></pre>");
});

test("hash is a comment where it is one and not where it is not", () => {
  const shell = html(highlight("echo hi # say hi", "bash"));
  assert.ok(shell.includes('<span class="c"># say hi</span>'));
  const css = html(highlight("a { color: #fff; }", "css"));
  assert.doesNotMatch(css, /class="c"/);
});

test("an unterminated quote stops at the end of its line", () => {
  const out = html(highlight("say 'oops\nnext = 2", "js"));
  assert.ok(out.includes(`<span class="s">'oops</span>`));
  assert.ok(out.includes('<span class="n">2</span>'), "the next line is still scanned");
});

test("renderInline appends into whatever it is given", () => {
  const into = document.createElement("p");
  renderInline("plain **strong**", into);
  assert.equal(html(into), "<p>plain <strong>strong</strong></p>");
});

// The README is a set of promises about this folder, and the two that rot fastest are the file
// tour and the numbers. A README that describes a file which was renamed is worse than none.
test("the README describes files that are really here", async () => {
  const text = await read("README.md");
  const named = [...text.matchAll(/\b((?:src|ui|scripts)\/[\w.-]+\.(?:js|cjs|css|html))\b/g)].map((match) => match[1]);
  assert.ok(named.length >= 8, "the README should still be giving the reader a tour");
  for (const file of new Set(named)) await fs.access(path.join(root, file));
});

test("the README quotes the counts the two runners actually report", async () => {
  const text = await read("README.md");
  const live = await read("scripts", "live.js");
  const steps = (live.match(/^step\(/gm) || []).length;
  assert.match(text, new RegExp(`app: ${results.length}/${results.length}\\b`), `the README should say app: ${results.length}/${results.length}`);
  assert.match(text, new RegExp(`live: ${steps}/${steps}\\b`), `the README should say live: ${steps}/${steps}`);
});

test("every command the README tells the reader to run exists", async () => {
  const text = await read("README.md");
  const manifest = JSON.parse(await read("package.json"));
  const asked = [...text.matchAll(/npm run ([a-z:]+)/g)].map((match) => match[1]);
  assert.ok(asked.length >= 3, "the README should tell the reader how to run this");
  for (const name of new Set(asked)) {
    assert.ok(manifest.scripts[name], `the README offers npm run ${name}, which package.json does not have`);
  }
});

test("the app attributes itself, in the window and in the README", async () => {
  const text = await read("README.md");
  assert.match(text, /Nastik AI/);
  const page = await read("ui", "index.html");
  assert.match(page, /About/, "the window needs an About section of its own");
  const source = await read("ui", "app.js");
  assert.match(source, /Built by Nastik AI/, "the window has to say who built it");
});

export async function runChecks() {
  let passed = 0;
  const failures = [];
  for (const item of results) {
    try {
      await item.fn();
      passed += 1;
      process.stdout.write(".");
    } catch (error) {
      failures.push({ name: item.name, error });
      process.stdout.write("x");
    }
  }
  process.stdout.write("\n");
  for (const failure of failures) {
    console.error(`\nFAILED  ${failure.name}\n        ${failure.error.message}`);
  }
  console.log(`\napp: ${passed}/${results.length} passed`);
  return failures.length === 0;
}

if (process.argv[1]?.endsWith("check.js")) {
  runChecks().then((ok) => process.exit(ok ? 0 : 1));
}
