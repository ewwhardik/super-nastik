// Rendering layer: everything the user sees, in the active terminal palette.
import { t, glyph, width, stripAnsi, colorLevel, CSI, unicode } from "./theme.js";
import { highlightLine, resolveLanguage } from "./highlight.js";
import { diffLines, hunks, diffStats } from "./diff.js";
// One definition of what counts as unlimited, shared with the schema that accepts the
// word — a second copy here would be the place the two spellings drifted apart.
import { isUnlimited as unlimitedWindow } from "./config.js";
import os from "node:os";
import path from "node:path";

// Every line the app prints goes through `out`, which makes it the one place a
// scrollback buffer can listen without each renderer having to know about it. The
// sink normally only observes, and the write to the terminal happens either way at
// the moment the output is produced. Returning true from the sink is the exception:
// it means "I have taken this line and will paint it myself", which is how the
// reading mode holds the transcript still while a turn is finishing behind it. The
// line is not lost — it is in the scrollback, and leaving the mode paints it.
let sink = null;

export function setSink(fn) {
  sink = typeof fn === "function" ? fn : null;
}

// The same idea, for structure rather than text. A terminal wants a tool call as lines it can
// scroll; a window wants it as an object it can draw a card from, keep in a running state while
// the call is in flight, and fold when it finishes. A watcher that returns true has taken the
// call and nothing is printed — the same contract as the sink, so a front end never receives the
// card and the text of the card both. With no watcher installed this costs one null check.
let watcher = null;

export function setWatcher(fn) {
  watcher = typeof fn === "function" ? fn : null;
}

const watched = (event) => {
  if (!watcher) return false;
  // A faulting watcher drops itself and the call falls through to being printed, because a
  // front end that cannot draw a tool call is a reason to show the text, not to lose it.
  try { return watcher(event) === true; } catch { watcher = null; return false; }
};

const tee = (text) => {
  let absorbed = false;
  // A faulting sink drops itself and the line still goes out: losing the buffer is
  // recoverable, silencing the product is not.
  if (sink) {
    try { absorbed = sink(text) === true; } catch { sink = null; }
  }
  if (!absorbed) process.stdout.write(text);
};

export const out = {
  write(text = "") { tee(String(text)); },
  line(text = "") { tee(`${String(text)}\n`); },
  blank() { tee("\n"); },
  // Transient frames — spinners, in-place status — that are overwritten rather than
  // scrolled, so they must not become part of the history.
  transient(text = "") { process.stdout.write(String(text)); },
  get isTTY() { return Boolean(process.stdout.isTTY); },
  get columns() { return termWidth(); },
};

export function termWidth() {
  return Math.max(56, Math.min(process.stdout.columns || 100, 120));
}

export function truncate(text, max) {
  const raw = String(text ?? "").replace(/\s+/g, " ");
  if (max <= 1 || width(raw) <= max) return raw;
  return `${raw.slice(0, Math.max(1, max - 1))}${glyph.ellipsis}`;
}

export function fmtBytes(bytes) {
  const value = Number(bytes) || 0;
  const units = ["B", "KB", "MB", "GB"];
  let index = 0;
  let size = value;
  while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
  return `${index === 0 ? size : size.toFixed(size < 10 ? 1 : 0)}${units[index]}`;
}

export function fmtCount(value) {
  return new Intl.NumberFormat("en").format(Number(value) || 0);
}

export function fmtDuration(ms) {
  const value = Number(ms) || 0;
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  const minutes = Math.floor(value / 60_000);
  return `${minutes}m ${Math.round((value % 60_000) / 1000)}s`;
}

export function shortPath(target, { home = true, max = 48 } = {}) {
  let value = String(target ?? "");
  if (home) {
    const dir = os.homedir();
    if (dir && value.startsWith(dir)) value = `~${value.slice(dir.length)}`;
  }
  value = value.split(path.sep).join("/");
  if (value.length <= max) return value;
  const head = value.slice(0, Math.ceil(max / 2) - 2);
  const tail = value.slice(-(Math.floor(max / 2) - 1));
  return `${head}${glyph.ellipsis}${tail}`;
}

export function wrapText(text, limit, indent = "") {
  const words = String(text ?? "").split(/\s+/).filter(Boolean);
  if (!words.length) return [""];
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (width(candidate) + width(indent) > limit && current) { lines.push(current); current = word; }
    else current = candidate;
  }
  if (current) lines.push(current);
  return lines;
}

export function rule(label = "", limit = termWidth()) {
  if (!label) return t.border(glyph.dash.repeat(limit));
  const head = glyph.dash.repeat(2);
  const text = ` ${label} `;
  const rest = Math.max(0, limit - 2 - width(text));
  return `${t.border(head)}${t.faint(text)}${t.border(glyph.dash.repeat(rest))}`;
}

export function box(content, { title = "", limit = termWidth(), pad = 1 } = {}) {
  const lines = Array.isArray(content) ? content : String(content ?? "").split("\n");
  const inner = limit - 2 - pad * 2;
  const spacer = " ".repeat(pad);
  const top = title
    ? `${t.border(glyph.topLeft + glyph.dash)}${t.accent(` ${title} `)}${t.border(glyph.dash.repeat(Math.max(0, limit - 5 - width(title))) + glyph.topRight)}`
    : t.border(glyph.topLeft + glyph.dash.repeat(limit - 2) + glyph.topRight);
  const body = lines.map((line) => {
    const text = width(line) > inner ? truncate(line, inner) : line;
    const gap = " ".repeat(Math.max(0, inner - width(text)));
    return `${t.border(glyph.pipe)}${spacer}${text}${gap}${spacer}${t.border(glyph.pipe)}`;
  });
  const bottom = t.border(glyph.bottomLeft + glyph.dash.repeat(limit - 2) + glyph.bottomRight);
  return [top, ...body, bottom].join("\n");
}

export function keyValue(pairs, { indent = 2 } = {}) {
  const rows = Object.entries(pairs || {}).filter(([, value]) => value !== undefined && value !== null);
  const keyWidth = Math.max(0, ...rows.map(([key]) => width(key)));
  return rows
    .map(([key, value]) => `${" ".repeat(indent)}${t.muted(key.padEnd(keyWidth))}  ${t.text(String(value))}`)
    .join("\n");
}

export function table(rows, { head = [], indent = 2, wrap = null } = {}) {
  const data = [head.length ? head : null, ...rows].filter(Boolean).map((row) => row.map((cell) => String(cell ?? "")));
  if (!data.length) return "";
  const columns = Math.max(...data.map((row) => row.length));
  const widths = Array.from({ length: columns }, (_, index) => Math.max(...data.map((row) => width(row[index] || ""))));

  // One column can be told to wrap instead of stretching the row off the screen:
  // its width is whatever the window has left after the fixed columns, and a cell
  // too long for it flows onto continuation lines that keep the other columns blank
  // so the text stays in its own aligned block. This is how long descriptions show
  // in full — /tools and /keys — rather than being cut off with an ellipsis.
  const wrapAt = Number.isInteger(wrap) && wrap >= 0 && wrap < columns ? wrap : null;
  if (wrapAt !== null) {
    const fixed = widths.reduce((sum, value, index) => (index === wrapAt ? sum : sum + value), 0);
    const gaps = 2 * (columns - 1);
    widths[wrapAt] = Math.max(16, termWidth() - indent - fixed - gaps);
  }

  const pad = (cell, index) => cell + " ".repeat(Math.max(0, widths[index] - width(cell)));
  const lines = [];
  data.forEach((row, rowIndex) => {
    const isHead = head.length && rowIndex === 0;
    const paint = (line) => `${" ".repeat(indent)}${isHead ? t.muted(line) : t.text(line)}`;
    const pieces = wrapAt !== null ? wrapText(row[wrapAt] || "", widths[wrapAt]) : [row[wrapAt] || ""];
    (pieces.length ? pieces : [""]).forEach((piece, pieceIndex) => {
      const cells = row.map((cell, index) => {
        if (index === wrapAt) return pad(pieceIndex === 0 ? (pieces[0] || "") : piece, index);
        return pad(pieceIndex === 0 ? cell : "", index);
      });
      lines.push(paint(cells.join("  ").replace(/ +$/, "")));
    });
  });
  return lines.join("\n");
}

// ─── panels, meters and small charts ────────────────────────────────────────────

// A panel is a box with a tone: the border and the title take the colour of what the
// panel is about, so a failure looks like a failure from across the room. The badge
// on the right is for a count or a state that belongs to the panel as a whole.
export function panel(content, { title = "", badge = "", tone = "border", limit = termWidth(), pad = 1 } = {}) {
  const paint = t[tone] || t.border;
  const lines = Array.isArray(content) ? content : String(content ?? "").split("\n");
  const inner = Math.max(8, limit - 2 - pad * 2);
  const spacer = " ".repeat(pad);
  const label = title ? ` ${title} ` : "";
  const right = badge ? ` ${badge} ` : "";
  const fill = Math.max(0, limit - 2 - width(label) - width(right));
  const top = `${paint(glyph.topLeft)}${title ? paint(glyph.dash) + t.bold(paint(label)) : ""}${paint(glyph.dash.repeat(title ? Math.max(0, fill - 1) : fill))}${right ? t.faint(right) : ""}${paint(glyph.topRight)}`;
  const body = lines.map((line) => {
    const text = width(line) > inner ? truncate(line, inner) : line;
    const gap = " ".repeat(Math.max(0, inner - width(text)));
    return `${paint(glyph.pipe)}${spacer}${text}${gap}${spacer}${paint(glyph.pipe)}`;
  });
  return [top, ...body, `${paint(glyph.bottomLeft + glyph.dash.repeat(Math.max(0, limit - 2)) + glyph.bottomRight)}`].join("\n");
}

// A bar for a fraction. The colour follows the number rather than the caller, so a
// meter cannot claim to be healthy while reading 98%.
export function progress(value, total, { cells = 24, tone = null, label = "" } = {}) {
  const whole = Math.max(0, Number(total) || 0);
  const done = Math.max(0, Math.min(Number(value) || 0, whole || Number(value) || 0));
  const fraction = whole ? done / whole : 0;
  const filled = Math.round(fraction * cells);
  const percent = Math.round(fraction * 100);
  const paint = tone ? (t[tone] || t.ok) : (percent >= 90 ? t.err : percent >= 70 ? t.warn : t.ok);
  const bar = `${paint(glyph.barFull.repeat(filled))}${t.faint(glyph.barEmpty.repeat(Math.max(0, cells - filled)))}`;
  const suffix = whole ? `${percent}%` : String(done);
  return `${bar} ${t.muted(suffix)}${label ? ` ${t.faint(label)}` : ""}`;
}

// A sparkline: eight heights of one character each, for a series small enough that a
// chart would be silly and a table would be unreadable.
export function sparkline(values, { tone = "info" } = {}) {
  const numbers = (Array.isArray(values) ? values : []).map((value) => Number(value) || 0);
  if (!numbers.length) return "";
  const low = Math.min(...numbers);
  const high = Math.max(...numbers);
  const span = high - low;
  const ramp = glyph.sparks;
  const paint = t[tone] || t.info;
  return paint(numbers
    .map((value) => ramp[span ? Math.min(ramp.length - 1, Math.floor(((value - low) / span) * (ramp.length - 1) + 0.5)) : 0])
    .join(""));
}

// A tree, from nested { label, children } nodes. Used by /context and the team view,
// and written as its own function because getting the elbows right once is enough.
export function tree(nodes, { prefix = "", tone = "text" } = {}) {
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : [];
  const paint = t[tone] || t.text;
  const lines = [];
  list.forEach((node, index) => {
    const last = index === list.length - 1;
    const elbow = last ? glyph.corner : glyph.tee;
    const label = typeof node === "string" ? node : node.label;
    const note = typeof node === "string" ? "" : node.note;
    lines.push(`${t.border(prefix + elbow + glyph.dash)} ${paint(label)}${note ? ` ${t.faint(note)}` : ""}`);
    const children = typeof node === "string" ? null : node.children;
    if (children?.length) {
      lines.push(...tree(children, { prefix: prefix + (last ? "  " : glyph.pipe + " "), tone }));
    }
  });
  return lines;
}

// A row of key/value pills, for a header or a status bar. Anything undefined is left
// out rather than drawn as an empty pair, so a caller can pass its whole state.
export function pills(pairs, { separator = ` ${glyph.dot} ` } = {}) {
  return Object.entries(pairs || {})
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${t.faint(key)} ${t.text(String(value))}`)
    .join(t.border(separator));
}

const WORDMARK = [
  " ___ _   _ ___ ___ ___    _  _   _   ___ _____ ___ _  _",
  "/ __| | | | _ \\ __| _ \\  | \\| | /_\\ / __|_   _|_ _| |/ /",
  "\\__ \\ |_| |  _/ _||   /  | .` |/ _ \\\\__ \\ | |  | || ' <",
  "|___/\\___/|_| |___|_|_\\  |_|\\_/_/ \\_\\___/ |_| |___|_|\\_\\",
];

// Just the ASCII wordmark and tagline, for the pinned-screen path: the header bar
// already carries the compact facts, so a full boxed banner would only repeat them,
// but the heading itself is worth printing once at the top of the transcript.
export function wordmark({ version = "1.0.0" } = {}) {
  out.blank();
  for (const line of WORDMARK) out.line(`  ${t.accent(line)}`);
  out.line(`  ${t.faint(`local coding agent for your own models  ${glyph.dot}  v${version}`)}`);
  out.blank();
}

// What each permission mode changes, in the few words a banner row can hold. A mode with
// nothing to say here is the default posture, where every write is shown before it lands.
const MODE_NOTE = {
  yolo: "  (no approval prompts)",
  plan: "  (read-only)",
  hack: "  (security audit — scans freely, still asks before writing)",
};

export function banner({ version = "1.0.0", model, provider, roots = [], mode = "ask", tools = 0, theme = "", numCtx = null } = {}) {
  out.blank();
  for (const line of WORDMARK) out.line(`  ${t.accent(line)}`);
  out.line(`  ${t.faint(`local coding agent for your own models  ${glyph.dot}  v${version}`)}`);
  out.blank();
  // The window can be a word as well as a number, and fmtCount of a word is NaN. Zero
  // is the Unix spelling of no limit on this setting, so it reads the same way as the
  // word does — but a window nobody passed at all is a different thing from either.
  const stated = numCtx !== null && numCtx !== undefined && numCtx !== "";
  const rows = {
    model: `${model || "(unset)"}`,
    provider: `${provider || "ollama"}`,
    context: !stated ? "(provider default)" : unlimitedWindow(numCtx) ? "unlimited" : `${fmtCount(numCtx)} tokens`,
    mode: `${mode}${MODE_NOTE[mode] || ""}`,
    tools: `${tools} available`,
    folders: roots.length ? shortPath(roots[0], { max: 56 }) : "(none)",
  };
  out.line(panel([
    keyValue(rows).replace(/^ {2}/gm, ""),
    ...roots.slice(1).map((root) => `${" ".repeat(9)}${t.text(shortPath(root, { max: 56 }))}`),
  ].join("\n"), { title: "super nastik", badge: theme ? `theme ${theme}` : "", tone: "accent" }));
  out.line(`  ${t.faint(`/help for commands ${glyph.dot} /add <folder> to attach more ${glyph.dot} Ctrl+C twice to exit`)}`);
  out.blank();
}

// The About screen. Every product that asks to be trusted with a shell should say
// plainly who wrote it, what it will not do without asking, and where its files live.
// The prose is wrapped to the frame rather than clipped by it: a sentence about trust
// that is cut off halfway is worse than no sentence at all.
export function about({ version = "1.0.0", model = "", provider = "", theme = "", paths = {}, tools = 0 } = {}) {
  const limit = termWidth();
  const inner = Math.max(24, limit - 4);
  const prose = (text) => wrapText(text, inner).map((line) => t.text(line));
  const quiet = (text) => wrapText(text, inner).map((line) => t.faint(line));
  out.blank();
  for (const line of WORDMARK) out.line(`  ${t.accent(line)}`);
  out.blank();
  out.line(panel([
    `${t.bold(t.text("Super Nastik"))} ${t.faint(`v${version}`)}`,
    "",
    ...prose("A terminal coding agent that runs against your own models: a local Ollama, or any hosted endpoint you have a key for. No telemetry, no account, and no runtime dependencies beyond Node itself."),
    "",
    ...keyValue({
      built: "Nastik AI",
      licence: "Proprietary (All Rights Reserved)",
      home: "https://github.com/nastik-ai",
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      provider: `${provider || "ollama"}${model ? ` ${glyph.dot} ${model}` : ""}`,
      theme: theme || "nastik",
      tools: `${tools} registered`,
      config: shortPath(paths.globalConfig || "", { max: 40 }) || "(none yet)",
      project: shortPath(paths.projectDir || "", { max: 40 }) || "(none)",
    }).split("\n"),
    "",
    ...quiet("Nothing that writes a file or runs a command happens without your approval, unless you have chosen a mode that says otherwise."),
  ], { title: "about", tone: "accent", limit }));
  out.blank();
}

export function notice(text) { out.line(`${t.faint(glyph.dot)} ${t.muted(text)}`); }
export function success(text) { out.line(`${t.ok(glyph.check)} ${t.text(text)}`); }
export function warn(text) { out.line(`${t.warn(glyph.warn)} ${t.text(text)}`); }
export function error(text) { out.line(`${t.err(glyph.cross)} ${t.text(text)}`); }

// ─── the activity block ─────────────────────────────────────────────────────────

// A tool call is drawn as one block: what is about to happen, what happened, and what
// came back. The detail is wrapped rather than cut, because a command line or a search
// pattern is exactly the part the reader is being asked to trust and ending it in an
// ellipsis is the one thing not to do with it. The mark takes the colour of the risk,
// which is a hint and not the announcement — the title says what the tool does, and
// anything that needs consent is still asked for out loud.
const RISK_TONE = { safe: "accent", write: "warn", exec: "plum" };
const DETAIL_ROWS = 3;    // room for a long command line, short of a wall of text
const TIMING_FLOOR = 100; // under a tenth of a second the number is noise on every read

// The detail, wrapped to the room available and capped. Whitespace is collapsed here
// because a summary is a sentence; tool *output* is data and keeps its shape.
function detailRows(text, room) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!value) return [];
  const rows = wrapText(value, Math.max(16, room));
  if (rows.length <= DETAIL_ROWS) return rows;
  const kept = rows.slice(0, DETAIL_ROWS);
  kept[DETAIL_ROWS - 1] += glyph.ellipsis;
  return kept;
}

// Clip to a display width without collapsing whitespace, so the indentation of a line
// of source survives being shown. Tabs are widened first: left as they are they measure
// as one column and print as eight, which is what makes a block look ragged.
function clipLine(line, max) {
  const value = String(line ?? "").replace(/\t/g, "  ").replace(/\r/g, "");
  if (width(value) <= max) return value;
  return `${value.slice(0, Math.max(1, max - 1))}${glyph.ellipsis}`;
}

export function toolStart(title, detail = "", { risk = "safe", step = 0, of = 0 } = {}) {
  if (watched({ kind: "start", title: String(title ?? ""), detail: String(detail ?? ""), risk, step, of })) return;
  const mark = (t[RISK_TONE[risk]] || t.accent)(glyph.bullet);
  // Where a call sits in a parallel batch. Shown only when there is a batch, so an
  // ordinary single call is not decorated with "1/1".
  const counter = of > 1 ? `${t.faint(`${step}/${of}`)} ` : "";
  const head = `${mark} ${counter}${t.bold(t.text(title))}`;
  const rows = detailRows(detail, termWidth() - width(head) - 4);
  out.line(rows.length ? `${head}  ${t.muted(rows[0])}` : head);
  for (const row of rows.slice(1)) out.line(`  ${t.border(glyph.pipe)} ${t.muted(row)}`);
}

export function toolResult({ ok = true, detail = "", error: failure = "", ms = 0 } = {}) {
  if (watched({ kind: "result", ok: ok !== false, detail: String(detail ?? ""), error: String(failure ?? ""), ms: Number(ms) || 0 })) return;
  const mark = ok ? t.ok(glyph.check) : t.err(glyph.cross);
  const paint = ok ? t.muted : t.err;
  const timing = Number(ms) >= TIMING_FLOOR ? `  ${t.faint(fmtDuration(ms))}` : "";
  const text = (ok ? detail : failure || detail) || (ok ? "done" : "failed");
  const rows = detailRows(text, termWidth() - 6 - width(timing));
  out.line(`  ${mark} ${paint(rows[0] || "")}${timing}`);
  for (const row of rows.slice(1)) out.line(`    ${paint(row)}`);
}

// What a tool sent back, in a gutter of its own. A block longer than the allowance is
// shown head and tail rather than head alone: the end of a build log is where the
// failure is, and the middle is rarely what anyone was looking for. `lang` turns on
// syntax colouring, which is what makes a file read look like source rather than text.
export function toolOutput(text, { maxLines = 12, indent = 2, lang = "" } = {}) {
  const body = String(text ?? "").replace(/\s+$/, "");
  const lines = body.split("\n");
  if (!lines.length || (lines.length === 1 && !lines[0])) return;
  // Checked after the empty case, so a front end is never handed a block with nothing in it,
  // and handed the whole body rather than the elided one: folding is the window's decision.
  if (watched({ kind: "output", text: body, lang: String(lang || ""), maxLines })) return;
  const limit = Math.max(8, termWidth() - indent - 3);
  const gutter = `${" ".repeat(indent)}${t.border(glyph.block)} `;
  const language = lang ? resolveLanguage(lang) : "";
  const state = language ? { inBlock: false, close: "" } : null;
  const paint = (line) => {
    const clipped = clipLine(line, limit);
    return language ? highlightLine(clipped, language, state) : t.faint(clipped);
  };

  // A block barely over the allowance is shown whole: spending a marker row to hide one
  // row is not a saving, and "1 more line" is a worse thing to read than the line itself.
  if (lines.length <= maxLines + 1) {
    for (const line of lines) out.line(`${gutter}${paint(line)}`);
    return;
  }

  const tailRows = Math.min(2, Math.max(0, maxLines - 2));
  const head = lines.slice(0, Math.max(1, maxLines - tailRows));
  const tail = tailRows ? lines.slice(-tailRows) : [];
  const hidden = Math.max(0, lines.length - head.length - tail.length);

  for (const line of head) out.line(`${gutter}${paint(line)}`);
  if (hidden > 0) {
    const size = fmtBytes(Buffer.byteLength(body, "utf8"));
    out.line(`${gutter}${t.faint(`${glyph.ellipsis} ${fmtCount(hidden)} more line${hidden === 1 ? "" : "s"} (${size} in all)`)}`);
  }
  for (const line of tail) out.line(`${gutter}${paint(line)}`);
}

// ─── fitting a bar to the window ────────────────────────────────────────────────

// A status bar is a list of things worth knowing, and a narrow terminal cannot hold
// all of them. Rather than cut the row in half — which reliably truncates the segment
// on the end, whatever it happens to be — each segment carries how much it is worth,
// and the cheapest are dropped until the rest fits. So an 80-column window keeps the
// mode and the context figure, and only a wide one also shows the token rate.
// Segments are `{ text, weight }`; anything empty is left out before fitting.
export function fitBar(segments, room, { separator = "  " } = {}) {
  const kept = (Array.isArray(segments) ? segments : [])
    .filter((segment) => segment && String(segment.text ?? "").trim() !== "")
    .map((segment, index) => ({ text: String(segment.text), weight: Number(segment.weight) || 0, index }));
  const total = (list) => list.reduce((sum, item) => sum + width(item.text), 0) + Math.max(0, list.length - 1) * width(separator);
  const limit = Math.max(0, Number(room) || 0);
  while (kept.length > 1 && total(kept) > limit) {
    // The cheapest goes first; among equals, the one furthest right, because a bar is
    // read left to right and the left end is where the important things were put.
    let worst = 0;
    for (let index = 1; index < kept.length; index += 1) {
      if (kept[index].weight <= kept[worst].weight) worst = index;
    }
    kept.splice(worst, 1);
  }
  return kept.map((item) => item.text).join(separator);
}

export function spinner(label = "thinking") {
  const interactive = Boolean(process.stdout.isTTY) && colorLevel > 0;
  let text = label;
  let frame = 0;
  let timer = null;
  let stopped = false;

  const clear = () => { if (interactive) out.transient(`${CSI}2K\r`); };
  const draw = () => {
    clear();
    out.transient(`${t.accent(glyph.spinner[frame % glyph.spinner.length])} ${t.muted(text)}`);
    frame += 1;
  };

  if (interactive) {
    out.transient(`${CSI}?25l`);
    draw();
    timer = setInterval(draw, 90);
    if (timer.unref) timer.unref();
  } else {
    out.line(`${t.faint(glyph.dot)} ${t.muted(text)}`);
  }

  const finish = (line, colour) => {
    if (stopped) return;
    stopped = true;
    if (timer) clearInterval(timer);
    if (interactive) { clear(); out.transient(`${CSI}?25h`); }
    if (line) out.line(colour ? colour(line) : line);
  };

  return {
    update(next) { text = next || text; if (interactive && !stopped) draw(); },
    succeed(line) { finish(line ? `${t.ok(glyph.check)} ${t.text(line)}` : ""); },
    fail(line) { finish(line ? `${t.err(glyph.cross)} ${t.text(line)}` : ""); },
    stop(line = "") { finish(line); },
    get stopped() { return stopped; },
  };
}

function inline(text) {
  let value = String(text ?? "");
  value = value.replace(/`([^`]+)`/g, (_, code) => t.code(code));
  value = value.replace(/\*\*([^*]+)\*\*/g, (_, body) => t.bold(t.text(body)));
  value = value.replace(/(^|[\s(])\*([^*\n]+)\*/g, (_, lead, body) => `${lead}${t.italic(body)}`);
  value = value.replace(/~~([^~]+)~~/g, (_, body) => t.strike(body));
  value = value.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => `${t.accent(label)} ${t.faint(`(${url})`)}`);
  return value;
}

function createLineRenderer({ limit = termWidth(), suppressFences = [] } = {}) {
  let inFence = false;
  let suppressed = false;
  let blanks = 0;
  let started = false;
  let fenceLanguage = "text";
  let fenceState = null;
  let fenceRow = 0;

  return function renderLine(rawLine) {
    const line = String(rawLine ?? "").replace(/\s+$/, "");
    const fence = line.match(/^\s*```+\s*([\w+-]*)/);
    if (fence) {
      if (inFence) {
        const wasSuppressed = suppressed;
        inFence = false;
        suppressed = false;
        fenceState = null;
        return wasSuppressed ? [] : [t.border(`${glyph.bottomLeft}${glyph.dash.repeat(Math.min(limit, 24) - 1)}`)];
      }
      inFence = true;
      const language = (fence[1] || "").toLowerCase();
      suppressed = suppressFences.includes(language);
      if (suppressed) return [];
      started = true;
      fenceLanguage = resolveLanguage(language);
      fenceState = { inBlock: false, close: "" };
      fenceRow = 0;
      const label = language || fenceLanguage;
      const bar = glyph.dash.repeat(Math.max(0, Math.min(limit, 30) - width(label) - 4));
      return [t.border(`${glyph.topLeft}${glyph.dash} ${t.faint(label)} ${bar}`)];
    }
    if (inFence) {
      if (suppressed) return [];
      started = true;
      fenceRow += 1;
      // A gutter number turns "the error is on line 12" into something the reader can
      // act on without counting rows by hand.
      const gutter = t.faint(String(fenceRow).padStart(3));
      const body = colorLevel ? highlightLine(line, fenceLanguage, fenceState) : line;
      return [`${t.border(glyph.pipe)}${gutter} ${body}`];
    }
    if (!line.trim()) {
      blanks += 1;
      return started && blanks === 1 ? [""] : [];
    }
    blanks = 0;
    started = true;
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const body = inline(heading[2]);
      if (heading[1].length === 1) return ["", t.headline(stripAnsi(heading[2]))];
      if (heading[1].length === 2) return ["", t.bold(t.accent(stripAnsi(heading[2])))];
      return [t.bold(body)];
    }
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) return [rule("", Math.min(limit, 40))];
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) return [`${t.border(glyph.pipe)} ${t.faint(inline(quote[1]))}`];
    const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (bullet) {
      const indent = " ".repeat(Math.min(8, bullet[1].length));
      const body = wrapText(bullet[2], limit - indent.length - 2);
      return body.map((part, index) => (index === 0
        ? `${indent}${t.accent(glyph.bullet)} ${inline(part)}`
        : `${indent}  ${inline(part)}`));
    }
    const ordered = line.match(/^(\s*)(\d+[.)])\s+(.*)$/);
    if (ordered) {
      const indent = " ".repeat(Math.min(8, ordered[1].length));
      const body = wrapText(ordered[3], limit - indent.length - ordered[2].length - 1);
      return body.map((part, index) => (index === 0
        ? `${indent}${t.accent(ordered[2])} ${inline(part)}`
        : `${indent}${" ".repeat(ordered[2].length + 1)}${inline(part)}`));
    }
    return wrapText(line.trim(), limit).map((part) => t.text(inline(part)));
  };
}

export function markdown(text, { limit = termWidth() } = {}) {
  const render = createLineRenderer({ limit });
  return String(text ?? "").split("\n").flatMap((line) => render(line)).join("\n");
}

export function streamRenderer({ limit = termWidth(), suppressFences = [] } = {}) {
  const render = createLineRenderer({ limit, suppressFences });
  let buffer = "";
  let raw = "";
  let opened = false;
  const emit = (lines) => {
    for (const line of lines) {
      if (!opened && !line.trim()) continue;
      if (!opened) { out.blank(); opened = true; }
      out.line(line);
    }
  };
  return {
    write(chunk) {
      raw += String(chunk ?? "");
      buffer += String(chunk ?? "");
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) emit(render(line));
    },
    end() {
      if (buffer) { emit(render(buffer)); buffer = ""; }
      return raw;
    },
    get text() { return raw + buffer; },
    get opened() { return opened; },
  };
}

export function thinkingRenderer({ limit = termWidth() } = {}) {
  let buffer = "";
  let labelled = false;
  let lines = 0;
  let chars = 0;
  const flush = (line) => {
    if (!line.trim()) return;
    if (!labelled) { out.line(`  ${t.faint(`${glyph.dot} thinking`)}`); labelled = true; }
    for (const part of wrapText(line, limit - 4)) out.line(`    ${t.dim(t.italic(part))}`);
    lines += 1;
    chars += line.length;
  };
  return {
    write(chunk) {
      buffer += String(chunk ?? "");
      const parts = buffer.split("\n");
      buffer = parts.pop() || "";
      parts.forEach(flush);
    },
    // A closing rule turns a wall of dim text into a labelled block with a clear end,
    // so the answer that follows never reads as more reasoning. Silent when the model
    // exposed nothing, so an empty block leaves no trace.
    end() {
      if (buffer) { flush(buffer); buffer = ""; }
      if (labelled) out.line(`  ${t.faint(`${glyph.dot} thought for ${lines} line${lines === 1 ? "" : "s"} (${fmtCount(chars)} chars)`)}`);
    },
  };
}

export function renderDiff(oldText, newText, { path: label = "", context = 3, maxLines = 60, limit = termWidth() } = {}) {
  const diff = diffLines(oldText, newText);
  const stats = diffStats(diff);
  const groups = hunks(diff, context);
  const lines = [];
  const header = `${t.accent2(label || "diff")}  ${t.ok(`+${stats.added}`)} ${t.err(`-${stats.removed}`)}`;
  lines.push(header);
  if (!groups.length) {
    lines.push(t.faint("  (no changes)"));
    return lines.join("\n");
  }
  let count = 0;
  let clipped = 0;
  for (const group of groups) {
    if (count >= maxLines) { clipped += group.lines.length; continue; }
    lines.push(t.faint(`  @@ -${group.oldStart},${group.oldCount} +${group.newStart},${group.newCount} @@`));
    for (const entry of group.lines) {
      if (count >= maxLines) { clipped += 1; continue; }
      const number = String(entry.type === "del" ? entry.oldLine : entry.newLine ?? "").padStart(5);
      const body = truncateHard(entry.text, limit - 10);
      if (entry.type === "add") lines.push(`${t.faint(number)} ${t.addLine(`+ ${body}`)}`);
      else if (entry.type === "del") lines.push(`${t.faint(number)} ${t.delLine(`- ${body}`)}`);
      else lines.push(`${t.faint(number)}   ${t.faint(body)}`);
      count += 1;
    }
  }
  if (clipped) lines.push(t.faint(`  ${glyph.ellipsis} diff truncated (${clipped} more lines)`));
  return lines.join("\n");
}

function truncateHard(text, max) {
  const value = String(text ?? "").replace(/\t/g, "  ");
  return value.length > max ? `${value.slice(0, Math.max(1, max - 1))}${glyph.ellipsis}` : value;
}

export function commandHelp(groups) {
  const lines = [];
  for (const group of groups || []) {
    lines.push("", `  ${t.accent2(group.title)}`);
    const nameWidth = Math.max(...group.items.map((item) => width(item.name)));
    for (const item of group.items) {
      lines.push(`    ${t.text(item.name.padEnd(nameWidth))}  ${t.muted(item.hint)}`);
    }
  }
  return lines.join("\n");
}

export function promptPrefix({ mode = "ask", busy = false, draft = 0 } = {}) {
  const tag = mode && mode !== "ask" ? `${t.tag(mode)} ` : "";
  // A held draft numbers the line being typed, so it is plain that Enter sends more
  // than the one row on screen.
  const held = Number(draft) > 0 ? t.muted(String(Number(draft) + 1)) : "";
  return `${tag}${held}${busy ? t.faint(glyph.arrow) : t.accent(glyph.arrow)} `;
}

// The moving part of a choice prompt: one row per option, the current one marked.
// Every row clears itself first and ends in a newline, so the caller can rewrite the
// whole block in place by moving the cursor back up. Pure, so a test can read it
// without a terminal.
export function choiceFrame(options, index = 0) {
  return (options || []).map((option, position) => {
    const active = position === index;
    const mark = active ? t.accent(glyph.arrow) : " ";
    const label = active ? t.bold(t.text(option.label)) : t.muted(option.label);
    const hint = option.hint ? `  ${t.faint(option.hint)}` : "";
    const key = option.key ? `  ${t.faint(`[${option.key}]`)}` : "";
    return `${CSI}2K  ${mark} ${label}${key}${hint}\n`;
  }).join("");
}

export function heading(text) {
  out.blank();
  out.line(`  ${t.headline(text)}`);
}

const METER_COLOUR = (percent) => (percent >= 90 ? t.err : percent >= 70 ? t.warn : t.ok);

// A proportional bar for one slice of the window, so the reader can see at a glance
// whether the cost is the system prompt, the conversation, or a pile of tool output.
function meterRow(label, tokens, window, widthCells) {
  const share = window > 0 ? tokens / window : 0;
  const filled = Math.min(widthCells, Math.max(tokens > 0 ? 1 : 0, Math.round(share * widthCells)));
  const bar = `${glyph.barFull.repeat(filled)}${glyph.barEmpty.repeat(Math.max(0, widthCells - filled))}`;
  const percent = Math.round(share * 100);
  return `    ${t.muted(label.padEnd(10))} ${t.accent2(bar)} ${t.text(String(tokens).padStart(6))} ${t.faint(`${String(percent).padStart(3)}%`)}`;
}

// The body of /context and the numbers behind the status line.
export function contextMeter(report, stats = null) {
  if (!report) return "    (nothing measured yet)";
  const cells = Math.max(12, Math.min(30, termWidth() - 40));
  const lines = [];
  // An unlimited window has no percentage and no free space to draw, because there is
  // no denominator. Printing 0% of Infinity, or a bar with every cell empty, would be a
  // picture of a limit that is not there — so the same numbers are told as a list.
  if (report.unlimited) {
    lines.push(`    ${t.muted("window".padEnd(10))} ${t.ok("unlimited")} ${t.faint("- the whole transcript is sent, and nothing is trimmed to fit")}`);
    lines.push(`    ${t.muted("in use".padEnd(10))} ${t.text(`${report.used} tokens`)} across ${report.messages} message${report.messages === 1 ? "" : "s"}`);
    lines.push("");
    const widest = Math.max(report.parts.system, report.parts.schemas, report.parts.user, report.parts.assistant, report.parts.tools, 1);
    lines.push(meterRow("system", report.parts.system, widest, cells));
    if (report.parts.schemas) lines.push(meterRow("schemas", report.parts.schemas, widest, cells));
    lines.push(meterRow("you", report.parts.user, widest, cells));
    lines.push(meterRow("model", report.parts.assistant, widest, cells));
    lines.push(meterRow("tools", report.parts.tools, widest, cells));
    lines.push("");
    lines.push(`    ${t.muted("The bars are drawn against the largest slice, not against a window.")} ${t.faint("/set numCtx 128k puts a ceiling back.")}`);
    return lines.join("\n");
  }
  const percent = report.percent || 0;
  const colour = METER_COLOUR(percent);
  lines.push(`    ${t.muted("window".padEnd(10))} ${t.text(String(report.window))} tokens, ${t.text(String(report.reply))} reserved for the reply, ${t.text(String(report.usable))} usable`);
  lines.push(`    ${t.muted("in use".padEnd(10))} ${colour(`${report.used} tokens (${percent}% of the window)`)} across ${report.messages} message${report.messages === 1 ? "" : "s"}`);
  lines.push("");
  lines.push(meterRow("system", report.parts.system, report.window, cells));
  if (report.parts.schemas) lines.push(meterRow("schemas", report.parts.schemas, report.window, cells));
  lines.push(meterRow("you", report.parts.user, report.window, cells));
  lines.push(meterRow("model", report.parts.assistant, report.window, cells));
  lines.push(meterRow("tools", report.parts.tools, report.window, cells));
  lines.push(meterRow("free", Math.max(0, report.window - report.used), report.window, cells));
  if (stats?.saved > 0) {
    lines.push("");
    lines.push(`    ${t.muted("last turn".padEnd(10))} ${t.ok(`saved about ${stats.saved} tokens`)} ${t.faint(`(${(stats.notes || []).join(", ") || "no trimming needed"})`)}`);
  }
  lines.push("");
  lines.push(percent >= 85
    ? `    ${t.warn("The window is nearly full.")} ${t.muted("/compact summarises the conversation, /clear starts fresh, /lean on offers fewer tools.")}`
    : `    ${t.muted("Trimming is automatic. /lean on offers fewer tools, /compact summarises the conversation.")}`);
  return lines.join("\n");
}

// One short line for the status bar: "42% . 6.8k/16k".
export function contextBadge(report) {
  if (!report) return "";
  // With no window there is no fraction to report, only a running total. The bar says
  // what is true rather than dividing by Infinity and settling on a confident 0%.
  if (report.unlimited) return t.ok(`${fmtCount(report.used)} ${glyph.dot} unlimited`);
  const percent = report.percent || 0;
  return METER_COLOUR(percent)(`${percent}% ${glyph.dot} ${fmtCount(report.used)}/${fmtCount(report.window)}`);
}

export default {
  out, termWidth, banner, about, wordmark, box, panel, rule, keyValue, table, notice, success, warn, error,
  toolStart, toolResult, toolOutput, spinner, markdown, streamRenderer, thinkingRenderer,
  renderDiff, commandHelp, promptPrefix, shortPath, fmtBytes, fmtCount, fmtDuration,
  truncate, wrapText, heading, contextMeter, contextBadge, choiceFrame,
  progress, sparkline, tree, pills, fitBar,
};
