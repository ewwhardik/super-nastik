// Super Nastik — terminal themes.
//
// Six named palettes, all built from the same seventeen roles, so every renderer in
// the package asks for `accent` or `err` and gets whatever the active theme says
// that means. The default palette is lifted from public/style.css
// `html[data-theme="retro"]` so the CLI and the web UI look like the same product.
//
// Switching a theme mutates the exported `t` and `palette` objects in place rather
// than handing back new ones. That is deliberate: every module in the package holds
// a reference to `t` from its own import, and a user changing a colour mid-session
// should not have to restart to see it.

export const THEMES = {
  nastik: {
    label: "Nastik retro",
    about: "warm gold on near-black, the same palette as the web app",
    dark: true,
    raw: {
      bg: [11, 14, 16], surface: [18, 22, 23], surface2: [25, 30, 31], surface3: [36, 42, 41],
      border: [54, 61, 59], text: [238, 233, 220], muted: [179, 174, 161], faint: [126, 128, 122],
      accent: [216, 173, 85], accent2: [243, 203, 114], ok: [143, 191, 107], err: [224, 112, 90],
      info: [122, 171, 178], plum: [189, 93, 232], selBg: [102, 81, 38], selFg: [255, 241, 199],
    },
  },
  midnight: {
    label: "Midnight",
    about: "cool blues, for a dark terminal that is not warm",
    dark: true,
    raw: {
      bg: [13, 17, 23], surface: [22, 27, 34], surface2: [30, 36, 45], surface3: [40, 48, 60],
      border: [56, 66, 82], text: [230, 237, 243], muted: [166, 180, 196], faint: [110, 124, 140],
      accent: [88, 166, 255], accent2: [130, 190, 255], ok: [86, 211, 146], err: [248, 105, 112],
      info: [126, 205, 219], plum: [188, 140, 255], selBg: [28, 62, 106], selFg: [225, 240, 255],
    },
  },
  paper: {
    label: "Paper",
    about: "dark ink on a light terminal, for a white background",
    dark: false,
    raw: {
      bg: [252, 251, 247], surface: [244, 242, 236], surface2: [235, 232, 224], surface3: [222, 218, 208],
      border: [190, 185, 173], text: [32, 34, 36], muted: [88, 92, 96], faint: [132, 136, 140],
      accent: [150, 96, 12], accent2: [122, 78, 10], ok: [42, 122, 62], err: [180, 44, 40],
      info: [30, 100, 130], plum: [122, 60, 170], selBg: [232, 216, 176], selFg: [40, 32, 8],
    },
  },
  ember: {
    label: "Ember",
    about: "red and amber, high contrast on black",
    dark: true,
    raw: {
      bg: [16, 12, 12], surface: [26, 20, 19], surface2: [36, 27, 25], surface3: [48, 36, 33],
      border: [74, 55, 50], text: [245, 234, 228], muted: [196, 178, 168], faint: [138, 122, 114],
      accent: [232, 122, 58], accent2: [250, 168, 92], ok: [168, 198, 92], err: [236, 84, 74],
      info: [204, 148, 108], plum: [206, 106, 176], selBg: [96, 48, 24], selFg: [255, 236, 214],
    },
  },
  matrix: {
    label: "Matrix",
    about: "green on black, one hue and nothing else",
    dark: true,
    raw: {
      bg: [4, 10, 6], surface: [10, 20, 12], surface2: [16, 30, 18], surface3: [24, 44, 26],
      border: [38, 68, 42], text: [206, 246, 210], muted: [140, 196, 148], faint: [92, 140, 98],
      accent: [92, 224, 118], accent2: [148, 246, 168], ok: [92, 224, 118], err: [236, 132, 96],
      info: [120, 208, 160], plum: [160, 224, 200], selBg: [24, 76, 36], selFg: [222, 255, 226],
    },
  },
  mono: {
    label: "Mono",
    about: "no colour at all, only weight and shape; use it in a log or a pipe",
    dark: true,
    mono: true,
    raw: {
      bg: [0, 0, 0], surface: [24, 24, 24], surface2: [40, 40, 40], surface3: [60, 60, 60],
      border: [110, 110, 110], text: [235, 235, 235], muted: [180, 180, 180], faint: [130, 130, 130],
      accent: [235, 235, 235], accent2: [255, 255, 255], ok: [225, 225, 225], err: [255, 255, 255],
      info: [200, 200, 200], plum: [210, 210, 210], selBg: [70, 70, 70], selFg: [255, 255, 255],
    },
  },
};

export const THEME_NAMES = Object.keys(THEMES);
export const DEFAULT_THEME = "nastik";

// An unknown name falls back rather than throwing, because a theme is cosmetic and
// a typo in a config file should not stop the agent from starting. "auto" picks a
// light palette when the terminal says it has a light background, which is the one
// piece of theme guesswork worth doing.
export function resolveThemeName(name) {
  const key = String(name ?? "").trim().toLowerCase();
  if (THEMES[key]) return key;
  if (key === "auto" || !key) {
    if (!colorLevel) return "mono";
    return prefersLight() ? "paper" : DEFAULT_THEME;
  }
  if (key === "light") return "paper";
  if (key === "dark") return "midnight";
  return DEFAULT_THEME;
}

function prefersLight() {
  const value = String(process.env.COLORFGBG || "");
  // xterm-style COLORFGBG is "fg;bg"; a high background number means a light theme.
  const parts = value.split(";");
  if (parts.length >= 2) {
    const background = Number(parts[parts.length - 1]);
    if (Number.isFinite(background)) return background === 7 || background === 15;
  }
  return /light/i.test(process.env.SUPER_NASTIK_THEME || "");
}

// The palette in hex, for anything that needs a colour as a string rather than as an
// escape — the HTML transcript export, mostly. Mutated in place by setTheme.
export const palette = {};

// The style functions every renderer uses. Mutated in place by setTheme.
export const t = {};

let activeName = DEFAULT_THEME;
let RAW = THEMES[DEFAULT_THEME].raw;
export function activeTheme() { return { name: activeName, ...THEMES[activeName] }; }

function envColorLevel() {
  const { env, stdout } = process;
  if (env.NO_COLOR || env.NODE_DISABLE_COLORS) return 0;
  if (env.FORCE_COLOR === "0") return 0;
  if (env.FORCE_COLOR === "1") return 1;
  if (env.FORCE_COLOR === "2") return 2;
  if (env.FORCE_COLOR === "3" || env.FORCE_COLOR === "true") return 3;
  if (!stdout || !stdout.isTTY) return env.CI ? 1 : 0;
  if (env.COLORTERM === "truecolor" || env.COLORTERM === "24bit") return 3;
  if (env.TERM_PROGRAM === "vscode" || env.TERM_PROGRAM === "Hyper") return 3;
  if (env.WT_SESSION) return 3; // Windows Terminal
  if (process.platform === "win32") return 3; // Win10+ conhost handles VT
  if (/-256(color)?$/i.test(env.TERM || "")) return 2;
  if (/^(screen|xterm|vt100|vt220|rxvt|color|ansi|cygwin|linux)/i.test(env.TERM || "")) return 1;
  return 1;
}

export const colorLevel = envColorLevel();

// 24-bit -> 256 -> 16 colour degradation so the theme survives on dumb terminals.
function ansi256(r, g, b) {
  if (r === g && g === b) {
    if (r < 8) return 16;
    if (r > 248) return 231;
    return Math.round(((r - 8) / 247) * 24) + 232;
  }
  return 16 + 36 * Math.round((r / 255) * 5) + 6 * Math.round((g / 255) * 5) + Math.round((b / 255) * 5);
}

function ansi16(r, g, b) {
  const value = Math.round(Math.max(r, g, b) / 64);
  if (value === 0) return 30;
  const code = 30 + ((Math.round(b / 255) << 2) | (Math.round(g / 255) << 1) | Math.round(r / 255));
  return value >= 3 ? code + 60 : code;
}

function fg([r, g, b]) {
  if (colorLevel >= 3) return `\u001b[38;2;${r};${g};${b}m`;
  if (colorLevel === 2) return `\u001b[38;5;${ansi256(r, g, b)}m`;
  if (colorLevel === 1) return `\u001b[${ansi16(r, g, b)}m`;
  return "";
}

function bg([r, g, b]) {
  if (colorLevel >= 3) return `\u001b[48;2;${r};${g};${b}m`;
  if (colorLevel === 2) return `\u001b[48;5;${ansi256(r, g, b)}m`;
  if (colorLevel === 1) return `\u001b[${ansi16(r, g, b) + 10}m`;
  return "";
}

const RESET = colorLevel ? "\u001b[0m" : "";
const wrap = (open) => (text) => (colorLevel && open ? `${open}${text}${RESET}` : String(text));

// Every style the package draws with, rebuilt from whichever palette is active.
// Keeping it in a function is what makes a live theme switch possible: the same
// roles come out the other side whichever palette went in.
function buildStyles() {
  return {
  reset: RESET,
  text: wrap(fg(RAW.text)),
  muted: wrap(fg(RAW.muted)),
  faint: wrap(fg(RAW.faint)),
  border: wrap(fg(RAW.border)),
  accent: wrap(fg(RAW.accent)),
  accent2: wrap(fg(RAW.accent2)),
  ok: wrap(fg(RAW.ok)),
  err: wrap(fg(RAW.err)),
  warn: wrap(fg(RAW.accent)),
  info: wrap(fg(RAW.info)),
  plum: wrap(fg(RAW.plum)),
  bold: wrap(colorLevel ? "\u001b[1m" : ""),
  dim: wrap(colorLevel ? "\u001b[2m" : ""),
  italic: wrap(colorLevel ? "\u001b[3m" : ""),
  underline: wrap(colorLevel ? "\u001b[4m" : ""),
  inverse: wrap(colorLevel ? "\u001b[7m" : ""),
  strike: wrap(colorLevel ? "\u001b[9m" : ""),
  select: wrap(`${bg(RAW.selBg)}${fg(RAW.selFg)}`),
  addLine: wrap(fg(RAW.ok)),
  delLine: wrap(fg(RAW.err)),
  code: wrap(fg(RAW.accent2)),
  onSurface: wrap(`${bg(RAW.surface2)}${fg(RAW.text)}`),
  onBar: wrap(`${bg(RAW.surface3)}${fg(RAW.muted)}`),
  pill: (text, tone = "accent") => (colorLevel ? `${bg(RAW.surface3)}${fg(RAW[tone] || RAW.accent)} ${text} ${RESET}` : `[${text}]`),
  headline: (text) => (colorLevel ? `\u001b[1m${fg(RAW.accent2)}${text}${RESET}` : String(text)),
  tag: (text) => (colorLevel ? `${bg(RAW.surface3)}${fg(RAW.accent2)} ${text} ${RESET}` : `[${text}]`),
  };
}

// Switch the active theme. Returns the name that was actually applied, which is not
// always the one asked for: an unknown name falls back to the default, and a terminal
// with no colour gets mono whatever the config says, because a palette drawn without
// colour is only a palette of bold and dim.
export function setTheme(name) {
  const wanted = resolveThemeName(name);
  activeName = colorLevel ? wanted : "mono";
  RAW = THEMES[activeName].raw;
  for (const key of Object.keys(palette)) delete palette[key];
  for (const [key, value] of Object.entries(RAW)) {
    palette[key] = `#${value.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
  }
  Object.assign(t, buildStyles());
  return activeName;
}

setTheme(process.env.SUPER_NASTIK_THEME || DEFAULT_THEME);

export const glyph = {
  bullet: "●",
  arrow: "›",
  play: "⏵",
  check: "✔",
  cross: "✘",
  warn: "▲",
  dot: "·",
  ellipsis: "…",
  pipe: "│",
  tee: "├",
  corner: "└",
  dash: "─",
  topLeft: "╭",
  topRight: "╮",
  bottomLeft: "╰",
  bottomRight: "╯",
  block: "▌",
  barFull: "█",
  barEmpty: "░",
  barHalf: "▄",
  heavyDash: "━",
  crossTee: "┼",
  downTee: "┬",
  up: "↑",
  down: "↓",
  star: "★",
  lock: "▣",
  sparks: ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"],
  spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
};

// Whether the drawing characters above survived, so a renderer can pick a layout
// that reads well either way rather than only substituting one character for another.
export let unicode = true;

// Legacy consoles (raw cmd.exe with a non-UTF codepage) mangle box drawing.
if (process.platform === "win32" && !process.env.WT_SESSION && !process.env.TERM_PROGRAM) {
  unicode = false;
  Object.assign(glyph, {
    bullet: "*", arrow: ">", play: ">", check: "+", cross: "x", warn: "!",
    dot: ".", pipe: "|", tee: "+", corner: "+", dash: "-",
    topLeft: "+", topRight: "+", bottomLeft: "+", bottomRight: "+", block: "|",
    barFull: "#", barEmpty: ".", barHalf: "=", heavyDash: "=",
    crossTee: "+", downTee: "+", up: "^", down: "v", star: "*", lock: "#",
    sparks: ["_", ".", ".", "-", "-", "=", "=", "#"],
    spinner: ["-", "\\", "|", "/"],
  });
}

const ANSI_PATTERN = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g;

export function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, "");
}

export function width(text) {
  // Good-enough display width: ANSI stripped, wide CJK/emoji counted as 2.
  const plain = stripAnsi(text);
  let total = 0;
  for (const char of plain) {
    const code = char.codePointAt(0);
    if (code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) continue;
    total += code >= 0x1100 &&
      (code <= 0x115f || code === 0x2329 || code === 0x232a ||
        (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
        (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) ||
        (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1f64f) ||
        (code >= 0x1f900 && code <= 0x1f9ff) || (code >= 0x20000 && code <= 0x3fffd))
      ? 2
      : 1;
  }
  return total;
}

// One place for the two escapes every renderer needs, so no other module has to
// spell them out. Source in this package must carry escapes as text, never as raw
// bytes, or grep starts calling the file binary; importing these keeps that easy.
export const ESC = "\u001b";
export const CSI = `${ESC}[`;
const SGR_RESET = `${CSI}0m`;

// Soft-wrap styled text to a display width, carrying the active styling across the
// break. Written for the scrollback viewport, where a line has already been given
// its colours and must be shown at whatever width the window happens to be now.
// Returns at least one row, so an empty line still occupies a row.
export function wrapAnsi(text, limit) {
  const source = String(text ?? "").replace(/\r/g, "").replace(/\t/g, "    ");
  const max = Math.max(1, Math.floor(limit) || 1);
  if (!source) return [""];

  const rows = [];
  let open = []; // the SGR sequences still in force, in the order they arrived
  let row = "";
  let used = 0;

  const flush = () => {
    rows.push(open.length ? `${row}${SGR_RESET}` : row);
    row = open.join("");
    used = 0;
  };

  const pattern = new RegExp(ANSI_PATTERN.source, "g");
  let index = 0;
  while (index < source.length) {
    pattern.lastIndex = index;
    const match = pattern.exec(source);
    if (match && match.index === index) {
      // An escape costs no width. Remember it so the next row can reopen it.
      const code = match[0];
      if (/\[0?m$/.test(code)) open = [];
      else if (/m$/.test(code)) open.push(code);
      row += code;
      index += code.length;
      continue;
    }
    const char = String.fromCodePoint(source.codePointAt(index));
    const size = width(char);
    if (used + size > max && used > 0) flush();
    row += char;
    used += size;
    index += char.length;
  }
  rows.push(open.length ? `${row}${SGR_RESET}` : row);
  return rows;
}

// How many rows a line will occupy once wrapped. Cheaper than wrapping it, which
// matters because the viewport measures far more lines than it ever draws.
export function rowsNeeded(text, limit) {
  const max = Math.max(1, Math.floor(limit) || 1);
  const size = width(String(text ?? "").replace(/\r/g, "").replace(/\t/g, "    "));
  return size <= max ? 1 : Math.ceil(size / max);
}

export default {
  palette, t, glyph, stripAnsi, width, wrapAnsi, rowsNeeded, colorLevel, ESC, CSI,
  THEMES, THEME_NAMES, DEFAULT_THEME, setTheme, activeTheme, resolveThemeName,
};
