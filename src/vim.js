// A small vim layer for the single-line prompt editor. It is pure: given a snapshot
// of the line, the cursor and the mode, plus one keypress, it returns the next
// snapshot and whether the line should be submitted. readline still owns the actual
// redraw and the character insertion in insert mode — this module never touches the
// terminal — so the whole thing can be unit-tested without a TTY.
//
// The supported subset is the one a person actually reaches for at a prompt: the
// motions h l w b e 0 ^ $, the f/F/t/T character searches, the operators d and c with
// those motions (plus dd, cc, D, C), x s r ~ p P, and the insert entries i I a A o.
// Counts (3w, 2x) work where they make sense. It is not a complete vim, and does not
// pretend to be; it is enough that muscle memory stops fighting the prompt.

export function createVim() {
  return { mode: "insert", register: "", pending: null, count: "", awaiting: null, lastFind: null };
}

const isWord = (ch) => /\w/.test(ch || "");
// Three character classes, the way vim counts them: blank, word, and punctuation.
// w/b/e step between runs of one class, which is why "foo.bar" is three words.
function classOf(ch) {
  if (!ch || /\s/.test(ch)) return 0;
  return isWord(ch) ? 1 : 2;
}

function nextWordStart(line, cursor) {
  const n = line.length;
  let i = cursor;
  const c = classOf(line[i]);
  if (c !== 0) while (i < n && classOf(line[i]) === c) i += 1;
  while (i < n && classOf(line[i]) === 0) i += 1;
  return Math.min(i, n);
}

function prevWordStart(line, cursor) {
  let i = cursor - 1;
  while (i > 0 && classOf(line[i]) === 0) i -= 1;
  if (i >= 0) {
    const c = classOf(line[i]);
    while (i - 1 >= 0 && classOf(line[i - 1]) === c) i -= 1;
  }
  return Math.max(0, i);
}

function wordEnd(line, cursor) {
  const n = line.length;
  let i = cursor + 1;
  while (i < n && classOf(line[i]) === 0) i += 1;
  if (i >= n) return Math.max(cursor, n - 1);
  const c = classOf(line[i]);
  while (i + 1 < n && classOf(line[i + 1]) === c) i += 1;
  return i;
}

function firstNonBlank(line) {
  const i = line.search(/\S/);
  return i < 0 ? 0 : i;
}

// Where a motion lands, given the count. Returns the target index, or null if the key
// is not a motion. Character searches (f/t) are resolved by the caller, which has the
// target character; here they are handled once that character is known via `findChar`.
function motionTarget(state, line, cursor, key, count) {
  const n = line.length;
  switch (key) {
    case "h": return Math.max(0, cursor - count);
    case "l": return Math.min(n, cursor + count);
    case "0": return 0;
    case "^": return firstNonBlank(line);
    case "$": return n;
    case "w": { let i = cursor; for (let k = 0; k < count; k += 1) i = nextWordStart(line, i); return i; }
    case "b": { let i = cursor; for (let k = 0; k < count; k += 1) i = prevWordStart(line, i); return i; }
    case "e": { let i = cursor; for (let k = 0; k < count; k += 1) i = wordEnd(line, i); return i; }
    default: return null;
  }
}

function findChar(line, cursor, kind, ch, count) {
  let i = cursor;
  for (let k = 0; k < count; k += 1) {
    if (kind === "f" || kind === "t") {
      let at = line.indexOf(ch, i + 1);
      if (at < 0) return null;
      i = at;
    } else {
      let at = line.lastIndexOf(ch, i - 1);
      if (at < 0) return null;
      i = at;
    }
  }
  if (kind === "t") i -= 1;
  if (kind === "T") i += 1;
  return i;
}

function clampNormal(line, cursor) {
  return Math.max(0, Math.min(cursor, Math.max(0, line.length - 1)));
}

function toggleCase(ch) {
  const lower = ch.toLowerCase();
  return ch === lower ? ch.toUpperCase() : lower;
}

// Apply one keypress. `snap` is { mode, line, cursor, register, pending, count, awaiting, lastFind }.
// Returns { snap, submit, passthrough }: passthrough means "let readline handle this
// key as an ordinary edit" (only ever true in insert mode).
export function vimKey(snap, key = {}) {
  const state = { ...snap };
  const seq = typeof key === "string" ? key : (key.sequence ?? "");
  const name = typeof key === "string" ? "" : (key.name ?? "");
  const ctrl = typeof key === "string" ? false : Boolean(key.ctrl);

  if (name === "return" || name === "enter") {
    return { snap: { ...state, pending: null, count: "", awaiting: null }, submit: true, passthrough: false };
  }

  if (state.mode === "insert") {
    if (name === "escape") {
      return { snap: { ...state, mode: "normal", cursor: Math.max(0, state.cursor - 1) }, submit: false, passthrough: false };
    }
    return { snap: state, submit: false, passthrough: true };
  }

  // Normal mode from here down. Nothing passes through to readline.
  if (name === "escape") {
    return { snap: { ...state, pending: null, count: "", awaiting: null }, submit: false, passthrough: false };
  }
  if (ctrl) return { snap: state, submit: false, passthrough: false };

  return { snap: normalKey(state, seq || name), submit: false, passthrough: false };
}

function normalKey(state, ch) {
  const line = state.line;

  // Awaiting the target of r, f, F, t, T.
  if (state.awaiting) {
    const kind = state.awaiting;
    state.awaiting = null;
    if (kind === "r") {
      if (ch.length !== 1) return state;
      const at = clampNormal(line, state.cursor);
      state.line = line.slice(0, at) + ch + line.slice(at + 1);
      return state;
    }
    // f/F/t/T, possibly as the motion of a pending operator.
    const count = state.count ? parseInt(state.count, 10) : 1;
    state.count = "";
    const target = findChar(line, state.cursor, kind, ch, count);
    state.lastFind = { kind, ch };
    if (target == null) { state.pending = null; return state; }
    if (state.pending) return applyOperator(state, state.pending === "c", state.cursor, kind === "f" || kind === "t" ? target + 1 : target);
    state.cursor = clampNormal(line, kind === "f" ? target : target);
    return state;
  }

  // Digit counts (a leading 0 is the motion, not a count).
  if (/[0-9]/.test(ch) && !(ch === "0" && !state.count)) {
    state.count = (state.count + ch).slice(0, 4);
    return state;
  }

  const count = state.count ? Math.max(1, parseInt(state.count, 10)) : 1;
  const pending = state.pending;

  // Character-search keys become "awaiting a target".
  if (ch === "f" || ch === "F" || ch === "t" || ch === "T") {
    state.awaiting = ch;
    state.count = String(count);
    return state;
  }

  // An operator (d or c) followed by the same letter means the whole line.
  if (pending && (ch === pending || (pending === "d" && ch === "d") || (pending === "c" && ch === "c"))) {
    state.register = line;
    state.pending = null;
    state.count = "";
    state.line = "";
    state.cursor = 0;
    if (pending === "c") state.mode = "insert";
    return state;
  }

  const target = motionTarget(state, line, state.cursor, ch, count);
  if (target != null) {
    state.count = "";
    if (pending) {
      // e is inclusive; extend one past for the delete range.
      const end = ch === "e" ? target + 1 : target;
      return applyOperator(state, pending === "c", state.cursor, end);
    }
    state.cursor = state.mode === "normal" && !pending ? Math.min(target, Math.max(0, line.length - (ch === "$" ? 1 : 0))) : target;
    if (ch === "$") state.cursor = Math.max(0, line.length - 1);
    return state;
  }

  state.count = "";
  switch (ch) {
    case "i": state.mode = "insert"; return state;
    case "a": state.mode = "insert"; state.cursor = Math.min(line.length, state.cursor + 1); return state;
    case "I": state.mode = "insert"; state.cursor = firstNonBlank(line); return state;
    case "A": state.mode = "insert"; state.cursor = line.length; return state;
    case "o": case "O": state.mode = "insert"; state.cursor = line.length; return state;
    case "x": {
      if (!line) return state;
      const at = clampNormal(line, state.cursor);
      const end = Math.min(line.length, at + count);
      state.register = line.slice(at, end);
      state.line = line.slice(0, at) + line.slice(end);
      state.cursor = clampNormal(state.line, at);
      return state;
    }
    case "s": {
      const at = clampNormal(line, state.cursor);
      const end = Math.min(line.length, at + count);
      state.register = line.slice(at, end);
      state.line = line.slice(0, at) + line.slice(end);
      state.cursor = at;
      state.mode = "insert";
      return state;
    }
    case "S": state.register = line; state.line = ""; state.cursor = 0; state.mode = "insert"; return state;
    case "D": return applyOperator(state, false, state.cursor, line.length);
    case "C": return applyOperator(state, true, state.cursor, line.length);
    case "d": state.pending = "d"; return state;
    case "c": state.pending = "c"; return state;
    case "r": state.awaiting = "r"; return state;
    case "~": {
      if (!line) return state;
      const at = clampNormal(line, state.cursor);
      state.line = line.slice(0, at) + toggleCase(line[at]) + line.slice(at + 1);
      state.cursor = Math.min(at + 1, Math.max(0, state.line.length - 1));
      return state;
    }
    case "p": {
      if (!state.register) return state;
      const at = Math.min(line.length, state.cursor + 1);
      state.line = line.slice(0, at) + state.register + line.slice(at);
      state.cursor = at + state.register.length - 1;
      return state;
    }
    case "P": {
      if (!state.register) return state;
      const at = state.cursor;
      state.line = line.slice(0, at) + state.register + line.slice(at);
      state.cursor = at + state.register.length - 1;
      return state;
    }
    default: return state;
  }
}

// Delete the half-open range [from, to) into the register; enter insert mode if this
// was a change (c). Cursor lands at the start of the removed span.
function applyOperator(state, change, from, to) {
  const line = state.line;
  const lo = Math.max(0, Math.min(from, to));
  const hi = Math.min(line.length, Math.max(from, to));
  state.register = line.slice(lo, hi);
  state.line = line.slice(0, lo) + line.slice(hi);
  state.pending = null;
  state.count = "";
  state.cursor = change ? lo : clampNormal(state.line, lo);
  if (change) state.mode = "insert";
  return state;
}

export default { createVim, vimKey };
