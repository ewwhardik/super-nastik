// Compose: the four things a prompt line needs beyond typing into it — a faint guess at
// the rest of the line, the `@path` token under the cursor, several lines held together
// before they are sent, and a paste that arrives as one block rather than as a hundred
// keystrokes and forty accidental Enters.
//
// Like palette.js this file owns no terminal. It reads a line and a cursor and answers
// questions about them; the REPL is what draws the ghost, opens the file list and hands
// readline its keys back. That is what makes every rule here testable without a pty.
import { CSI, t, glyph } from "./theme.js";

export const GHOST_MIN = 2;        // characters typed before a guess is worth drawing
export const GHOST_MAX = 120;      // and the longest suffix worth drawing at all
export const DRAFT_MAX_LINES = 60; // a held draft is a message, not a file
export const DRAFT_MAX_CHARS = 60_000;
export const PASTE_MIN_LINES = 1;  // a paste with a newline in it is stashed, not typed
export const PASTE_MIN_CHARS = 800;
export const STASH_MAX = 20;

// Bracketed paste. The terminal wraps pasted text in these two, which is the only way to
// tell a person pressing Enter from a paste that happens to contain a newline.
export const PASTE_ON = `${CSI}?2004h`;
export const PASTE_OFF = `${CSI}?2004l`;
export const PASTE_START = `${CSI}200~`;
export const PASTE_END = `${CSI}201~`;
const START_TAIL = "[200~";
const END_TAIL = "[201~";

// A stashed paste is referred to on the prompt line by this, and expanded back to the
// real text when the line is sent. It has to survive being edited around, so it is one
// bracketed run with no characters a shell or a regexp would argue about.
const TOKEN = /\[#(\d+) pasted [^\]]*\]/g;

const text = (value) => String(value ?? "");
const lineCount = (value) => (value ? value.split("\n").length : 0);

export function pasteSummary(body) {
  const value = text(body);
  const lines = lineCount(value);
  const chars = value.length;
  return {
    lines,
    chars,
    // A newline is the reason to hold a paste aside: readline would take it for Enter,
    // and a line editor one row tall cannot show forty rows anyway. A very long single
    // line is held for the same reason — it would wrap into something unreadable.
    big: lines > PASTE_MIN_LINES || chars >= PASTE_MIN_CHARS,
    label: `${lines} line${lines === 1 ? "" : "s"}${chars >= 1024 ? `, ${Math.round(chars / 1024)} kB` : ""}`,
  };
}

export function stashLabel(index, summary) {
  return `[#${index} pasted ${summary?.label || "text"}]`;
}

// Which paste marker, if either, a keypress carries. Node 22 and later name these keys
// outright; before that they arrive as a sequence or as a code, so all three are
// accepted. The tail is matched rather than the whole string because the escape may
// already have been eaten by whatever decoded the sequence.
export function pasteMarker(input) {
  if (input && typeof input === "object") {
    if (input.name === "paste-start") return "start";
    if (input.name === "paste-end") return "end";
  }
  const seq = typeof input === "string" ? input : `${text(input?.sequence)}${text(input?.code)}`;
  if (!seq) return "";
  if (seq.includes(START_TAIL)) return "start";
  if (seq.includes(END_TAIL)) return "end";
  return "";
}

// The `@path` token the cursor is in, or null. Tokens are split on whitespace, so a
// mention is whatever runs from the @ to the next space — which is exactly what
// expandMentions reads when the line is sent.
export function atToken(line, cursor = null) {
  const value = text(line);
  const at = cursor === null || cursor === undefined ? value.length : Math.max(0, Math.min(Number(cursor) || 0, value.length));
  let start = at;
  while (start > 0 && !/\s/.test(value[start - 1])) start -= 1;
  let end = at;
  while (end < value.length && !/\s/.test(value[end])) end += 1;
  if (value[start] !== "@") return null;
  return { start, end, query: value.slice(start + 1, end), token: value.slice(start, end) };
}

// True when typing this character should open the file list: an @ that starts a token
// rather than one in the middle of a word, which is usually an address.
export function opensMentions(line, cursor = null) {
  const value = text(line);
  const at = cursor === null || cursor === undefined ? value.length : Math.max(0, Math.min(Number(cursor) || 0, value.length));
  if (value[at - 1] !== "@") return false;
  return at === 1 || /\s/.test(value[at - 2] || "");
}

// The rest of the line, guessed. What was typed before is the best guess there is, so
// the history is searched first and in the order it is given — newest first, the way
// readline keeps it — and the commands are the fallback for a line that is only a slash
// and two letters. Returns the suffix alone, because that is what gets drawn faint after
// the cursor and typed into the line if it is accepted.
export function ghostFor(line, { history = [], commands = [], cursor = null } = {}) {
  const value = text(line);
  if (value.length < GHOST_MIN || value.includes("\n")) return "";
  if (cursor !== null && cursor !== undefined && Number(cursor) !== value.length) return "";
  const candidates = [];
  for (const entry of Array.isArray(history) ? history : []) candidates.push(text(entry));
  if (value.startsWith("/")) {
    for (const command of Array.isArray(commands) ? commands : []) {
      const name = text(typeof command === "string" ? command : command?.name).split(" ")[0];
      if (name) candidates.push(name);
    }
  }
  for (const candidate of candidates) {
    if (candidate.length <= value.length || !candidate.startsWith(value)) continue;
    const suffix = candidate.slice(value.length);
    return suffix.length > GHOST_MAX ? suffix.slice(0, GHOST_MAX) : suffix;
  }
  return "";
}

// The composer. It holds three things between keystrokes: the lines Alt+Enter has held
// back, the pastes that were too big to type onto the line, and the paste being read
// right now. Everything else is a question about a line it is handed.
//
// `history` may be a function, because readline's list is rewritten in place as the
// session goes on and a copy taken at startup would be stale within a turn.
export function createComposer({
  history = [],
  commands = [],
  maxLines = DRAFT_MAX_LINES,
  maxChars = DRAFT_MAX_CHARS,
} = {}) {
  let past = history;
  let known = Array.isArray(commands) ? commands.slice() : [];
  let draft = [];
  let paste = null;
  const stash = new Map();
  let counter = 0;

  const rows = () => {
    const list = typeof past === "function" ? past() : past;
    return Array.isArray(list) ? list : [];
  };
  const size = () => draft.reduce((sum, row) => sum + row.length + 1, 0);

  return {
    get held() { return draft.slice(); },
    get depth() { return draft.length; },
    get drafting() { return draft.length > 0; },
    get pasting() { return paste !== null; },
    get stashed() { return stash.size; },
    get full() { return draft.length >= maxLines || size() >= maxChars; },

    setHistory(list) { past = list; },
    setCommands(list) { known = Array.isArray(list) ? list.slice() : []; },

    ghost(line, cursor = null) { return ghostFor(line, { history: rows(), commands: known, cursor }); },
    at(line, cursor = null) { return atToken(line, cursor); },
    opens(line, cursor = null) { return opensMentions(line, cursor); },

    // Alt+Enter: keep this line and carry on typing. A trailing backslash is the older
    // way of asking for the same thing, so it is accepted and dropped. A draft that has
    // reached its limit refuses rather than growing without end, and says so.
    hold(line = "") {
      const row = text(line).replace(/\\+$/, "");
      if (draft.length >= maxLines || size() + row.length > maxChars) {
        return { ok: false, depth: draft.length, error: `A draft holds at most ${maxLines} lines. Enter sends what is there.` };
      }
      draft.push(row);
      return { ok: true, depth: draft.length };
    },

    // Backspace on an empty line takes the last held line back, so a line held by
    // mistake is not a draft the user has to send or throw away.
    unhold() {
      if (!draft.length) return { ok: false, line: "", depth: 0 };
      const row = draft.pop();
      return { ok: true, line: row, depth: draft.length };
    },

    // Enter: everything held, plus what is on the line, with the pastes put back. The
    // draft and the stash are cleared, because the next prompt is a new message.
    send(line = "") {
      const rows = [...draft, text(line)];
      draft = [];
      const joined = rows.join("\n").replace(/\s+$/, "");
      const body = this.expand(joined);
      const pastes = stash.size;
      stash.clear();
      return { text: body, lines: lineCount(body), pastes, typed: joined };
    },

    discard() {
      const had = draft.length + stash.size;
      draft = [];
      stash.clear();
      paste = null;
      return had;
    },

    // Bracketed paste, read one keypress at a time. Between the two markers nothing is a
    // key: it is text, newlines included, which is the whole reason the markers exist.
    pasteBegin() { paste = { body: "" }; return true; },

    pasteFeed(input) {
      if (!paste) return false;
      const seq = typeof input === "string" ? input : text(input?.sequence);
      paste.body += seq === "\r" ? "\n" : seq;
      if (paste.body.length > maxChars) paste.body = paste.body.slice(0, maxChars);
      return true;
    },

    pasteEnd() {
      if (!paste) return { ok: false, text: "", summary: pasteSummary("") };
      const body = paste.body.replace(/\r\n?/g, "\n");
      paste = null;
      return { ok: true, text: body, summary: pasteSummary(body) };
    },

    // A paste of any size at all is put aside and referred to by a token: forty lines
    // typed into a one-line prompt is unreadable, and readline would wrap it into a mess
    // that cannot be edited. The token is what the user sees; expand() puts the text back
    // when the line is sent. A small paste is handed back to be typed as it is.
    stashPaste(body) {
      const value = text(body).replace(/\r\n?/g, "\n");
      const summary = pasteSummary(value);
      if (!summary.big || stash.size >= STASH_MAX) return { stashed: false, token: "", text: value, summary };
      counter += 1;
      stash.set(counter, value);
      return { stashed: true, index: counter, token: stashLabel(counter, summary), text: value, summary };
    },

    expand(line = "") {
      return text(line).replace(TOKEN, (whole, index) => {
        const body = stash.get(Number(index));
        return body === undefined ? whole : body;
      });
    },

    // The status bar while a draft is held. A mode with no way out is worse than no mode,
    // so the keys that end it are part of the line.
    hint({ columns = 80 } = {}) {
      const rows = `${draft.length} line${draft.length === 1 ? "" : "s"} held`;
      const extra = stash.size ? ` ${glyph.dot} ${stash.size} paste${stash.size === 1 ? "" : "s"}` : "";
      const keys = columns < 64 ? "Enter sends  Esc clears" : "Alt+Enter adds a line  Enter sends  Esc clears";
      return `${t.accent2(`${glyph.arrow} draft`)} ${t.muted(`${rows}${extra}`)}  ${t.faint(keys)}`;
    },

    // What to put in front of the prompt while a draft is held, so it is obvious that
    // Enter will send more than the one line on screen.
    marker() { return draft.length ? `${draft.length + 1}${glyph.arrow}` : ""; },
  };
}

export default {
  GHOST_MIN, GHOST_MAX, DRAFT_MAX_LINES, DRAFT_MAX_CHARS,
  PASTE_MIN_LINES, PASTE_MIN_CHARS, STASH_MAX,
  PASTE_ON, PASTE_OFF, PASTE_START, PASTE_END,
  pasteSummary, stashLabel, pasteMarker, atToken, opensMentions, ghostFor, createComposer,
};




