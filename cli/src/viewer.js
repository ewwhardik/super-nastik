// Viewer: the scrolled-back reading mode. While it is active the transcript area
// belongs to us — the buffer is painted into it and nothing else is allowed to
// write there, so the history the user is reading cannot be scribbled over by a
// tool result arriving mid-scroll. Leaving the mode repaints the live tail and
// hands the prompt line back to readline.
//
// Only entered deliberately (PageUp or the mouse wheel), and left by anything that
// means "I'm done reading": End, q, Esc, Enter, or simply scrolling back down to the
// bottom. When the pinned screen is on, the wheel is reported to us and turns the same
// pages the keys do; when it is off there is nothing to report and the terminal's own
// scrollback handles the wheel as it always has.
import { t, glyph } from "./theme.js";

// Read an SGR mouse report and say whether it was a wheel turn. Accepts the whole
// sequence (with or without the leading escape and "[<"), or just the "b;x;y" payload
// plus its terminator, because the terminal sends it whole but Node's readline hands
// it back one character at a time — the caller reassembles the payload and passes it
// here. Wheel events set bit 6 of the button; the low bit is the direction. Returns
// "up", "down" or null; anything that is not a wheel (a click, a drag) is null.
export function parseMouse(input) {
  const text = String(input ?? "");
  const match = text.match(/(?:\[)?<?(\d+);(\d+);(\d+)([Mm])$/);
  if (!match) return null;
  const button = Number(match[1]);
  if (!(button & 64)) return null; // not a wheel event
  return button & 1 ? "down" : "up";
}

export function createViewer({ screen, history, onEnter = () => {}, onExit = () => {}, onChange = () => {} }) {
  let active = false;

  const geometry = () => ({ viewport: screen.viewport, columns: screen.columns });

  const paint = () => {
    if (screen.enabled) screen.paintRegion(history.view(geometry()));
    onChange();
  };

  const viewer = {
    get active() { return active; },

    // Whether scrolling is possible at all: it needs a region we own and something
    // above the fold worth looking at.
    get possible() { return Boolean(screen.enabled) && history.above(screen.viewport, screen.columns) > 0; },

    enter() {
      if (active || !screen.enabled) return false;
      active = true;
      onEnter();
      return true;
    },

    exit() {
      if (!active) return false;
      active = false;
      history.toBottom();
      paint();
      onExit();
      return true;
    },

    // Repaint the live tail without entering the mode — what Ctrl+L and a resize
    // need, and what puts the transcript back after the region has been disturbed.
    live() {
      if (active || !screen.enabled) return false;
      history.toBottom();
      screen.paintRegion(history.view(geometry()));
      return true;
    },

    refresh() { if (active) paint(); },

    // A wheel turn scrolls a few lines at a time, the way a wheel does everywhere
    // else. Up enters the reading mode if it is not already open (and there is
    // something to read); down only means anything once the view is held above live,
    // and drops back to live the moment it reaches the bottom.
    wheel(direction, amount = 3) {
      if (!screen.enabled) return false;
      const geo = geometry();
      if (direction === "up") {
        if (!active) { if (!this.possible || !this.enter()) return false; }
        history.scrollBy(amount, geo);
      } else if (direction === "down") {
        if (!active) return false;
        history.scrollBy(-amount, geo);
      } else return false;
      if (history.atBottom) return this.exit();
      paint();
      return true;
    },

    // The same movements as the keys, for /scroll: a terminal that cannot send
    // PageUp, a remote session that eats it, or someone who would rather type.
    // Returns null for a direction that is not a direction, true when the view
    // actually moved, and false when it was already as far as it goes.
    scroll(where = "up") {
      const word = String(where ?? "").trim().toLowerCase();
      if (["end", "live", "bottom", "down"].includes(word) && !active) {
        // Nothing is held, so "down" and "end" both mean the same thing: be live.
        return history.atBottom ? false : Boolean(this.live());
      }
      if (["end", "live", "bottom"].includes(word)) { this.exit(); return true; }
      if (!["up", "down", "top"].includes(word)) return null;
      if (!active && !this.enter()) return false;
      const geo = geometry();
      const moved = word === "up" ? history.pageUp(geo) : word === "down" ? history.pageDown(geo) : history.toTop(geo);
      if (history.atBottom) { this.exit(); return moved; }
      paint();
      return moved;
    },

    // True when the key was consumed and must be kept away from the line editor.
    handle(key = {}) {
      const name = key.name || "";
      const sequence = key.sequence || "";
      const geo = geometry();

      if (!active) {
        if (name === "pageup" && !key.ctrl && !key.meta) {
          // Nothing above the fold means nothing to read: entering here would show a
          // mode that the very next key throws away, which reads as a glitch. Better
          // to leave the prompt alone until the session has a history worth holding.
          if (!this.possible) return false;
          if (!this.enter()) return false;
          history.pageUp(geo);
          paint();
          return true;
        }
        return false;
      }

      if (name === "escape" || name === "return" || name === "enter" || sequence === "q") return this.exit();
      if (name === "up" || sequence === "k") history.scrollBy(1, geo);
      else if (name === "down" || sequence === "j") history.scrollBy(-1, geo);
      else if (name === "pageup" || sequence === "b") history.pageUp(geo);
      else if (name === "pagedown" || sequence === " ") history.pageDown(geo);
      else if (name === "home" || sequence === "g") history.toTop(geo);
      else if (name === "end" || sequence === "G") history.toBottom();
      else return true; // swallow anything else rather than let it reach the prompt

      if (history.atBottom) return this.exit();
      paint();
      return true;
    },

    // What the status bar should say. Doubles as the key legend, because a reading
    // mode the user cannot get out of is worse than no reading mode at all.
    hint() {
      if (!active) return "";
      const geo = geometry();
      const hidden = history.above(geo.viewport, geo.columns);
      const position = hidden ? `${history.below()} below ${glyph.dot} ${hidden} above` : `${history.below()} below`;
      return `${t.accent2(`${glyph.warn} reading`)} ${t.muted(position)}  ${t.faint("PgUp/PgDn move  End live  q exit")}`;
    },
  };

  return viewer;
}

export default { createViewer };
