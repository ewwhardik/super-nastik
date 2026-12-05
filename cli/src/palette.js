// Palette: one list, filtered as you type. Ctrl+K opens it over the commands, and the same
// widget is what /model, /skills, /sessions and @path use for their own lists, so there is one
// set of keys to learn and one thing to look at.
//
// Everything here is a pure function of state and a keystroke: the picker holds a query, a list
// and a cursor, and hands back rows of text. It never writes to a terminal and never reads one,
// which is why it can be tested without a pty — the REPL paints the rows into the region the
// viewer uses and gives the keyboard back when the picker says it is finished.
import { t, glyph, width, stripAnsi } from "./theme.js";

export const DEFAULT_ROWS = 8;
export const MIN_ROWS = 3;
export const MAX_ROWS = 16;
export const MAX_TEXT = 160;   // the longest candidate worth scoring, in characters
export const MAX_QUERY = 48;
export const MAX_SHOWN = 200;  // how much of a long list is ranked at all

// What a match is worth. A character that carried on from the last one, or that starts a word,
// is what a person is actually aiming at when they type "sk" for "skills" or "ru" for "run.js",
// so those are the two bonuses that matter.
export const SCORE_MATCH = 10;
export const SCORE_RUN = 8;
export const SCORE_START = 12;
export const SCORE_BOUNDARY = 9;
export const SCORE_CAMEL = 7;
export const PENALTY_SKIP = 1;
export const PENALTY_HINT = 30;
const BOUNDARY = /[\s/\\\-_.:@[\]()]/;
const NEG = -Infinity;

const text = (value) => String(value ?? "");
const collapse = (value) => text(value).replace(/\s+/g, " ").trim();
const clampRows = (value) => Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor(Number(value)) || DEFAULT_ROWS));

// Why this position is worth more than the one before it: the first character of a candidate,
// the first of a word, or the capital that starts a word in camelCase.
function bonusAt(raw, index) {
  if (index === 0) return SCORE_START;
  const before = raw[index - 1];
  if (BOUNDARY.test(before)) return SCORE_BOUNDARY;
  if (/[a-z0-9]/.test(before) && /[A-Z]/.test(raw[index])) return SCORE_CAMEL;
  return 0;
}

// One term against one candidate. Returns the score and which characters matched, so the rows
// can underline the reason a line is in the list, or null when the term is not in there at all.
// The walk is linear in the candidate: at each column the best way of reaching it is either the
// character immediately before (a run) or the best of everything further back, less one point
// per character stepped over, and that best is carried forward rather than searched for again.
export function fuzzyMatch(query, candidate) {
  const needle = collapse(query).toLowerCase();
  const raw = text(candidate).slice(0, MAX_TEXT);
  if (!needle) return { score: 0, positions: [] };
  const hay = raw.toLowerCase();
  if (!hay || needle.length > hay.length) return null;

  const rows = needle.length;
  const cols = hay.length;
  const trail = [];
  let previous = new Array(cols).fill(NEG);

  for (let i = 0; i < rows; i += 1) {
    const current = new Array(cols).fill(NEG);
    const parent = new Array(cols).fill(-1);
    let carried = NEG;      // best previous row, with the skip penalty already folded in
    let carriedFrom = -1;
    for (let j = i; j < cols; j += 1) {
      if (i > 0 && previous[j - 1] !== NEG) {
        const value = previous[j - 1] + j * PENALTY_SKIP;
        if (value > carried) { carried = value; carriedFrom = j - 1; }
      }
      if (needle[i] !== hay[j]) continue;
      const here = SCORE_MATCH + bonusAt(raw, j);
      if (i === 0) {
        current[j] = here - j * PENALTY_SKIP;
        continue;
      }
      if (carried === NEG) continue;
      let score = carried - j * PENALTY_SKIP + here;
      let from = carriedFrom;
      if (previous[j - 1] !== NEG) {
        const run = previous[j - 1] + here + SCORE_RUN;
        if (run > score) { score = run; from = j - 1; }
      }
      current[j] = score;
      parent[j] = from;
    }
    trail.push(parent);
    previous = current;
  }

  let end = -1;
  let best = NEG;
  for (let j = 0; j < cols; j += 1) {
    if (previous[j] > best) { best = previous[j]; end = j; }
  }
  if (end === -1) return null;
  const positions = [];
  let at = end;
  for (let i = rows - 1; i >= 0; i -= 1) {
    positions.unshift(at);
    at = trail[i][at];
  }
  return { score: Math.round(best), positions };
}

// A query of several words is several terms, all of which have to be in there. "co set" finds
// /set through its group as readily as its name, which is how a palette earns its keep once
// there are sixty commands in it.
export function fuzzyTerms(query, candidate) {
  const terms = collapse(query).split(" ").filter(Boolean);
  if (!terms.length) return { score: 0, positions: [] };
  let score = 0;
  const positions = new Set();
  for (const term of terms) {
    const found = fuzzyMatch(term, candidate);
    if (!found) return null;
    score += found.score;
    for (const position of found.positions) positions.add(position);
  }
  return { score, positions: [...positions].sort((a, b) => a - b) };
}

export function entryFrom(item, { group = "" } = {}) {
  if (item === null || item === undefined) return null;
  if (typeof item === "string") {
    const label = collapse(item);
    return label ? { id: label, label, hint: "", group, value: item } : null;
  }
  if (typeof item !== "object") return null;
  const label = collapse(item.label ?? item.name ?? item.id ?? "");
  if (!label) return null;
  return {
    id: text(item.id || label),
    label,
    hint: collapse(item.hint ?? item.help ?? ""),
    group: collapse(item.group ?? group),
    value: item.value === undefined ? item : item.value,
    run: typeof item.run === "function" ? item.run : null,
  };
}

export function entriesFrom(list, options = {}) {
  return (Array.isArray(list) ? list : []).map((item) => entryFrom(item, options)).filter(Boolean);
}

// The list, in the order it should be read. An empty query keeps the order it was given —
// commands are listed in the order someone thought about them, and shuffling them by length
// would throw that away. Otherwise: best score first, then the shorter label, then alphabetical,
// so the same query always produces the same list.
export function fuzzyRank(entries, query, { limit = MAX_SHOWN } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const needle = collapse(query);
  const cap = limit > 0 ? limit : list.length;
  if (!needle) return list.slice(0, cap).map((entry) => ({ ...entry, score: 0, positions: [], where: "" }));

  const found = [];
  for (const entry of list) {
    const onLabel = fuzzyTerms(needle, entry.label);
    if (onLabel) {
      found.push({ ...entry, score: onLabel.score, positions: onLabel.positions, where: "label" });
      continue;
    }
    const other = `${entry.group} ${entry.hint}`.trim();
    const onHint = other ? fuzzyTerms(needle, other) : null;
    if (onHint) found.push({ ...entry, score: onHint.score - PENALTY_HINT, positions: [], where: "hint" });
  }
  found.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (left.label.length !== right.label.length) return left.label.length - right.label.length;
    return left.label < right.label ? -1 : left.label > right.label ? 1 : 0;
  });
  return found.slice(0, cap);
}

// The matched characters, marked. Written against the plain label and styled once, so a row
// never contains a half-closed colour sequence.
export function markLabel(label, positions = [], { active = false } = {}) {
  const plain = stripAnsi(text(label));
  const hit = new Set(positions);
  if (!hit.size) return active ? t.bold(t.text(plain)) : t.text(plain);
  let out = "";
  let run = "";
  let matching = false;
  const flush = () => {
    if (!run) return;
    out += matching ? t.accent2(run) : active ? t.bold(t.text(run)) : t.text(run);
    run = "";
  };
  for (let index = 0; index < plain.length; index += 1) {
    const isHit = hit.has(index);
    if (isHit !== matching) { flush(); matching = isHit; }
    run += plain[index];
  }
  flush();
  return out;
}

// The six lists worth opening. Each one is only a title, a placeholder and the word for an
// empty result: the rows themselves are handed in, because the palette has no business knowing
// how a model list or a session list is found.
export const PICKERS = {
  command: { title: "commands", placeholder: "type a command", empty: "No command matches that." },
  file: { title: "files", placeholder: "type part of a path", empty: "No file matches that." },
  model: { title: "models", placeholder: "type a model name", empty: "No model matches that." },
  skill: { title: "playbooks", placeholder: "type a playbook name", empty: "No playbook matches that." },
  session: { title: "sessions", placeholder: "type part of a session", empty: "No session matches that." },
  theme: { title: "themes", placeholder: "type a theme name", empty: "No theme matches that." },
};
export const PICKER_KINDS = Object.keys(PICKERS);

// The commands, as rows. The label is the whole signature so the arguments are visible, and the
// value is only the command itself, because that is what goes on the prompt line to be finished.
export function commandEntries(commands = []) {
  return (Array.isArray(commands) ? commands : []).map((command) => {
    const label = collapse(command?.name);
    if (!label) return null;
    const name = label.split(" ")[0];
    return { id: name, label, hint: collapse(command?.hint), group: "command", value: name, run: null };
  }).filter(Boolean);
}

// Right-align the tally against the query without letting either overflow the window.
function shoulders(left, right, columns) {
  const room = Math.max(8, columns - 2);
  const tail = width(right) + 2 <= room ? right : "";
  const head = width(left) > room - width(tail) - 1 ? `${stripAnsi(left).slice(0, Math.max(1, room - width(tail) - 2))}${glyph.ellipsis}` : left;
  const gap = Math.max(1, room - width(head) - width(tail));
  return `  ${head}${" ".repeat(gap)}${tail}`;
}

// The picker itself. It holds a query, a list and a cursor, and answers three questions: what
// the keyboard just did, what the rows look like now, and what the status bar should say. It
// owns no terminal and no timer, so a test drives it by handing it keys.
export function createPicker({
  kind = "command",
  items = [],
  rows = DEFAULT_ROWS,
  title = "",
  placeholder = "",
  query: initial = "",
  loading = false,
} = {}) {
  const shape = PICKERS[kind] || PICKERS.command;
  const wanted = clampRows(rows);
  let all = entriesFrom(items, { group: kind });
  let query = text(initial).slice(0, MAX_QUERY);
  let shown = fuzzyRank(all, query);
  let index = 0;
  let top = 0;
  let busy = Boolean(loading);
  let closed = "";

  const rank = () => {
    shown = fuzzyRank(all, query);
    index = 0;
    top = 0;
  };

  // Keep the cursor inside the window that is actually painted, so a long list scrolls under
  // the selection rather than the selection running off the bottom of it.
  const keepInView = (room) => {
    if (index < top) top = index;
    if (index >= top + room) top = index - room + 1;
    top = Math.max(0, Math.min(top, Math.max(0, shown.length - room)));
  };

  const move = (delta) => {
    if (!shown.length) return false;
    const next = index + delta;
    index = next < 0 ? shown.length - 1 : next >= shown.length ? 0 : next;
    return true;
  };

  const settle = (how) => {
    closed = how;
    return { handled: true, changed: false, done: how, picked: how === "pick" ? shown[index] || null : null };
  };

  const nothing = (changed = false) => ({ handled: true, changed, done: "", picked: null });

  return {
    kind,
    get title() { return collapse(title) || shape.title; },
    get placeholder() { return collapse(placeholder) || shape.placeholder; },
    get query() { return query; },
    get index() { return index; },
    get top() { return top; },
    get rows() { return wanted; },
    get total() { return all.length; },
    get count() { return shown.length; },
    get shown() { return shown.slice(); },
    get selected() { return shown[index] || null; },
    get loading() { return busy; },
    get done() { return closed; },

    // A list that arrives after the picker is open — the file list is walked in the background,
    // and whatever has been typed in the meantime is applied to it rather than thrown away.
    setItems(list, { loading: still = false } = {}) {
      all = entriesFrom(list, { group: kind });
      busy = Boolean(still);
      const wantedIndex = shown[index]?.id || "";
      rank();
      if (wantedIndex) {
        const again = shown.findIndex((entry) => entry.id === wantedIndex);
        if (again >= 0) index = again;
      }
      return shown.length;
    },

    setQuery(next) {
      const value = text(next).slice(0, MAX_QUERY);
      if (value === query) return false;
      query = value;
      rank();
      return true;
    },

    move,
    first() { index = 0; return true; },
    last() { index = Math.max(0, shown.length - 1); return true; },
    pick() { return settle("pick"); },
    cancel() { return settle("cancel"); },

    // Every key while the picker is open belongs to the picker: it either edits the query, moves
    // the cursor, or finishes. Nothing is passed through, because behind this list is a prompt
    // line the user cannot see, and a stray "j" typed into it is the bug this rule exists for.
    key(input = {}) {
      const name = text(input.name);
      const sequence = text(input.sequence);
      if (name === "escape" || (input.ctrl && (name === "c" || name === "g"))) return settle("cancel");
      if (name === "return" || name === "enter") return shown.length ? settle("pick") : nothing();
      if (name === "up" || (input.ctrl && name === "p") || (name === "tab" && input.shift)) return nothing(move(-1));
      if (name === "down" || (input.ctrl && name === "n") || name === "tab") return nothing(move(1));
      if (name === "pageup") return nothing(move(-wanted));
      if (name === "pagedown") return nothing(move(wanted));
      if (name === "home") { index = 0; return nothing(true); }
      if (name === "end") { index = Math.max(0, shown.length - 1); return nothing(true); }
      if (input.ctrl && name === "u") return nothing(this.setQuery(""));
      if (input.ctrl && name === "w") return nothing(this.setQuery(query.replace(/\s*\S+\s*$/, "")));
      if (name === "backspace") return nothing(this.setQuery(query.slice(0, -1)));
      if (input.ctrl || input.meta || sequence.length !== 1 || sequence < " ") return nothing();
      return nothing(this.setQuery(`${query}${sequence}`));
    },

    // The rows to paint: the query, a rule, the list, and a line saying how much of the list is
    // below the fold. `rows` is the room the caller has; without it the picker's own height is
    // used, which is what a plain terminal with no pinned region gets.
    frame({ columns = 80, rows: room = 0 } = {}) {
      const height = Math.max(1, Math.min(wanted, room > 0 ? Math.max(1, room - 3) : wanted));
      keepInView(height);
      const window = shown.slice(top, top + height);
      const tally = busy
        ? t.faint("looking…")
        : t.faint(shown.length === all.length ? `${all.length} ${all.length === 1 ? "entry" : "entries"}` : `${shown.length} of ${all.length}`);
      const typed = query ? t.text(query) : t.faint(this.placeholder);
      const lines = [
        shoulders(`${t.accent(glyph.arrow)} ${typed}${t.accent2(glyph.block)}`, `${t.faint(this.title)}  ${tally}`, columns),
        `  ${t.border(glyph.dash.repeat(Math.max(8, columns - 4)))}`,
      ];
      if (!window.length) {
        lines.push(`  ${t.faint(busy ? "Reading the folder…" : shape.empty)}`);
        return lines;
      }
      const labelRoom = Math.max(6, Math.min(52, Math.min(Math.floor(columns * 0.45), columns - 6)));
      for (let offset = 0; offset < window.length; offset += 1) {
        lines.push(rowFor(window[offset], { active: top + offset === index, columns, labelRoom }));
      }
      const below = shown.length - (top + window.length);
      if (below > 0) lines.push(`  ${t.faint(`${glyph.ellipsis} ${below} more`)}`);
      return lines;
    },

    // The one line the status bar becomes while the picker is open, in the same shape the
    // viewer's hint uses, so the bottom of the window reads the same way whichever overlay
    // is in front of the prompt.
    hint({ columns = 80 } = {}) {
      const tally = busy
        ? "looking…"
        : shown.length === all.length ? `${all.length}` : `${shown.length} of ${all.length}`;
      const keys = columns < 64
        ? "Enter open  Esc cancel"
        : `${glyph.up}${glyph.down} move  Enter open  Esc cancel`;
      return `${t.accent2(`${glyph.arrow} ${this.title}`)} ${t.muted(tally)}  ${t.faint(keys)}`;
    },
  };
}

// One row: a mark for the cursor, the label with its matched characters lit, and the hint in
// whatever room is left over. Exactly one row carries the mark, so a screenshot of the list
// shows one place the cursor is and no ambiguity about it.
function rowFor(entry, { active = false, columns = 80, labelRoom = 32 } = {}) {
  const mark = active ? t.accent(glyph.play) : " ";
  const plain = stripAnsi(text(entry?.label));
  const cut = width(plain) > labelRoom;
  const shortened = cut ? `${plain.slice(0, Math.max(1, labelRoom - 1))}${glyph.ellipsis}` : plain;
  const keep = cut ? shortened.length - 1 : shortened.length;
  const positions = (Array.isArray(entry?.positions) ? entry.positions : []).filter((at) => at < keep);
  const label = markLabel(shortened, positions, { active });
  const pad = " ".repeat(Math.max(0, labelRoom - width(shortened)));
  const room = Math.max(0, columns - labelRoom - 8);
  const note = collapse(entry?.hint);
  const shownNote = width(note) > room ? `${note.slice(0, Math.max(1, room - 1))}${glyph.ellipsis}` : note;
  const tail = room > 4 && note ? t.faint(shownNote) : "";
  return `  ${mark} ${label}${pad}  ${tail}`.replace(/\s+$/, "");
}

// Files, as rows. The label is the path relative to the root it was found under, because that
// is what gets typed back onto the prompt line; the hint is the size, which is the one thing
// that tells a 4 kB source file apart from the 8 MB lockfile beside it.
export function fileEntries(files = []) {
  return (Array.isArray(files) ? files : []).map((file) => {
    if (typeof file === "string") {
      const label = collapse(file);
      return label ? { id: label, label, hint: "", group: "file", value: label, run: null } : null;
    }
    const label = collapse(file?.rel || file?.abs || "");
    if (!label) return null;
    const size = Number(file?.size);
    return {
      id: text(file?.abs || label),
      label,
      hint: Number.isFinite(size) && size >= 0 ? sizeOf(size) : "",
      group: "file",
      value: label,
      run: null,
    };
  }).filter(Boolean);
}

function sizeOf(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default {
  DEFAULT_ROWS, MIN_ROWS, MAX_ROWS, MAX_QUERY, MAX_SHOWN,
  fuzzyMatch, fuzzyTerms, fuzzyRank, entryFrom, entriesFrom, markLabel,
  PICKERS, PICKER_KINDS, commandEntries, fileEntries, createPicker,
};
