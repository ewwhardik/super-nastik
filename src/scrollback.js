// Scrollback: a bounded copy of everything the session has printed, so the
// transcript can be scrolled from inside the app rather than only with the
// terminal's own scrollbar. Lines are kept exactly as they were written, colours
// and all, and are re-wrapped to the current width when a viewport is drawn — so
// resizing the window reflows the history instead of tearing it.
//
// Position is measured in display rows counted up from the bottom: 0 means live,
// and any new output while live simply follows. Nothing here writes to a terminal;
// screen.js draws what view() returns.
import { wrapAnsi, rowsNeeded } from "./theme.js";

const MAX_LINES = 5000; // ~2 MB of transcript at a typical line length

export function createScrollback({ limit = MAX_LINES } = {}) {
  let lines = []; // completed logical lines, still styled
  let partial = ""; // written but not yet terminated by a newline
  let offset = 0; // display rows scrolled up from the bottom; 0 is live
  let dropped = 0; // lines discarded to stay inside the cap

  // Everything currently showable, with the unterminated tail treated as a line so
  // a half-written status update is not invisible while scrolled.
  const all = () => (partial ? [...lines, partial] : lines);

  const trim = () => {
    if (lines.length <= limit) return;
    const excess = lines.length - limit;
    lines = lines.slice(excess);
    dropped += excess;
  };

  const totalRows = (columns) => {
    let total = 0;
    for (const line of all()) total += rowsNeeded(line, columns);
    return total;
  };

  // The last `need` display rows, oldest first. Stops as soon as it has enough, so
  // the cost follows the viewport height and not the length of the history.
  const tail = (need, columns) => {
    const rows = [];
    const source = all();
    for (let i = source.length - 1; i >= 0 && rows.length < need; i -= 1) {
      const wrapped = wrapAnsi(source[i], columns);
      for (let j = wrapped.length - 1; j >= 0 && rows.length < need; j -= 1) rows.push(wrapped[j]);
    }
    rows.reverse();
    return rows;
  };

  return {
    // Accept output in whatever chunks it arrives in; only a newline ends a line.
    push(text) {
      const incoming = String(text ?? "");
      if (!incoming) return;
      const parts = (partial + incoming).split("\n");
      partial = parts.pop() ?? "";
      if (parts.length) {
        for (const part of parts) lines.push(part);
        trim();
      }
    },

    clear() {
      lines = [];
      partial = "";
      offset = 0;
      dropped = 0;
    },

    get offset() { return offset; },
    get atBottom() { return offset === 0; },
    get lineCount() { return all().length; },
    get droppedCount() { return dropped; },

    // How far the view could still travel, so a caller can say "42 below" honestly
    // and grey out a key that would do nothing.
    above(viewport, columns) { return Math.max(0, totalRows(columns) - viewport - offset); },
    below() { return offset; },

    // Move by whole rows. Returns true when the position actually changed, so the
    // caller only repaints on a real move.
    scrollBy(rows, { viewport, columns }) {
      const ceiling = Math.max(0, totalRows(columns) - Math.max(1, viewport));
      const next = Math.min(ceiling, Math.max(0, offset + Math.round(rows)));
      if (next === offset) return false;
      offset = next;
      return true;
    },

    pageUp(options) { return this.scrollBy(Math.max(1, options.viewport - 1), options); },
    pageDown(options) { return this.scrollBy(-Math.max(1, options.viewport - 1), options); },

    toTop({ viewport, columns }) {
      const ceiling = Math.max(0, totalRows(columns) - Math.max(1, viewport));
      if (offset === ceiling) return false;
      offset = ceiling;
      return true;
    },

    toBottom() {
      if (offset === 0) return false;
      offset = 0;
      return true;
    },

    // Exactly `viewport` rows, ready to paint. A history shorter than the viewport
    // is padded at the top, so the newest line always sits on the bottom row and
    // the transcript does not appear to float.
    view({ viewport, columns }) {
      const height = Math.max(1, Math.floor(viewport) || 1);
      const rows = tail(height + offset, columns);
      const end = Math.max(0, rows.length - offset);
      const visible = rows.slice(Math.max(0, end - height), end);
      while (visible.length < height) visible.unshift("");
      return visible;
    },

    // One short phrase for the status bar. Empty while live, so the bar keeps its
    // usual shape until there is something to say.
    indicator({ viewport, columns } = {}) {
      if (!offset) return "";
      const hidden = this.above(viewport, columns);
      const more = hidden ? `${offset} below, ${hidden} above` : `${offset} below`;
      return `scrolled up · ${more} · End for live`;
    },
  };
}

export default { createScrollback };
