// Screen: a pinned header and a live status bar drawn around the transcript.
// The transcript itself keeps scrolling normally inside a DEC scroll region, so the
// terminal's own scrollback still works and nothing here is needed for the CLI to run.
// On anything that is not a real terminal — a pipe, a dumb TERM, a tiny window —
// every method is a no-op and the plain renderer is used instead.
import { t, glyph, width, stripAnsi } from "./theme.js";

const CSI = "\u001b[";
const SAVE_CURSOR = "\u001b7";
const RESTORE_CURSOR = "\u001b8";
const HIDE_CURSOR = `${CSI}?25l`;
const SHOW_CURSOR = `${CSI}?25h`;
const CLEAR_LINE = `${CSI}2K`;
const CLEAR_SCREEN = `${CSI}2J${CSI}H`;
const RESET_REGION = `${CSI}r`;
// Report the wheel (and only the wheel, in practice) as SGR mouse events, so a scroll
// gesture can drive the in-app reading mode. Turned off again on the way out so the
// terminal's own selection and native wheel come straight back.
const MOUSE_ON = `${CSI}?1000h${CSI}?1006h`;
const MOUSE_OFF = `${CSI}?1006l${CSI}?1000l`;

// Two layouts, chosen from the height of the window. A roomy terminal gets a rule
// under the header and above the status bar, which is what makes the chrome read as
// chrome. A short one cannot spare the rows: four of twenty is a fifth of the window
// spent on furniture, so the rules go and the two remaining rows fill their empty
// middle with a dash run instead — still unmistakably a bar, at half the cost.
const FULL_HEADER_ROWS = 2; // one line of facts, one rule
const FULL_STATUS_ROWS = 2; // one rule, one line of live numbers
const COMPACT_ROWS = 20;    // below this many rows the rules are dropped
const MIN_TRANSCRIPT = 3;   // rows the conversation always keeps, panel or not
const MIN_ROWS = 1 + 1 + 6; // the compact chrome plus something worth scrolling
const MIN_COLUMNS = 40;

// Fit "left … right" to the terminal width, with the right side winning when
// there is not room for both. Written against display width, so colour codes
// and wide characters do not push the line over. `fill` is what goes in the gap:
// spaces in the roomy layout, a dash run in the compact one, where the gap is the
// only thing left to tell the eye that this row is not part of the conversation.
function shoulders(left, right, columns, { fill = " ", paint = null } = {}) {
  const gap = 2;
  let head = String(left ?? "");
  const tail = String(right ?? "");
  const tailWidth = width(tail);
  let available = columns - tailWidth - gap;
  if (available < 8) {
    // No room for both: keep the numbers, drop the label.
    return tailWidth <= columns ? " ".repeat(columns - tailWidth) + tail : stripAnsi(tail).slice(0, columns);
  }
  if (width(head) > available) {
    // Cut on the plain text, then reapply nothing: callers pass already-styled
    // segments, so a cut is only ever made on a segment we built ourselves.
    head = `${stripAnsi(head).slice(0, Math.max(1, available - 1))}${glyph.ellipsis}`;
  }
  const room = Math.max(gap, columns - width(head) - tailWidth);
  const filler = fill === " " ? " ".repeat(room) : ` ${(paint || ((x) => x))(fill.repeat(Math.max(0, room - 2)))} `;
  return `${head}${filler}${tail}`;
}


export function createScreen({ stdout = process.stdout, config = {} } = {}) {
  let wanted = config.screen !== false;
  const dumb = !stdout.isTTY || /^(dumb|unknown)$/i.test(process.env.TERM || "") || process.env.NO_SCREEN === "1";
  const mouseWanted = config.mouse !== false;
  let enabled = Boolean(wanted && !dumb);
  let started = false;
  let header = { left: "", right: "" };
  let status = { left: "", right: "" };
  let panel = []; // optional pinned rows between the header and the transcript
  let onResize = null;
  let exitHook = null;

  const rows = () => Math.max(MIN_ROWS, stdout.rows || 24);
  const columns = () => Math.max(MIN_COLUMNS, stdout.columns || 80);
  const fits = () => (stdout.rows || 24) >= MIN_ROWS && (stdout.columns || 80) >= MIN_COLUMNS;

  // The chrome gives up its rows before the conversation does. In a window shorter than
  // COMPACT_ROWS the two rules go, which hands the transcript two rows back — on a
  // twelve-row terminal that is a sixth of the window, and the difference between
  // reading a reply and reading a sliver of one.
  const compact = () => (stdout.rows || 24) < COMPACT_ROWS;
  const headerRows = () => (compact() ? 1 : FULL_HEADER_ROWS);
  const statusRows = () => (compact() ? 1 : FULL_STATUS_ROWS);

  // How many panel rows actually fit. The transcript keeps at least MIN_TRANSCRIPT
  // rows to itself, so a long checklist can never squeeze the conversation off screen.
  const panelHeight = () => {
    const room = rows() - headerRows() - statusRows() - MIN_TRANSCRIPT;
    return Math.max(0, Math.min(panel.length, room));
  };

  // Clip a pre-styled segment to a display width, dropping the styling only on the
  // cut — the same compromise shoulders() makes, and only ever on rows we built.
  const clip = (text, max) => {
    const value = String(text ?? "");
    if (width(value) <= max) return value;
    return `${stripAnsi(value).slice(0, Math.max(1, max - 1))}${glyph.ellipsis}`;
  };

  const write = (text) => { if (started) stdout.write(text); };

  // Why there is no chrome, in words a user can act on. What the terminal cannot do
  // is reported before what the user chose, so "--no-screen" never hides the fact
  // that this output could not carry a header anyway.
  const unavailable = () => {
    if (!stdout.isTTY) return "the output is not a terminal";
    if (process.env.NO_SCREEN === "1") return "turned off by NO_SCREEN";
    if (/^(dumb|unknown)$/i.test(process.env.TERM || "")) return `this terminal reports itself as ${process.env.TERM}`;
    if (!fits()) return `the window is too small (${MIN_COLUMNS} columns and ${MIN_ROWS} rows are needed)`;
    if (!wanted) return "turned off with --no-screen";
    return "";
  };

  // Paint one row outside the scroll region, leaving the cursor where it was.
  function paint(row, text) {
    write(`${SAVE_CURSOR}${CSI}${row};1H${CLEAR_LINE}${text}${RESTORE_CURSOR}`);
  }

  // The last thing actually painted on each row. A status bar that ticks several
  // times a second would otherwise rewrite identical bytes forever, which shows up
  // as flicker on slower terminals and as noise in a recorded session.
  let painted = { header: "", status: "", panel: "" };

  function drawHeader(force = false) {
    if (!started) return;
    const short = compact();
    const inner = columns() - 2;
    // In the compact layout the gap between the shoulders carries the rule's job: the
    // row has to look like a border even though it is the only row there is.
    const line = `  ${shoulders(header.left, header.right, inner, short ? { fill: glyph.dash, paint: t.border } : {})}`;
    const key = `${columns()}|${short}|${line}`;
    if (!force && painted.header === key) return;
    painted.header = key;
    paint(1, line);
    if (!short) paint(2, t.border(glyph.dash.repeat(columns())));
  }

  function drawStatus(force = false) {
    if (!started) return;
    const short = compact();
    const bottom = rows();
    const inner = columns() - 2;
    const line = `  ${shoulders(status.left, status.right, inner, short ? { fill: glyph.dash, paint: t.border } : {})}`;
    const key = `${bottom}|${columns()}|${short}|${line}`;
    if (!force && painted.status === key) return;
    painted.status = key;
    if (!short) paint(bottom - 1, t.border(glyph.dash.repeat(columns())));
    paint(bottom, line);
  }

  // The pinned checklist, when there is one. Drawn on the rows just under the header
  // rule and above the transcript's scroll region, so it stays put while the
  // conversation scrolls beneath it. Empty when there is no plan, which is the common
  // case, so an ordinary session pays nothing for it.
  function drawPanel(force = false) {
    if (!started) return;
    const height = panelHeight();
    const inner = columns() - 2;
    const shown = panel.slice(0, height);
    const key = `${columns()}|${height}|${shown.join("\n")}`;
    if (!force && painted.panel === key) return;
    painted.panel = key;
    for (let index = 0; index < height; index += 1) {
      paint(headerRows() + 1 + index, `  ${clip(shown[index], inner)}`);
    }
  }

  // The transcript scrolls between the header (plus any panel) and the status bar;
  // all of the chrome lives outside it.
  function applyRegion() {
    if (!started) return;
    const top = headerRows() + panelHeight() + 1;
    const bottom = rows() - statusRows();
    stdout.write(`${CSI}${top};${bottom}r`);
  }

  function parkCursor() {
    if (!started) return;
    stdout.write(`${CSI}${rows() - statusRows()};1H`);
  }

  return {
    get enabled() { return enabled && started; },
    get available() { return enabled && fits(); },
    get rows() { return Math.max(1, rows() - headerRows() - panelHeight() - statusRows()); },
    // Whether this terminal could draw the chrome at all, regardless of what the
    // user asked for. `available` is that, plus having asked for it.
    get capable() { return Boolean(!dumb && fits()); },
    // The layout in force, for anything that has to reason about it: the status bar
    // shortens its own segments in the compact one, and the tests read it rather than
    // hard-coding a row count that a later change would silently invalidate.
    get chrome() { return { compact: compact(), header: headerRows(), status: statusRows(), panel: panelHeight() }; },
    // Empty when the chrome could run. Otherwise the reason, phrased so the user
    // can tell "you turned it off" apart from "this terminal cannot do it".
    get reason() { return unavailable(); },

    start() {
      if (!enabled || started || !fits()) { enabled = enabled && fits(); return false; }
      started = true;
      painted = { header: "", status: "", panel: "" };
      stdout.write(`${HIDE_CURSOR}${CLEAR_SCREEN}`);
      applyRegion();
      parkCursor();
      drawHeader();
      drawPanel();
      drawStatus();
      if (mouseWanted) stdout.write(MOUSE_ON);
      stdout.write(SHOW_CURSOR);
      exitHook = () => { try { this.stop(); } catch { /* leaving anyway */ } };
      process.once("exit", exitHook);
      onResize = () => { applyRegion(); drawHeader(true); drawPanel(true); drawStatus(true); };
      stdout.on("resize", onResize);
      return true;
    },

    stop() {
      if (!started) return;
      started = false;
      if (onResize) { stdout.off("resize", onResize); onResize = null; }
      if (exitHook) { process.off("exit", exitHook); exitHook = null; }
      // Give the region back, wipe the chrome, and leave the cursor on a fresh line.
      // Only the rows the chrome actually owns are wiped: in the compact layout the row
      // above the status bar belongs to the conversation, and erasing it would take a
      // line of the reply away on the way out.
      if (mouseWanted) stdout.write(MOUSE_OFF);
      let wipe = `${RESET_REGION}${SAVE_CURSOR}`;
      for (let row = rows() - statusRows() + 1; row <= rows(); row += 1) wipe += `${CSI}${row};1H${CLEAR_LINE}`;
      stdout.write(`${wipe}${RESTORE_CURSOR}${SHOW_CURSOR}`);
    },

    // A session started with --no-screen can still ask for the chrome later; only a
    // terminal that genuinely cannot draw it stays refused.
    enable() {
      wanted = true;
      enabled = Boolean(!dumb && fits());
      return enabled;
    },

    setHeader(parts) {
      header = { ...header, ...parts };
      drawHeader();
    },

    setStatus(parts) {
      status = { ...status, ...parts };
      drawStatus();
    },

    // Replace the pinned checklist. Rows are pre-styled strings; an empty list takes
    // the panel away. Returns true when the panel's height changed, because that moves
    // the scroll region and the caller has to repaint the transcript underneath it.
    setPanel(lines = []) {
      const next = (Array.isArray(lines) ? lines : []).map((line) => String(line ?? ""));
      const before = panelHeight();
      panel = next;
      const after = panelHeight();
      if (!started) return false;
      if (after !== before) {
        applyRegion();
        drawPanel(true);
        parkCursor();
        return true;
      }
      drawPanel();
      return false;
    },

    // Repaint the transcript area from a list of rows. This is what makes in-app
    // scrolling possible: while the view is held above the live tail, the region is
    // ours to draw rather than something the terminal appends to. Rows shorter than
    // the region are padded, so no stale line survives underneath.
    paintRegion(lines = []) {
      if (!started) return false;
      const height = Math.max(1, rows() - headerRows() - panelHeight() - statusRows());
      const top = headerRows() + panelHeight() + 1;
      let frame = HIDE_CURSOR;
      for (let index = 0; index < height; index += 1) {
        frame += `${CSI}${top + index};1H${CLEAR_LINE}${lines[index] ?? ""}`;
      }
      // Leave the cursor on the last row of the region, where readline expects it.
      frame += `${CSI}${top + height - 1};1H${SHOW_CURSOR}`;
      stdout.write(frame);
      return true;
    },

    // Geometry the scrollback needs to decide how much to show and how far a page
    // travels. Reported even when the chrome is off, so a caller can still reason
    // about the window it has.
    get viewport() { return Math.max(1, rows() - headerRows() - panelHeight() - statusRows()); },
    get regionTop() { return headerRows() + panelHeight() + 1; },
    get columns() { return columns(); },

    // Wipe everything and put the chrome back. What Ctrl+L means when there is a
    // header: the transcript area is left empty for the caller to repaint from the
    // scrollback, so a clear does not throw the session's history away.
    clear() {
      if (!started) return false;
      stdout.write(`${HIDE_CURSOR}${CLEAR_SCREEN}`);
      applyRegion();
      drawHeader(true);
      drawPanel(true);
      drawStatus(true);
      parkCursor();
      stdout.write(SHOW_CURSOR);
      return true;
    },

    refresh() { applyRegion(); drawHeader(true); drawPanel(true); drawStatus(true); },
  };
}

export default { createScreen };
