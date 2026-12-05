// The window.
//
// This file may not touch the file system, spawn anything or reach the network: the only door
// out is `window.nastik`, the small set of named actions the preload bridge exposes. Everything
// here is presentation — the agent, the approvals and the folder containment all live in the
// main process, and a bug in this file cannot widen any of them.
import { renderMarkdown, highlight } from "./markdown.js";

const bridge = window.nastik;
const at = (id) => document.getElementById(id);

const dom = {
  shell: at("shell"),
  product: at("product"),
  folder: at("folder"),
  folderName: at("folderName"),
  chips: at("chips"),
  panelToggle: at("panelToggle"),
  body: document.querySelector(".body"),
  stream: at("stream"),
  welcome: at("welcome"),
  welcomeAbout: at("welcomeAbout"),
  welcomeChoose: at("welcomeChoose"),
  brandLogo: at("brandLogo"),
  welcomeLogo: at("welcomeLogo"),
  recent: at("recent"),
  blocks: at("blocks"),
  phase: at("phase"),
  phaseText: at("phaseText"),
  panel: at("panel"),
  dials: at("dials"),
  held: at("held"),
  filesCard: at("filesCard"),
  fileRail: at("fileRail"),
  railNote: at("railNote"),
  quick: at("quick"),
  features: at("features"),
  securityCard: at("securityCard"),
  hackToggle: at("hackToggle"),
  hackState: at("hackState"),
  auditTarget: at("auditTarget"),
  auditSeverity: at("auditSeverity"),
  auditDeep: at("auditDeep"),
  auditProfile: at("auditProfile"),
  auditBaseline: at("auditBaseline"),
  auditRun: at("auditRun"),
  rangeRun: at("rangeRun"),
  threatRun: at("threatRun"),
  depsRun: at("depsRun"),
  complianceRun: at("complianceRun"),
  securityNote: at("securityNote"),
  liveStatus: at("liveStatus"),
  securitySummary: at("securitySummary"),
  aboutText: at("aboutText"),
  credit: at("credit"),
  suggest: at("suggest"),
  input: at("input"),
  go: at("go"),
  halt: at("halt"),
  hint: at("hint"),
  scrim: at("scrim"),
  askRisk: at("askRisk"),
  askTitle: at("askTitle"),
  askDiff: at("askDiff"),
  askDetail: at("askDetail"),
  askOnce: at("askOnce"),
  askAlways: at("askAlways"),
  askDeny: at("askDeny"),
  hostScrim: at("hostScrim"),
  hostTarget: at("hostTarget"),
  hostTyped: at("hostTyped"),
  hostAllow: at("hostAllow"),
  hostSkip: at("hostSkip"),
  // The session rail on the left: what is attached, what was attached before, and who made this.
  rail: at("rail"),
  railToggle: at("railToggle"),
  railNew: at("railNew"),
  railFolder: at("railFolder"),
  folderList: at("folderList"),
  railFolderNote: at("railFolderNote"),
  recentCard: at("recentCard"),
  railRecent: at("railRecent"),
  productBy: at("productBy"),
  aboutTagline: at("aboutTagline"),
  aboutFamily: at("aboutFamily"),
  aboutSite: at("aboutSite"),
  aboutContact: at("aboutContact"),
  aboutLicence: at("aboutLicence"),
  welcomeTagline: at("welcomeTagline"),
  welcomePrivacy: at("welcomePrivacy"),
  // The composer bar: the three pickers and the thinking switch.
  bar: at("bar"),
  modelMenu: at("modelMenu"),
  modelBtn: at("modelBtn"),
  modelName: at("modelName"),
  modelSheet: at("modelSheet"),
  modelList: at("modelList"),
  modelNote: at("modelNote"),
  modeMenu: at("modeMenu"),
  modeBtn: at("modeBtn"),
  modeName: at("modeName"),
  modeSheet: at("modeSheet"),
  modeList: at("modeList"),
  themeMenu: at("themeMenu"),
  themeBtn: at("themeBtn"),
  themeName: at("themeName"),
  themeSheet: at("themeSheet"),
  themeList: at("themeList"),
  thinkToggle: at("thinkToggle"),
  thinkState: at("thinkState"),
  auditReview: at("auditReview"),
};

const state = {
  info: null,
  busy: false,
  ready: false,
  pinned: true,
  lastTool: "",
  history: [],
  historyAt: -1,
  draft: "",
  hits: [],
  pick: 0,
  asks: [],
  host: null,
  // Tool calls in flight, by the id the core stamps on them, so output and the result find the
  // card they belong to even when a parallel batch has three of them open at once.
  calls: new Map(),
  // Every file this session has read or written, in the order it was first touched.
  files: new Map(),
  // Folders the app has opened before, kept so the rail can offer them after the welcome panel
  // has been dismissed.
  recent: [],
  // The provider's model list, fetched once when the picker is first opened and again whenever
  // the provider changes. Null means "never asked".
  models: null,
  // Which picker is open, by the id of its menu, so opening one closes the others.
  openMenu: "",
};

const make = (name, cls) => {
  const node = document.createElement(name);
  if (cls) node.className = cls;
  return node;
};

const count = (value) => Number(value || 0).toLocaleString("en-US");

const money = (usd) => {
  if (usd === null || usd === undefined) return "not priced";
  const value = Number(usd);
  if (!Number.isFinite(value)) return "not priced";
  return value >= 1 ? `$${value.toFixed(2)}` : `$${value.toFixed(4)}`;
};

const tail = (folder) => String(folder || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || folder;

// The prompt grows with what is typed, up to the height CSS allows, and shrinks back down when
// the text is cleared. Reading `scrollHeight` needs the box reset first or it only ever grows.
function fit() {
  dom.input.style.height = "auto";
  dom.input.style.height = `${Math.min(dom.input.scrollHeight + 2, Math.round(window.innerHeight * 0.4))}px`;
}

// Autoscroll, but only while the user is actually at the bottom. Dragging up to read something
// during a long turn should not be undone by the next line of output.
function toBottom(force) {
  if (!force && !state.pinned) return;
  dom.stream.scrollTop = dom.stream.scrollHeight;
}

// ---- the transcript ----------------------------------------------------------------------
//
// Output arrives a line at a time, so consecutive lines of the same kind are gathered into one
// block and that block is repainted on the next frame. Prose goes through the markdown renderer;
// tool output and command output are shown exactly as written.

let open = null;
let queued = 0;

function startBlock(kind) {
  while (dom.blocks.childElementCount > 400) dom.blocks.firstElementChild.remove();
  if (kind === "tool") {
    const box = make("details", "block tool");
    const summary = box.appendChild(make("summary"));
    summary.appendChild(make("span", "what")).textContent = state.lastTool || "tool output";
    const lines = summary.appendChild(make("span", "lines"));
    const body = box.appendChild(make("pre"));
    dom.blocks.appendChild(box);
    return { kind, text: "", box, body, lines };
  }
  const box = make("div", `block ${kind}`);
  if (kind === "prose" || kind === "plain") {
    box.appendChild(make("span", "who")).textContent = state.info?.product || "Super Nastik";
  }
  const body = box.appendChild(make("div", "said"));
  dom.blocks.appendChild(box);
  return { kind, text: "", box, body, lines: null };
}

function paintNow() {
  queued = 0;
  if (!open) return;
  const text = open.text.replace(/^\n+/, "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "");
  if (open.kind === "prose") renderMarkdown(text, open.body);
  else open.body.textContent = text;
  if (open.lines) {
    const rows = text ? text.split("\n").length : 0;
    open.lines.textContent = rows === 1 ? "1 line" : `${rows} lines`;
  }
  toBottom();
}

// Output that is already laid out in columns — a slash command, an audit trace — arrives tagged
// `plain` by the core itself, so the window no longer has to guess from what it last sent.
function push(kind, text) {
  if (!open || open.kind !== kind) {
    paintNow();
    open = startBlock(kind);
  }
  open.text += text;
  if (!queued) queued = requestAnimationFrame(paintNow);
}

function seal() {
  paintNow();
  open = null;
}

function said(text) {
  seal();
  const box = make("div", "block you");
  box.appendChild(make("span", "who")).textContent = "You";
  box.appendChild(make("div", "said")).textContent = String(text);
  dom.blocks.appendChild(box);
  toBottom(true);
}

function note(kind, text) {
  seal();
  const box = make("div", `block ${kind}`);
  box.appendChild(make("div", "said")).textContent = String(text);
  dom.blocks.appendChild(box);
  toBottom();
}

// What the moving line at the foot of the transcript says. The phases come from the agent's own
// status callback, so this is a translation rather than a guess.
const WORDING = {
  think: "thinking it through",
  tool: "working",
  answer: "writing the answer",
  compact: "making room in the context window",
  verify: "checking its work",
  repair: "fixing what it just broke",
};

function showPhase(payload) {
  const phase = payload?.phase || "";
  if (!phase) {
    dom.phase.hidden = true;
    return;
  }
  const tool = payload.tool ? ` — ${payload.tool}` : "";
  const round = payload.round ? ` (round ${payload.round})` : "";
  dom.phaseText.textContent = `${WORDING[phase] || phase}${tool}${round}`;
  dom.phase.hidden = false;
  toBottom();
}

// ---- a tool call, drawn live ------------------------------------------------------------------
//
// The terminal prints a tool call in three parts and scrolls them away. Here it is one card: it
// appears the moment the call starts, sits in a running state while the tool works, and resolves
// in place — the same element, not a second one below it — when the result arrives. The core
// sends the call as structure and absorbs the text of it, so there is one card per call and never
// a card beside a transcript of itself.
//
// Output arrives after the result, which is the order the core sees it in, so a card is built,
// resolved, and only then filled. Keeping the element in `state.calls` under the id the core
// stamped on it is what makes that work while a parallel batch has three calls open at once.

const RISK_WORD = { safe: "read", write: "write", exec: "run" };

const took = (ms) => {
  const value = Number(ms) || 0;
  if (value < 1000) return `${value}ms`;
  if (value < 60_000) return `${Math.round(value / 100) / 10}s`;
  return `${Math.floor(value / 60_000)}m ${Math.round((value % 60_000) / 1000)}s`;
};

// A tool's one-line summary of its arguments is the file path for a file tool and the command
// line for a shell tool. A path is the part worth collecting; a command line is not, and the
// whitespace in it is what tells them apart.
const looksLikePath = (detail) => {
  const text = String(detail || "").trim();
  return Boolean(text) && !/\s/.test(text) && !text.startsWith("-") && /[./\\]/.test(text);
};

function callCard(payload) {
  seal();
  while (state.calls.size > 200) state.calls.delete(state.calls.keys().next().value);
  const risk = String(payload.risk || "safe");
  const box = make("details", `call running risk-${risk.replace(/[^a-z]/gi, "") || "safe"}`);
  box.setAttribute("aria-busy", "true");
  const head = box.appendChild(make("summary"));
  head.appendChild(make("span", "tick")).setAttribute("aria-hidden", "true");
  head.appendChild(make("span", `risk ${risk}`)).textContent = RISK_WORD[risk] || risk;
  head.appendChild(make("span", "what")).textContent = String(payload.title || "tool");
  const detail = head.appendChild(make("span", "target"));
  detail.textContent = String(payload.detail || "");
  detail.title = String(payload.detail || "");
  // Where the call sits in a parallel batch, and only when there is a batch to sit in.
  if (Number(payload.of) > 1) {
    head.appendChild(make("span", "step")).textContent = `${payload.step}/${payload.of}`;
  }
  head.appendChild(make("span", "took")).textContent = "running";
  const out = box.appendChild(make("div", "out"));
  dom.blocks.appendChild(box);
  state.calls.set(payload.id, { box, head, out, risk, detail: String(payload.detail || "") });
  toBottom();
  return box;
}

function finishCall(payload) {
  const call = state.calls.get(payload.id);
  if (!call) return;
  const ok = payload.ok !== false;
  call.box.classList.remove("running");
  call.box.classList.add(ok ? "went" : "broke");
  call.box.removeAttribute("aria-busy");
  const summary = ok ? String(payload.detail || "done") : String(payload.error || "failed");
  const label = call.head.querySelector(".took");
  // Timing joins the summary only when it is long enough to be worth reading. Four milliseconds
  // on every file read is decoration; two seconds on a build is the thing you wanted to know.
  label.textContent = Number(payload.ms) >= 1000 ? `${summary} · ${took(payload.ms)}` : summary;
  label.classList.toggle("bad", !ok);
  // A failure is opened for the reader, because the reason is the point of the card. A success is
  // left folded: the transcript stays a conversation rather than a wall of file contents.
  if (!ok) call.box.open = true;
  noteFile(call, payload);
  toBottom();
}

function callOutput(payload) {
  const call = state.calls.get(payload.id);
  if (!call) return;
  const body = make("pre");
  const text = String(payload.text ?? "");
  // Coloured when the core said what language it is, plain when it did not: a build log painted
  // as if it were source reads worse than one left alone.
  if (payload.lang) body.appendChild(highlight(text, payload.lang));
  else body.textContent = text;
  call.out.appendChild(body);
  const rows = text ? text.split("\n").length : 0;
  const shown = call.out.appendChild(make("p", "fine"));
  shown.textContent = payload.truncated
    ? `${count(rows)} lines shown, ${count(payload.dropped)} more not sent to the window`
    : `${count(rows)} ${rows === 1 ? "line" : "lines"}`;
  // Folded past the height the terminal would have printed, so a call read here and a call read
  // there look like the same call, and a small result needs no click at all.
  const brief = Number(payload.maxLines) || 8;
  if (rows <= brief && !payload.truncated) call.box.open = true;
  toBottom();
}

// ---- the files this session touched ------------------------------------------------------------
//
// A rail of every file read and written, in the order they were first touched, so the answer to
// "what did it just change?" is on screen rather than somewhere up the transcript. Read from the
// tool calls themselves, which means it cannot claim a change that no tool made.

function noteFile(call, payload) {
  if (!looksLikePath(call.detail)) return;
  const wrote = call.risk === "write" && payload.ok !== false;
  const entry = state.files.get(call.detail) || { reads: 0, writes: 0, added: 0, removed: 0 };
  if (wrote) {
    entry.writes += 1;
    const stats = /\+(\d+)\s*-(\d+)/.exec(String(payload.detail || ""));
    if (stats) {
      entry.added += Number(stats[1]);
      entry.removed += Number(stats[2]);
    }
  } else if (call.risk === "safe") {
    entry.reads += 1;
  } else {
    return;
  }
  state.files.set(call.detail, entry);
  drawRail();
}

function drawRail() {
  const entries = [...state.files.entries()];
  if (!entries.length) {
    dom.filesCard.hidden = true;
    return;
  }
  dom.filesCard.hidden = false;
  dom.fileRail.replaceChildren();
  // The newest first: during a long turn the file being worked on now is the one being looked for.
  for (const [file, entry] of entries.slice(-40).reverse()) {
    const row = dom.fileRail.appendChild(make("li", entry.writes ? "row wrote" : "row read"));
    const name = row.appendChild(make("span", "name"));
    name.textContent = tail(file);
    name.title = file;
    const edits = row.appendChild(make("span", "edits"));
    if (entry.writes && (entry.added || entry.removed)) edits.textContent = `+${entry.added} -${entry.removed}`;
    else if (entry.writes) edits.textContent = entry.writes === 1 ? "written" : `written ${entry.writes}x`;
    else edits.textContent = entry.reads === 1 ? "read" : `read ${entry.reads}x`;
  }
  const wrote = entries.filter(([, entry]) => entry.writes).length;
  const hidden = Math.max(0, entries.length - 40);
  dom.railNote.textContent = [
    wrote ? `${count(wrote)} ${wrote === 1 ? "file" : "files"} changed` : "nothing changed yet",
    `${count(entries.length)} touched`,
    hidden ? `${count(hidden)} older not listed` : "",
  ].filter(Boolean).join(" · ");
}

// ---- the status strip --------------------------------------------------------------------
//
// Every number here is read from the same places `/status`, `/cost` and `/soma` read, so the
// strip cannot disagree with the commands.

let chipset = null;

function chip(cls, label, value) {
  const node = make("span", `chip ${cls}`);
  node.appendChild(make("span")).textContent = label;
  node.appendChild(make("b")).textContent = value;
  return node;
}

const chipValue = (node, value) => { node.lastElementChild.textContent = value; };

function buildChips() {
  chipset = {
    model: chip("model", "model", "—"),
    mode: chip("mode", "mode", "—"),
    room: chip("window", "context", "0%"),
    turns: chip("messages", "turns", "0"),
    spend: chip("spend", "spent", "—"),
  };
  dom.chips.replaceChildren(chipset.model, chipset.mode, chipset.room, chipset.turns, chipset.spend);
}

function setChips(vitals) {
  if (!chipset || !vitals) return;
  chipValue(chipset.model, vitals.model || "no model");
  chipset.model.firstElementChild.textContent = vitals.provider || "model";
  chipset.mode.className = `chip mode mode-${String(vitals.mode || "").replace(/[^a-z]/gi, "")}`;
  chipValue(chipset.mode, vitals.mode || "—");
  // A percentage of an unlimited window would be an invented number, so the chip shows
  // the tokens in use and fills the gauge to nothing rather than dividing by no size.
  if (vitals.unlimited) {
    chipset.room.className = "chip window";
    chipset.room.style.setProperty("--fill", "0%");
    chipValue(chipset.room, `${count(vitals.used)} · unlimited`);
  } else {
    const percent = Math.max(0, Math.min(100, Math.round(vitals.percent || 0)));
    chipset.room.className = `chip window${percent >= 80 ? " hot" : ""}`;
    chipset.room.style.setProperty("--fill", `${percent}%`);
    chipValue(chipset.room, `${percent}%`);
  }
  chipValue(chipset.turns, count(vitals.turns));
  chipset.spend.hidden = vitals.usd === null || vitals.usd === undefined;
  chipValue(chipset.spend, money(vitals.usd));
}

function setDials(vitals) {
  if (!vitals) return;
  const rows = [
    ["provider", vitals.provider],
    ["model", vitals.model],
    ["mode", vitals.mode],
    ["context", vitals.unlimited ? `${count(vitals.used)} used, unlimited window` : `${count(vitals.used)} / ${count(vitals.window)}`],
    ["messages", count(vitals.messages)],
    ["turns", count(vitals.turns)],
    ["tool calls", count(vitals.toolCalls)],
    ["spend", money(vitals.usd)],
  ];
  if (vitals.mood) rows.push(["mood", vitals.mood]);
  dom.dials.replaceChildren();
  for (const [key, value] of rows) {
    dom.dials.appendChild(make("dt")).textContent = key;
    dom.dials.appendChild(make("dd")).textContent = value === undefined || value === null || value === "" ? "—" : String(value);
  }
  dom.held.hidden = !vitals.held;
  dom.held.textContent = vitals.held || "";
}

// The five stores that outlive a turn. Shown whether or not they are on, because "off" is a
// setting the user chose and a blank panel would look like a missing feature.
const CARRIED = [
  ["learn", "Learning loop", "/learn"],
  ["soul", "Standing instructions", "/soul"],
  ["recall", "Recall across sessions", "/recall"],
  ["soma", "Body and reflexes", "/soma"],
  ["jobs", "Background work", "/jobs"],
];

function setFeatures(features) {
  dom.features.replaceChildren();
  for (const [key, label, command] of CARRIED) {
    const row = make("li", features?.[key] ? "on" : "");
    row.appendChild(make("span")).textContent = label;
    row.appendChild(make("small")).textContent = command;
    row.title = features?.[key] ? `On. Run ${command} for detail.` : `Off. Turn it on with /set ${key} true`;
    dom.features.appendChild(row);
  }
}

// A short list of the commands worth one click. They are filtered against what the core
// actually registered, so a command that is compiled out cannot leave a dead button behind.
const HANDY = ["/status", "/cost", "/model", "/mode", "/memory", "/skills", "/checkpoints", "/tune", "/help"];

function setQuick(commands) {
  const known = new Set((commands || []).map((entry) => entry.name));
  dom.quick.replaceChildren();
  for (const name of HANDY) {
    if (!known.has(name)) continue;
    const button = make("button");
    button.type = "button";
    button.textContent = name;
    button.addEventListener("click", () => runLine(name));
    dom.quick.appendChild(button);
  }
}

// The palette arrives as `--bg`, `--accent` and the rest, generated from the same THEMES table
// the terminal colours itself with, so /theme repaints the window as well.
function applyTheme(theme) {
  if (!theme?.vars) return;
  for (const [key, value] of Object.entries(theme.vars)) {
    document.documentElement.style.setProperty(key, value);
  }
  document.documentElement.style.setProperty("color-scheme", theme.dark === false ? "light" : "dark");
}

function setFolder(folders) {
  const list = folders || [];
  const first = list[0] || "";
  const extra = list.length > 1 ? ` +${list.length - 1}` : "";
  dom.folderName.textContent = first ? `${tail(first)}${extra}` : "no folder";
  dom.folder.title = list.length ? list.join("\n") : "Choose a folder for Super Nastik to work in";
  dom.folder.classList.toggle("live", Boolean(first));
  // The rail names every attached folder in full. The chrome button has room for one leaf and a
  // count, which is fine for glancing at and useless for telling two folders called `src` apart.
  dom.folderList.replaceChildren();
  for (const folder of list) {
    const row = make("li", "row");
    row.appendChild(make("span", "leaf")).textContent = tail(folder);
    row.appendChild(make("span", "path")).textContent = folder;
    row.title = folder;
    dom.folderList.appendChild(row);
  }
  dom.railFolderNote.hidden = list.length > 0;
}

// Folders opened before this one. Offered in the rail as well as on the welcome panel, because
// the welcome panel is gone the moment a folder opens and switching project is a normal thing
// to want afterwards.
function setRecent(recent) {
  const list = (recent || []).filter(Boolean);
  state.recent = list;
  const open = new Set(state.info?.folders || []);
  const others = list.filter((folder) => !open.has(folder));
  dom.railRecent.replaceChildren();
  for (const folder of others) {
    const row = make("li");
    const button = make("button", "lane");
    button.type = "button";
    button.title = folder;
    button.appendChild(make("span", "leaf")).textContent = tail(folder);
    button.appendChild(make("span", "path")).textContent = folder;
    button.addEventListener("click", () => openIn([folder]));
    row.appendChild(button);
    dom.railRecent.appendChild(row);
  }
  dom.recentCard.hidden = others.length === 0;
}

// ---- who made this ------------------------------------------------------------------------
//
// Every string in the About card comes from `PRODUCT` in the core, through `info.company`.
// None of it is written twice: the version in the credit line, the site, the address and the
// licence are the same values the terminal's own /about prints.
// What the credit line says before the core has answered, and what it falls back to if the
// product record is ever handed over empty. Attribution is not something to leave blank.
const CREDIT = "Built by Nastik AI";

function setCompany(company, product, version) {
  if (!company) {
    dom.credit.textContent = CREDIT;
    return;
  }
  const name = company.name || "Nastik AI";
  dom.productBy.textContent = `by ${name}`;
  dom.aboutTagline.textContent = company.tagline || "";
  dom.welcomeTagline.textContent = company.tagline || "";
  if (company.privacy) dom.welcomePrivacy.textContent = company.privacy;

  dom.aboutFamily.replaceChildren();
  for (const entry of company.family || []) {
    const row = make("li");
    row.appendChild(make("b")).textContent = entry.name || "";
    row.appendChild(make("span")).textContent = entry.what || "";
    dom.aboutFamily.appendChild(row);
  }

  // A link is a button, not an anchor: the page has no `connect-src` and no navigation, so the
  // main process opens the address in the user's own browser or mail client instead.
  link(dom.aboutSite, company.site, company.site ? `https://${String(company.site).replace(/^https?:\/\//, "")}` : "");
  link(dom.aboutContact, company.contact, company.contact ? `mailto:${company.contact}` : "");

  dom.credit.textContent = `${product || "Super Nastik"} ${version || ""} · Built by ${name}`.replace(/ +/g, " ");
  dom.aboutLicence.textContent = company.licence || "";
}

function link(button, label, url) {
  button.hidden = !label || !url;
  if (button.hidden) return;
  button.textContent = label;
  button.title = url;
  button.dataset.url = url;
}

// The About text is written for a terminal, so it arrives hard-wrapped at about eighty columns.
// A rail two hundred pixels wide would keep every one of those breaks and read as a ragged
// column, so each paragraph is joined back into a single line and only the blank lines between
// paragraphs survive. The text itself is never edited here — only re-wrapped.
function reflow(text) {
  return String(text || "")
    .split(/\n\s*\n/)
    .map((para) => para.trim().replace(/\s*\n\s*/g, " "))
    .filter(Boolean);
}

// Enough of a paragraph to say what the program is, for the one place that has room for a line
// and not for the page.
function firstSentence(text) {
  const found = /^(.+?\.)(\s|$)/.exec(String(text || ""));
  return found ? found[1] : String(text || "");
}

// ---- opening a folder ---------------------------------------------------------------------

function applyInfo(info, announce) {
  if (!info) return;
  const moved = state.info && info.folders?.[0] !== state.info.folders?.[0];
  state.info = info;
  state.ready = true;
  // A new folder is a new set of files, and carrying the old rail over would credit this session
  // with changes to a project it is no longer looking at.
  if (moved) {
    state.files.clear();
    state.calls.clear();
    drawRail();
  }
  applyTheme(info.theme);
  dom.product.textContent = info.product || "Super Nastik";
  document.title = info.folders?.length ? `${info.product} — ${tail(info.folders[0])}` : info.product || "Super Nastik";
  setFolder(info.folders);
  // A folder that is open now is a folder worth offering later: keeping it in the list means
  // switching away and back does not need the file picker a second time.
  state.recent = [...new Set([...(info.folders || []), ...state.recent])].filter(Boolean);
  setRecent(state.recent);
  if (!chipset) buildChips();
  setChips(info.vitals);
  setDials(info.vitals);
  setFeatures(info.features);
  setQuick(info.commands);
  setSecurity(info.security);
  setControls(info.controls);
  setCompany(info.company, info.product, info.version);
  if (info.about) {
    // The card prints the tagline directly above this fold, and the first line of the About text
    // is that same tagline, so the fold starts at the paragraph after it. Nothing else is
    // dropped: the whole description, the attribution and the licence are all still in there.
    const body = reflow(info.about);
    const rest = body.length > 1 ? body.slice(1) : body;
    dom.aboutText.textContent = rest.join("\n\n");
    // The welcome screen gets one sentence. It used to be handed the entire fourteen hundred
    // characters, which pushed the button the screen exists to offer below the fold.
    if (rest[0]) dom.welcomeAbout.textContent = firstSentence(rest[0]);
  }
  dom.welcome.hidden = true;
  dom.input.disabled = false;
  dom.hint.textContent = "Enter sends. Shift+Enter makes a new line. Type / for a command.";
  setBusy(Boolean(info.vitals?.busy));
  if (announce) {
    const where = tail(info.folders?.[0] || "") || "a folder";
    const who = [info.vitals?.provider, info.vitals?.model].filter(Boolean).join(" ");
    note("notice", `${where} is open${who ? `, on ${who}` : ""}${info.vitals?.mode ? ` in ${info.vitals.mode} mode` : ""}.`);
  }
  dom.input.focus();
}

function showWelcome(recent) {
  state.ready = false;
  state.recent = [...new Set([...(recent || []), ...state.recent])].filter(Boolean);
  dom.welcome.hidden = false;
  dom.recent.replaceChildren();
  for (const folder of recent || []) {
    const item = make("li");
    const button = make("button");
    button.type = "button";
    button.textContent = folder;
    button.title = folder;
    button.addEventListener("click", () => openIn([folder]));
    item.appendChild(button);
    dom.recent.appendChild(item);
  }
  dom.input.disabled = true;
  setBusy(false);
  dom.go.disabled = true;
  setRecent(state.recent);
}

async function openIn(folders) {
  const done = await bridge.openFolders(folders);
  if (!done?.ok && done?.error && done.error !== "cancelled") note("error", done.error);
}

async function choose() {
  const done = await bridge.chooseFolder();
  if (!done?.ok && done?.error && done.error !== "cancelled") note("error", done.error);
}

// After a command the palette, the model, the mode and the folder list can all have changed —
// /theme, /model, /mode and /set are ordinary commands — so the window re-reads its own facts
// rather than drifting away from the config it is describing.
async function refreshInfo() {
  const hello = await bridge.hello();
  if (hello?.info) applyInfo(hello.info, false);
}

function setBusy(busy) {
  state.busy = Boolean(busy);
  dom.go.hidden = state.busy;
  dom.halt.hidden = !state.busy;
  dom.go.disabled = state.busy || !state.ready;
  // An audit and a turn share one core, and the core refuses the second of them. Greying the
  // buttons out says so before the click rather than after it. The pickers go with them: every
  // one of them runs a command, and a command mid-turn is the same refusal.
  for (const button of [dom.auditRun, dom.rangeRun, dom.hackToggle, dom.modelBtn, dom.modeBtn, dom.themeBtn, dom.thinkToggle, dom.auditTarget, dom.auditSeverity, dom.auditDeep, dom.auditReview, dom.auditProfile, dom.auditBaseline]) {
    button.disabled = state.busy || !state.ready;
  }
  // The mark turns faster while a turn is running. It is the only decoration in the window that
  // carries information, and it says the same thing as the phase dot for anyone whose eye is on
  // the header rather than the transcript.
  for (const mark of [dom.brandLogo, dom.welcomeLogo]) mark.classList.toggle("busy", state.busy);
  if (state.busy) closeMenus();
}

// ---- sending -------------------------------------------------------------------------------

async function submit() {
  const text = dom.input.value.trim();
  if (!text || !state.ready || state.busy) return;
  hideHits();
  dom.input.value = "";
  state.historyAt = -1;
  state.draft = "";
  fit();
  remember(text);
  if (text.startsWith("/")) {
    await runLine(text);
    return;
  }
  // The "you" block is drawn by the turn/start event, so a message sent from anywhere shows up
  // the same way and in the same order as the reply to it.
  setBusy(true);
  const done = await bridge.send(text);
  if (!done?.ok && done?.error) note("error", done.error);
}

function remember(text) {
  if (state.history[state.history.length - 1] !== text) state.history.push(text);
  while (state.history.length > 200) state.history.shift();
}

// A slash command goes to the same `handleCommand` the terminal calls. Its output is already
// laid out in columns, so the core tags it `plain` and it is shown as written.
async function runLine(line) {
  if (!state.ready || state.busy) return;
  said(line);
  setBusy(true);
  try {
    const done = await bridge.run(line);
    if (!done?.ok && done?.error) note("error", done.error);
  } finally {
    seal();
    setBusy(false);
    await refreshInfo();
  }
}

// ---- the command list ----------------------------------------------------------------------

function hideHits() {
  dom.suggest.hidden = true;
  state.hits = [];
  state.pick = 0;
}

function drawHits() {
  dom.suggest.replaceChildren();
  state.hits.forEach((entry, index) => {
    const button = make("button", index === state.pick ? "pick" : "");
    button.type = "button";
    button.appendChild(make("span", "cmd")).textContent = entry.name;
    button.appendChild(make("span", "why")).textContent = entry.hint || "";
    // mousedown, not click: the prompt must not lose focus before the value is replaced.
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      state.pick = index;
      takeHit();
    });
    dom.suggest.appendChild(button);
  });
  dom.suggest.hidden = false;
  dom.suggest.children[state.pick]?.scrollIntoView({ block: "nearest" });
}

function offerHits() {
  const value = dom.input.value;
  if (!state.ready || !value.startsWith("/") || value.includes(" ") || value.includes("\n")) {
    hideHits();
    return;
  }
  const word = value.slice(1).toLowerCase();
  const hits = (state.info?.commands || []).filter((entry) => entry.name.slice(1).toLowerCase().startsWith(word));
  if (!hits.length) {
    hideHits();
    return;
  }
  state.hits = hits;
  state.pick = 0;
  drawHits();
}

function takeHit() {
  const entry = state.hits[state.pick];
  if (!entry) return;
  dom.input.value = `${entry.name} `;
  hideHits();
  dom.input.focus();
  fit();
}

function movePick(step) {
  if (!state.hits.length) return;
  state.pick = (state.pick + step + state.hits.length) % state.hits.length;
  drawHits();
}

// ---- history --------------------------------------------------------------------------------

function recallLine(step) {
  if (!state.history.length) return false;
  if (state.historyAt === -1) {
    state.draft = dom.input.value;
    state.historyAt = state.history.length;
  }
  state.historyAt = Math.min(state.history.length, Math.max(0, state.historyAt + step));
  dom.input.value = state.historyAt >= state.history.length ? state.draft : state.history[state.historyAt];
  fit();
  dom.input.setSelectionRange(dom.input.value.length, dom.input.value.length);
  return true;
}

// ---- approvals ------------------------------------------------------------------------------
//
// The model is parked on a promise in the main process until one of these three buttons is
// pressed. Refusing is an answer, not a cancellation: the turn carries on and the model is told
// it was refused. A write now shows its real diff rather than a rendering of one, but the answer
// is still all or nothing — accepting hunk by hunk, which the terminal offers, is not here yet.

// A write asks to be judged on its diff. The core hands over the change itself, grouped into
// hunks, so this draws coloured rows with line numbers rather than reprinting the columns of text
// the terminal lays out. When there is no diff — a command, a fetch — the text version is shown
// instead, which is why exactly one of the two is ever visible.

const SIGN = { add: "+", del: "-", equal: " " };
const SIGN_CLASS = { add: "in", del: "out", equal: "same" };

function drawDiff(hunks) {
  dom.askDiff.replaceChildren();
  const groups = Array.isArray(hunks) ? hunks : [];
  if (!groups.length) {
    dom.askDiff.hidden = true;
    return false;
  }
  for (const group of groups) {
    const head = dom.askDiff.appendChild(make("div", "hunk"));
    head.textContent = `lines ${group.oldStart} to ${group.newStart}`;
    for (const line of group.lines) {
      const row = dom.askDiff.appendChild(make("div", `line ${SIGN_CLASS[line.type] || "same"}`));
      const at = line.type === "del" ? line.oldLine : line.newLine;
      row.appendChild(make("span", "no")).textContent = at == null ? "" : String(at);
      row.appendChild(make("span", "sign")).textContent = SIGN[line.type] || " ";
      row.appendChild(make("span", "code")).textContent = String(line.text ?? "");
    }
  }
  dom.askDiff.hidden = false;
  return true;
}

function drawAsk() {
  const request = state.asks[0];
  if (!request) {
    dom.scrim.hidden = true;
    dom.input.focus();
    return;
  }
  dom.askRisk.textContent = request.kind || "exec";
  dom.askRisk.className = `risk${request.readOnly ? " read" : ""}`;
  dom.askTitle.textContent = request.title || "Allow this?";
  const drawn = drawDiff(request.hunks);
  dom.askDetail.textContent = request.detail || "";
  dom.askDetail.hidden = drawn;
  dom.scrim.hidden = false;
  dom.askOnce.focus();
}

function ask(request) {
  state.asks.push(request);
  if (state.asks.length === 1) drawAsk();
}

function answer(decision) {
  const request = state.asks.shift();
  if (!request) return;
  bridge.answer(request.id, decision);
  drawAsk();
}

// ---- the control surface -----------------------------------------------------------------------
//
// Three pickers and one switch, sitting under the prompt where the web client keeps them. None of
// them writes a setting: each sends a name and a value to the core, which runs the slash command
// that owns it. So clicking "yolo" in the mode picker and typing `/mode yolo` are the same event,
// down to the line it prints in the transcript, and there is exactly one place in the product
// where a permission mode can change.

// What each mode actually permits, in the window's own words. The list of modes comes from the
// core; only the gloss lives here, because the core's own sentences are written for a system
// prompt and read strangely in a dropdown.
const MODE_GLOSS = {
  ask: "Every write and every command is shown to you first",
  "auto-edit": "Writes inside your folders apply; commands still ask",
  yolo: "Writes and commands run without asking",
  plan: "Read-only. It can look and plan, but not change anything",
  hack: "Security audit: scans freely, still asks before writing",
};

function setControls(controls) {
  if (!controls) return;
  dom.modelName.textContent = controls.model || "not loaded";
  dom.modelBtn.title = controls.provider
    ? `${controls.model || "no model"} through ${controls.provider}${controls.nativeTools ? "" : " (text tool protocol)"}`
    : "Choose the model this session talks to";

  dom.modeName.textContent = controls.mode || "ask";
  dom.modeBtn.title = MODE_GLOSS[controls.mode] || "How much the agent may do without asking";
  drawList(dom.modeList, (controls.modes || []).map((name) => ({
    value: name,
    label: name,
    hint: MODE_GLOSS[name] || "",
    on: name === controls.mode,
  })), "mode");

  dom.themeName.textContent = controls.theme || "nastik";
  drawList(dom.themeList, (state.info?.themes || []).map((entry) => ({
    value: entry.name,
    label: entry.label || entry.name,
    hint: entry.dark === false ? "light" : "dark",
    on: entry.name === controls.theme,
  })), "theme");

  const thinking = Boolean(controls.thinking);
  dom.thinkToggle.setAttribute("aria-pressed", thinking ? "true" : "false");
  dom.thinkToggle.classList.toggle("on", thinking);
  dom.thinkState.textContent = thinking ? "on" : "off";
  // A switch that cannot do anything says so rather than pretending. The provider layer knows
  // which models emit reasoning; for the rest the toggle still flips the setting — the user may
  // be about to load a model that does — but the tooltip is honest about tonight's model.
  dom.thinkToggle.classList.toggle("idle", !controls.reasoning);
  dom.thinkToggle.title = controls.reasoning
    ? "Stream the model's reasoning as it arrives"
    : `${controls.model || "This model"} does not report its reasoning, so the switch has nothing to show yet`;
}

// One list renderer for all three pickers: a row per choice, the current one marked, and a
// single click that closes the sheet and hands the value to the core.
function drawList(host, rows, control) {
  host.replaceChildren();
  for (const row of rows) {
    const button = make("button", row.on ? "row on" : "row");
    button.type = "button";
    button.appendChild(make("span", "what")).textContent = row.label;
    if (row.hint) button.appendChild(make("small")).textContent = row.hint;
    button.addEventListener("click", () => {
      closeMenus();
      void setControl(control, row.value);
    });
    host.appendChild(button);
  }
  if (!rows.length) {
    const empty = make("p", "fine");
    empty.textContent = "Nothing to choose from.";
    host.appendChild(empty);
  }
}

async function setControl(name, value) {
  if (!state.ready || state.busy) return;
  setBusy(true);
  try {
    const done = await bridge.setControl(name, value);
    if (!done?.ok && done?.error) note("error", done.error);
  } finally {
    seal();
    setBusy(false);
    // Read the setting back rather than trusting the click: /model refuses a name the provider
    // does not have, and a picker showing a model the agent is not using is a lie.
    await refreshInfo();
  }
}

// ---- the pickers as menus ----------------------------------------------------------------------

const SHEETS = [
  ["modelMenu", "modelBtn", "modelSheet"],
  ["modeMenu", "modeBtn", "modeSheet"],
  ["themeMenu", "themeBtn", "themeSheet"],
];

function closeMenus() {
  state.openMenu = "";
  for (const [menu, button, sheet] of SHEETS) {
    dom[menu].classList.remove("open");
    dom[sheet].hidden = true;
    dom[button].setAttribute("aria-expanded", "false");
  }
}

function openMenu(which) {
  const already = state.openMenu === which;
  closeMenus();
  if (already) return;
  const found = SHEETS.find(([menu]) => menu === which);
  if (!found) return;
  const [menu, button, sheet] = found;
  state.openMenu = which;
  dom[menu].classList.add("open");
  dom[sheet].hidden = false;
  dom[button].setAttribute("aria-expanded", "true");
}

// The model list is the provider's, asked for the first time the picker is opened. Ollama answers
// with what is pulled onto the machine and a hosted key answers with what it can reach, so the
// list is worth re-asking whenever the provider changes rather than caching for the session.
async function loadModels(force = false) {
  const provider = state.info?.controls?.provider || "";
  if (!force && state.models && state.models.provider === provider) {
    drawModels(state.models);
    return;
  }
  dom.modelNote.textContent = "Asking the provider what it has.";
  dom.modelList.replaceChildren();
  const answered = await bridge.models();
  state.models = { provider, ...answered };
  drawModels(state.models);
}

function drawModels(listing) {
  const models = listing?.models || [];
  const current = state.info?.controls?.model || listing?.current || "";
  dom.modelNote.textContent = listing?.error
    ? `${listing.error} — showing the model this session is already using.`
    : `${models.length} model${models.length === 1 ? "" : "s"} from ${listing?.provider || "the provider"}.`;
  drawList(dom.modelList, models.map((name) => ({
    value: name,
    label: name,
    hint: name === current ? "loaded" : "",
    on: name === current,
  })), "model");
}

// ---- the security work ------------------------------------------------------------------------
//
// Two buttons, one switch and one dialog. The audit and the range are the same runs the terminal
// performs — same detectors, same controller, same rule about live targets — and the only
// difference is that the result arrives here as an object and is drawn as elements instead of
// being read out of columns of text. Nothing in this file decides what is allowed: the hostname
// the user types is sent back verbatim and judged in the core, where the terminal's answer is
// judged too.

const LADDER = ["critical", "high", "medium", "low", "info"];

function setSecurity(security) {
  const on = Boolean(security?.hack);
  dom.hackToggle.setAttribute("aria-pressed", on ? "true" : "false");
  dom.hackToggle.classList.toggle("on", on);
  dom.hackState.textContent = on ? "on" : "off";
  dom.securityCard.classList.toggle("hot", on);
  // The severity ladder comes from the findings module, so a new rung appears in this menu
  // without anyone editing the window.
  const rungs = security?.severity?.length ? security.severity : LADDER;
  if (dom.auditSeverity.childElementCount !== rungs.length) {
    const chosen = dom.auditSeverity.value;
    dom.auditSeverity.replaceChildren();
    for (const rung of rungs) {
      const option = make("option");
      option.value = rung;
      option.textContent = rung;
      dom.auditSeverity.appendChild(option);
    }
    dom.auditSeverity.value = rungs.includes(chosen) ? chosen : (rungs.includes("low") ? "low" : rungs[rungs.length - 1]);
  }
  dom.rangeRun.title = security?.specimens
    ? `Plant ${security.specimens} known flaws and their safe twins, then check what the scanners make of them. Nothing is written and no host is contacted.`
    : "Check the scanners against flaws the product plants itself.";
  const last = security?.lastAudit;
  if (!last) {
    dom.securitySummary.textContent = "No audit snapshot yet.";
  } else {
    const counts = Object.entries(last.counts || {}).filter(([key, value]) => key !== "total" && key !== "rejected" && Number(value));
    const tally = counts.map(([key, value]) => `${value} ${key}`).join(", ") || "no active findings";
    const baseline = last.baseline;
    const delta = baseline ? ` Baseline: +${baseline.added || 0}, -${baseline.resolved || 0}, ${baseline.increased || 0} severity increases.` : "";
    dom.securitySummary.textContent = `${last.threatModel || "General"}: ${tally}. ${last.evidence || 0} findings include evidence.${delta}`;
  }
}

const secNote = (text) => {
  const value = String(text);
  dom.securityNote.textContent = value;
  dom.liveStatus.textContent = value;
};

async function runAuditNow() {
  if (!state.ready || state.busy) return;
  const target = dom.auditTarget.value.trim();
  const review = dom.auditReview.checked;
  secNote(target ? `Auditing, and asking before it touches ${target}.` : "Auditing the code in this folder.");
  if (review) secNote("Auditing, then having the model read every lead before anything is reported.");
  setBusy(true);
  const done = await bridge.audit({
    target,
    deep: dom.auditDeep.checked,
    minSeverity: dom.auditSeverity.value,
    threatModel: dom.auditProfile.value,
    baseline: dom.auditBaseline.checked ? "save" : "compare",
    // Whether the model reads the flagged code and writes the analysis, or the report stays a
    // list of pattern matches. Off, the report says so in as many words.
    review,
  });
  if (!done?.ok && done?.error) {
    note("error", done.error);
    secNote(done.error);
    setBusy(false);
  }
}

async function runRangeNow() {
  if (!state.ready || state.busy) return;
  secNote("Running the range against its own planted flaws.");
  setBusy(true);
  const done = await bridge.range("");
  if (!done?.ok && done?.error) {
    note("error", done.error);
    secNote(done.error);
  }
  setBusy(false);
}

async function runThreatModelNow() {
  if (!state.ready || state.busy) return;
  const profile = dom.auditProfile.value || "general";
  secNote(`Analyzing STRIDE threat model (${profile}).`);
  setBusy(true);
  const done = await bridge.threatModel(profile);
  if (!done?.ok && done?.error) {
    note("error", done.error);
    secNote(done.error);
  }
  setBusy(false);
}

async function runDepsNow() {
  if (!state.ready || state.busy) return;
  secNote("Auditing dependency supply chain and lockfiles.");
  setBusy(true);
  const done = await bridge.dependencies();
  if (!done?.ok && done?.error) {
    note("error", done.error);
    secNote(done.error);
  }
  setBusy(false);
}

async function runComplianceNow() {
  if (!state.ready || state.busy) return;
  secNote("Evaluating OWASP Top 10 & ASVS compliance.");
  setBusy(true);
  const done = await bridge.compliance();
  if (!done?.ok && done?.error) {
    note("error", done.error);
    secNote(done.error);
  }
  setBusy(false);
}

// The switch runs the command that owns hack mode, so the posture, the tool set and the cached
// briefing all change in the one place that knows how to change them together.
async function toggleHack() {
  if (!state.ready || state.busy) return;
  const on = dom.hackToggle.getAttribute("aria-pressed") === "true";
  said(on ? "/hack off" : "/hack on");
  setBusy(true);
  try {
    const done = await bridge.setHack(!on);
    if (!done?.ok && done?.error) note("error", done.error);
  } finally {
    seal();
    setBusy(false);
    await refreshInfo();
  }
}

// ---- authorizing a live target -----------------------------------------------------------------

function drawHost() {
  const request = state.host;
  if (!request) {
    dom.hostScrim.hidden = true;
    dom.hostTyped.value = "";
    dom.input.focus();
    return;
  }
  dom.hostTarget.textContent = request.target || "";
  dom.hostTyped.value = "";
  dom.hostScrim.hidden = false;
  dom.hostTyped.focus();
}

// Whatever is in the box goes back as it stands. Skipping, closing and pressing Escape all send
// the empty string, which cannot match a hostname, so the audit falls back to reading code.
function sendHost(typed) {
  const request = state.host;
  if (!request) return;
  state.host = null;
  bridge.authorized(request.id, typed);
  drawHost();
}

// ---- drawing a report ---------------------------------------------------------------------------
//
// Every value below is set with `textContent`, never as markup: a finding carries a snippet of the
// user's own code and a justification written by a model, and neither is something this window
// should be parsing as HTML.

const sev = (severity) => `pill sev-${String(severity || "info").replace(/[^a-z]/gi, "") || "info"}`;

const seconds = (ms) => `${Math.max(0.1, Math.round(Number(ms || 0) / 100) / 10)}s`;

function detailRows(parent, pairs) {
  for (const [label, value] of pairs) {
    if (!value) continue;
    parent.appendChild(make("dt")).textContent = label;
    parent.appendChild(make("dd")).textContent = String(value);
  }
}

function showFindings(report) {
  seal();
  const box = make("div", "block report");
  box.appendChild(make("span", "who")).textContent = "Audit";
  box.appendChild(make("h3")).textContent = report?.headline || "The audit finished without reporting anything.";

  const tally = box.appendChild(make("div", "tally"));
  const counts = report?.counts || {};
  for (const rung of state.info?.security?.severity || LADDER) {
    const many = Number(counts[rung] || 0);
    if (!many) continue;
    const node = tally.appendChild(make("span", sev(rung)));
    node.appendChild(make("b")).textContent = count(many);
    node.appendChild(make("span")).textContent = rung;
  }
  if (!tally.childElementCount) tally.appendChild(make("span", "pill clean")).textContent = "nothing to report";

  const where = [
    `${count(report?.files || 0)} files read`,
    report?.routes ? `${count(report.routes)} routes` : "",
    report?.target ? `probed ${report.target}` : "code only, no host contacted",
    report?.deep ? "deep pass" : "",
    report?.took ? `finished in ${seconds(report.took)}` : "",
  ].filter(Boolean);
  box.appendChild(make("p", "fine")).textContent = where.join(" · ");

  // Asking for a probe and not getting one is worth saying out loud: the findings below are from
  // reading the code, and a reader who typed a hostname would otherwise assume it was reached.
  if (report?.requested && !report?.target) {
    box.appendChild(make("p", "fine")).textContent = `${report.requested} was not authorized, so nothing was sent to it.`;
  }

  if (report?.groups?.length) {
    box.appendChild(make("h4")).textContent = "One cause, several findings";
    const causes = box.appendChild(make("ul", "causes"));
    for (const group of report.groups) {
      const row = causes.appendChild(make("li"));
      row.appendChild(make("span", sev(group.severity))).textContent = group.severity;
      row.appendChild(make("span", "label")).textContent = group.label || group.key || "shared cause";
      row.appendChild(make("small")).textContent = `${count(group.count)} findings`;
      if (group.fix) row.appendChild(make("p")).textContent = group.fix;
    }
  }

  const list = box.appendChild(make("div", "findings"));
  for (const finding of report?.findings || []) list.appendChild(findingCard(finding));
  if (!list.childElementCount) list.remove();

  const missing = report?.tools?.missing || [];
  if (missing.length) {
    box.appendChild(make("p", "fine")).textContent = `Not installed here, so those checks were skipped: ${missing.join(", ")}.`;
  }
  const how = trace(report);
  if (how) box.appendChild(how);

  dom.blocks.appendChild(box);
  toBottom();
}

function findingCard(finding) {
  const card = make("details", "finding");
  const summary = card.appendChild(make("summary"));
  summary.appendChild(make("span", sev(finding.severity))).textContent = finding.severity || "info";
  summary.appendChild(make("span", "title")).textContent = finding.title || finding.rule || "Unnamed";
  const at_ = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ""}` : finding.target || "";
  if (at_) summary.appendChild(make("code")).textContent = at_;
  summary.appendChild(make("span", "sure")).textContent = `${finding.confidence || "unverified"} ${count(finding.score)}`;

  const body = card.appendChild(make("dl", "body"));
  detailRows(body, [
    ["why this is believed", finding.justification],
    ["what it is", finding.detail],
    ["what to do", finding.fix],
    ["shared cause", finding.rootCause],
    ["rule", `${finding.rule || "unknown"} (${finding.source || "built-in"}, ${finding.category || "code"})`],
    ["reference", finding.reference],
    ["cve", (finding.cve || []).join(", ")],
  ]);
  if (!body.childElementCount) body.remove();

  if (finding.snippet) card.appendChild(make("pre", "snip")).textContent = finding.snippet;
  if (finding.evidence?.length) {
    const shown = card.appendChild(make("ul", "evidence"));
    for (const line of finding.evidence) shown.appendChild(make("li")).textContent = String(line);
  }
  return card;
}

// What the audit actually did, folded away. An audit you cannot retrace is an audit you have to
// take on trust, and the trace is the part that says which probes were abandoned and why.
function trace(report) {
  const steps = report?.steps || [];
  const adaptations = report?.adaptations || [];
  const errors = report?.errors || [];
  if (!steps.length && !adaptations.length && !errors.length) return null;
  const how = make("details", "how");
  how.appendChild(make("summary")).textContent = `How it went — ${count(steps.length)} steps`;
  const rows = how.appendChild(make("ul"));
  for (const step of steps) {
    const row = rows.appendChild(make("li"));
    row.appendChild(make("b")).textContent = step.action || "step";
    row.appendChild(make("span")).textContent = `${step.detail || ""}${step.count ? ` (${count(step.count)})` : ""}`;
  }
  for (const line of adaptations) rows.appendChild(make("li", "adapt")).textContent = String(line);
  for (const bad of errors) {
    rows.appendChild(make("li", "bad")).textContent = `${bad?.probe || "probe"}: ${bad?.message || bad}`;
  }
  return how;
}

// The range scoreboard. Two numbers matter in opposite directions — how much of what was planted
// was found, and how often the safe twin was accused anyway — so both are on the card, and a
// specimen that fell short says what it got wrong rather than only that it failed.
function showRange(result) {
  seal();
  const box = make("div", "block report range");
  box.appendChild(make("span", "who")).textContent = "Range";
  box.appendChild(make("h3")).textContent = result?.headline || "The range reported nothing.";

  const rate = Math.max(0, Math.min(100, Math.round(Number(result?.rate || 0))));
  const meter = box.appendChild(make("div", `meter${rate >= 90 ? " good" : ""}`));
  meter.style.setProperty("--fill", `${rate}%`);
  meter.appendChild(make("span")).textContent = `${rate}% of planted flaws detected`;
  meter.appendChild(make("b")).textContent = `${count(result?.passed || 0)} / ${count(result?.total || 0)} clean`;

  const rows = box.appendChild(make("ul", "specimens"));
  for (const row of result?.rows || []) {
    const item = rows.appendChild(make("li", row.ok ? "ok" : (row.detected ? "shaky" : "missed")));
    item.appendChild(make("span", "lamp"));
    item.appendChild(make("span", "label")).textContent = row.title || row.id;
    item.appendChild(make("code")).textContent = row.rule;
    const marks = [
      row.detected ? `found, ${row.severity || "unrated"}` : "not detected",
      row.classified ? `classified ${row.classified}` : "",
      row.reachable === true ? "input reaches the sink" : "",
      row.fix ? `remediation ${row.fix}` : "",
      row.alarms || row.noise.length ? "the safe twin was accused" : "",
    ].filter(Boolean);
    item.appendChild(make("small")).textContent = marks.join(" · ");
    for (const fault of row.faults || []) item.appendChild(make("p")).textContent = fault;
  }

  const drill = result?.drill;
  if (drill) {
    box.appendChild(make("h4")).textContent = "Against this project's own code";
    const said_ = drill.ok
      ? `${count(drill.caught)} of ${count(drill.total)} flaws planted into a copy of ${drill.host} were caught at the line they were planted on, over a baseline of ${count(drill.baseline)} existing findings.`
      : drill.note;
    box.appendChild(make("p", "fine")).textContent = said_;
    if (drill.ok && drill.leaked?.length) {
      box.appendChild(make("p", "fine")).textContent = `Detection leaked onto neighbouring lines for: ${drill.leaked.join(", ")}.`;
    }
    if (drill.ok) box.appendChild(make("p", "fine")).textContent = drill.note;
  }

  const uncovered = result?.coverage?.uncovered || [];
  if (uncovered.length) {
    box.appendChild(make("p", "fine")).textContent = `Rules the scanners claim but the range does not yet plant: ${uncovered.join(", ")}.`;
  }
  const out = result?.coverage?.outOfRange || [];
  if (out.length) {
    box.appendChild(make("p", "fine")).textContent = `Out of range by design, because they need a real dependency tree: ${out.join(", ")}.`;
  }

  dom.blocks.appendChild(box);
  toBottom();
}

function showThreatModel(model) {
  seal();
  const box = make("div", "block report range");
  box.appendChild(make("span", "who")).textContent = "STRIDE Threat Model";
  box.appendChild(make("h3")).textContent = `${count(model?.threatCount || 0)} threats across ${count(model?.boundaryCount || 0)} trust boundaries`;

  const tally = box.appendChild(make("div", "tally"));
  const counts = model?.counts || {};
  for (const [k, v] of Object.entries(counts)) {
    const pill = tally.appendChild(make("span", "pill"));
    pill.appendChild(make("b")).textContent = k;
    pill.appendChild(make("span")).textContent = `${count(v)} threats`;
  }

  if (model?.threats?.length) {
    const list = box.appendChild(make("ul", "specimens"));
    for (const t of model.threats.slice(0, 20)) {
      const item = list.appendChild(make("li", t.severity === "high" || t.severity === "critical" ? "shaky" : "ok"));
      item.appendChild(make("span", "lamp"));
      item.appendChild(make("span", "label")).textContent = `[${t.category}] ${t.title}`;
      item.appendChild(make("code")).textContent = `${t.file}:${t.line}`;
    }
  }
  dom.blocks.appendChild(box);
  toBottom();
}

function showDependencies(res) {
  seal();
  const box = make("div", "block report");
  box.appendChild(make("span", "who")).textContent = "Supply Chain Audit";
  box.appendChild(make("h3")).textContent = `${count(res?.vulnerabilities?.length || 0)} CVE(s) and ${count(res?.typosquats?.length || 0)} typosquat(s) across ${count(res?.totalDependencies || 0)} packages`;

  if (res?.vulnerabilities?.length) {
    const list = box.appendChild(make("ul", "causes"));
    for (const v of res.vulnerabilities) {
      const li = list.appendChild(make("li"));
      li.appendChild(make("span", "label")).textContent = `${v.package}@${v.version} — ${v.title}`;
      li.appendChild(make("small")).textContent = `${v.severity.toUpperCase()} (${v.cve})`;
      const p = li.appendChild(make("p"));
      p.textContent = `${v.description} Fix: ${v.fix}`;
    }
  } else {
    const p = box.appendChild(make("p", "fine"));
    p.textContent = "Zero known supply-chain advisories detected in lockfiles.";
  }
  dom.blocks.appendChild(box);
  toBottom();
}

function showCompliance(scorecard) {
  seal();
  const box = make("div", "block report");
  box.appendChild(make("span", "who")).textContent = "OWASP & ASVS Compliance";
  box.appendChild(make("h3")).textContent = `Maturity Grade: ${scorecard?.grade || "A"} (Score: ${scorecard?.score ?? 100}/100) — ASVS Target: ${scorecard?.asvsMaturity || "L1"}`;

  const cats = scorecard?.categories || {};
  const list = box.appendChild(make("ul", "causes"));
  for (const [code, stat] of Object.entries(cats)) {
    const li = list.appendChild(make("li"));
    li.appendChild(make("span", "label")).textContent = `${code}: ${stat.name}`;
    li.appendChild(make("small")).textContent = stat.count === 0 ? "PASS" : `${stat.count} issue(s)`;
    if (stat.count > 0) {
      const p = li.appendChild(make("p"));
      p.textContent = `Critical: ${stat.severities?.critical || 0}, High: ${stat.severities?.high || 0}, Medium: ${stat.severities?.medium || 0}`;
    }
  }
  dom.blocks.appendChild(box);
  toBottom();
}

// ---- events from the core -------------------------------------------------------------------

const KINDS = new Set(["prose", "plain", "tool", "error", "notice"]);

function onEvent(channel, payload) {
  if (channel === "session/ready") { applyInfo(payload, true); return; }
  if (channel === "session/none") { showWelcome(payload?.recent); return; }
  if (channel === "session/failed") {
    note("error", payload?.error || "That folder could not be opened.");
    showWelcome(payload?.recent);
    return;
  }
  if (channel === "stream") {
    push(KINDS.has(payload?.kind) ? payload.kind : "prose", String(payload?.text ?? ""));
    return;
  }
  if (channel === "turn/start") { said(payload?.text || ""); setBusy(true); return; }
  if (channel === "turn/phase") { onPhase(payload); return; }
  if (channel === "turn/end") { seal(); showPhase({}); setBusy(false); return; }
  if (channel === "tool/start") { callCard(payload || {}); return; }
  if (channel === "tool/output") { callOutput(payload || {}); return; }
  if (channel === "tool/end") { finishCall(payload || {}); return; }
  if (channel === "approval/request") { ask(payload || {}); return; }
  if (channel === "authorize/request") { state.host = payload || null; drawHost(); return; }
  if (channel === "audit/start") {
    note("notice", payload?.target
      ? `Audit starting. ${payload.target} will only be probed if you authorize it by name.`
      : "Audit starting. Nothing but the code in this folder will be read.");
    return;
  }
  if (channel === "audit/report") {
    showFindings(payload || {});
    const counts = payload?.counts || {};
    const worst = (state.info?.security?.severity || LADDER).find((rung) => Number(counts[rung] || 0) > 0);
    secNote(worst
      ? `${payload.headline || "Audit finished"}. Worst is ${worst}.`
      : "Audit finished and found nothing at or above that severity.");
    setSecurity({ ...(state.info?.security || {}), lastAudit: {
      counts,
      threatModel: payload?.threatModel?.label || payload?.threatModel?.name || "General",
      evidence: (payload?.findings || []).filter((finding) => Array.isArray(finding.evidence) && finding.evidence.length).length,
      baseline: payload?.baseline ? {
        added: payload.baseline.newFindings?.length || 0,
        resolved: payload.baseline.resolved?.length || 0,
        increased: payload.baseline.severityIncreases?.length || 0,
      } : null,
    } });
    return;
  }
  if (channel === "audit/end") { setBusy(false); return; }
  if (channel === "range/report") {
    showRange(payload || {});
    secNote(`Range: ${count(payload?.detected || 0)} of ${count(payload?.total || 0)} planted flaws found, ${count(payload?.passed || 0)} specimens clean.`);
    return;
  }
  if (channel === "audit/threatmodel") {
    showThreatModel(payload || {});
    secNote(`STRIDE: ${count(payload?.threatCount || 0)} threats, ${count(payload?.boundaryCount || 0)} boundaries.`);
    return;
  }
  if (channel === "audit/dependencies") {
    showDependencies(payload || {});
    secNote(`Deps: ${count(payload?.vulnerabilities?.length || 0)} CVEs, ${count(payload?.typosquats?.length || 0)} typosquats.`);
    return;
  }
  if (channel === "audit/compliance") {
    showCompliance(payload || {});
    secNote(`OWASP Grade: ${payload?.grade || "A"} (${payload?.score ?? 100}/100).`);
    return;
  }
  if (channel === "vitals") { setChips(payload); setDials(payload); setBusy(payload?.busy); }
}

// Tool calls draw themselves from their own events now, so all this does is keep the moving line
// at the foot of the transcript honest, and close any block of loose text a tool wrote around its
// card — a warning from the ward, say — before the next call opens one of its own.
function onPhase(payload) {
  const tool = payload?.tool || "";
  if (tool && tool !== state.lastTool) seal();
  if (tool) state.lastTool = tool;
  showPhase(payload);
}

// ---- wiring -----------------------------------------------------------------------------------

dom.go.addEventListener("click", submit);
dom.halt.addEventListener("click", () => bridge.stop());
dom.folder.addEventListener("click", choose);
dom.welcomeChoose.addEventListener("click", choose);
dom.askOnce.addEventListener("click", () => answer("once"));
dom.askAlways.addEventListener("click", () => answer("always"));
dom.askDeny.addEventListener("click", () => answer("deny"));
dom.hackToggle.addEventListener("click", toggleHack);
dom.auditRun.addEventListener("click", runAuditNow);
dom.rangeRun.addEventListener("click", runRangeNow);
dom.threatRun.addEventListener("click", runThreatModelNow);
dom.depsRun.addEventListener("click", runDepsNow);
dom.complianceRun.addEventListener("click", runComplianceNow);
dom.hostAllow.addEventListener("click", () => sendHost(dom.hostTyped.value));
dom.hostSkip.addEventListener("click", () => sendHost(""));
dom.hostTyped.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    sendHost(dom.hostTyped.value);
  }
});
dom.auditTarget.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    runAuditNow();
  }
});

// The session rail. "New" clears the transcript through the command that clears the context, so
// the window and the agent forget the same conversation; the window has no separate memory to
// wipe on its own.
//
// The toggle has to work both ways round, because the rail is hidden by default once the window is
// narrow. So it reads the rail's real state first and then writes both classes: `railed` forces it
// open in a narrow window, `norail` forces it shut in a wide one, and the stylesheet reads whichever
// of the two applies. One class alone could only ever hide it.
dom.railToggle.addEventListener("click", () => {
  const showing = dom.body.classList.contains("railed")
    || (wideEnoughForRail.matches && !dom.body.classList.contains("norail"));
  dom.body.classList.toggle("norail", showing);
  dom.body.classList.toggle("railed", !showing);
  dom.railToggle.setAttribute("aria-pressed", showing ? "false" : "true");
  dom.railToggle.setAttribute("aria-expanded", showing ? "false" : "true");
});
dom.railNew.addEventListener("click", async () => {
  await runLine("/clear");
  seal();
  dom.blocks.replaceChildren();
  state.calls.clear();
  note("notice", "Cleared. The folder is still attached.");
});
dom.railFolder.addEventListener("click", choose);
for (const button of [dom.aboutSite, dom.aboutContact]) {
  button.addEventListener("click", () => {
    const url = button.dataset.url || "";
    if (url) bridge.openLink(url);
  });
}

// The composer bar. `mousedown` on the buttons, so the prompt does not lose focus before the
// sheet opens, and one document-level listener closes whichever sheet is open when the click
// lands anywhere else.
for (const [menu, button] of SHEETS) {
  dom[button].addEventListener("mousedown", (event) => {
    event.preventDefault();
    if (dom[button].disabled) return;
    const opening = state.openMenu !== menu;
    openMenu(menu);
    if (opening && menu === "modelMenu") void loadModels();
  });
}

document.addEventListener("mousedown", (event) => {
  if (!state.openMenu) return;
  if (event.target.closest?.("#bar .menu")) return;
  closeMenus();
});

dom.thinkToggle.addEventListener("click", () => {
  const on = dom.thinkToggle.getAttribute("aria-pressed") === "true";
  void setControl("thinking", !on);
});

dom.input.addEventListener("input", () => {
  fit();
  offerHits();
});

dom.stream.addEventListener("scroll", () => {
  const gap = dom.stream.scrollHeight - dom.stream.scrollTop - dom.stream.clientHeight;
  state.pinned = gap < 60;
});

// A link in the transcript belongs in the browser, not in this window: the page cannot navigate
// and cannot open a second window, so the main process is asked to hand it to the system.
dom.blocks.addEventListener("click", (event) => {
  const link = event.target.closest?.("a[data-external]");
  if (!link) return;
  event.preventDefault();
  bridge.openLink(link.href);
});

const roomy = window.matchMedia("(min-width: 1121px)");
// The rail goes before the panel does, so it has its own width to watch.
const wideEnoughForRail = window.matchMedia("(min-width: 1321px)");

// The button's pressed state has to describe what is on screen, not what was last clicked: at this
// width the rail may be shut without anybody having asked for that. So it is read from the layout,
// once at start-up and again whenever the window crosses the width where the rail folds away.
function markRailButton() {
  const showing = dom.body.classList.contains("railed")
    || (wideEnoughForRail.matches && !dom.body.classList.contains("norail"));
  dom.railToggle.setAttribute("aria-pressed", showing ? "true" : "false");
}
markRailButton();
wideEnoughForRail.addEventListener("change", markRailButton);

dom.panelToggle.addEventListener("click", () => {
  const showing = dom.body.classList.contains("wide") || (roomy.matches && !dom.body.classList.contains("solo"));
  dom.body.classList.toggle("solo", showing);
  dom.body.classList.toggle("wide", !showing);
  dom.panelToggle.setAttribute("aria-expanded", showing ? "false" : "true");
});

dom.input.addEventListener("keydown", (event) => {
  if (!dom.suggest.hidden) {
    if (event.key === "ArrowDown") { event.preventDefault(); movePick(1); return; }
    if (event.key === "ArrowUp") { event.preventDefault(); movePick(-1); return; }
    if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
      event.preventDefault();
      takeHit();
      return;
    }
    if (event.key === "Escape") { event.preventDefault(); hideHits(); return; }
  }
  if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
    event.preventDefault();
    submit();
    return;
  }
  const caret = dom.input.selectionStart === dom.input.selectionEnd ? dom.input.selectionStart : -1;
  if (event.key === "ArrowUp" && caret === 0 && recallLine(-1)) { event.preventDefault(); return; }
  if (event.key === "ArrowDown" && caret === dom.input.value.length && state.historyAt !== -1 && recallLine(1)) {
    event.preventDefault();
  }
});

// Escape answers the dialog the way a closing window would: a refusal, which the model is told
// about. Ctrl+K puts the cursor back in the prompt from anywhere.
window.addEventListener("keydown", (event) => {
  // Escape answers whichever dialog is open the way a closing window would: an approval becomes a
  // refusal, and an unanswered hostname becomes the empty string, which authorizes nothing.
  if (!dom.hostScrim.hidden && event.key === "Escape") {
    event.preventDefault();
    sendHost("");
    return;
  }
  if (!dom.scrim.hidden && event.key === "Escape") {
    event.preventDefault();
    answer("deny");
    return;
  }
  if (state.openMenu && event.key === "Escape") {
    event.preventDefault();
    closeMenus();
    dom.input.focus();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    dom.input.focus();
  }
});

window.addEventListener("resize", fit);

// ---- start ------------------------------------------------------------------------------------

async function boot() {
  // Without the bridge there is no product: this happens only if the page is opened outside the
  // app, and saying so is better than a window of dead buttons.
  if (!bridge) {
    note("error", "This window is not connected to the Super Nastik core, so nothing can run. Start the app with `npm start` rather than opening this page directly.");
    dom.input.disabled = true;
    dom.go.disabled = true;
    return;
  }
  bridge.on(onEvent);
  fit();
  try {
    const hello = await bridge.hello();
    if (hello?.info) applyInfo(hello.info, false);
    else showWelcome(hello?.recent);
  } catch (error) {
    note("error", `The core did not answer: ${error?.message || error}`);
    showWelcome([]);
  }
}

boot();
