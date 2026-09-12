// Repair layer: small local models get the intent right and the details wrong.
// Everything here fixes shape, never meaning — a repaired call does exactly what the
// model asked for, spelled the way the tool expects.

// Names models reach for instead of the real ones. Only applied when the real key is
// missing from the call and does exist in that tool's schema, so nothing is invented.
const ALIASES = new Map([
  ["path", ["file_path", "filepath", "filename", "file", "file_name", "target", "target_file"]],
  ["content", ["contents", "text", "file_text", "body", "data", "source", "code"]],
  ["old_string", ["old_str", "old", "search", "find", "from", "original"]],
  ["new_string", ["new_str", "new", "replace", "replacement", "to", "updated"]],
  ["command", ["cmd", "shell", "script", "run", "cmdline", "command_line"]],
  ["patch", ["diff", "unified_diff", "patch_text", "diff_text"]],
  ["edits", ["changes", "replacements", "operations", "ops"]],
  ["name", ["symbol", "symbol_name", "identifier", "function_name", "class_name"]],
  ["url", ["link", "uri", "address", "href"]],
  ["pattern", ["regex", "regexp", "query", "search_pattern", "glob_pattern"]],
  ["destination", ["dest", "to_path", "new_path", "target_path"]],
  ["line", ["line_number", "lineno", "at", "at_line"]],
  ["recursive", ["recurse", "force"]],
  ["replace_all", ["all", "global", "replace_every"]],
  ["max_chars", ["max_characters", "limit", "chars"]],
  ["cwd", ["directory", "dir", "working_dir", "working_directory", "folder"]],
]);

// A JSON object hiding inside a string, which is how several runtimes hand over arguments.
function unwrapJson(value) {
  if (!value || typeof value !== "string") return null;
  const raw = value.trim();
  if (!(raw.startsWith("{") && raw.endsWith("}"))) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { /* fall through */ }
  try {
    const repaired = raw
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/([{,]\s*)'([^'\n]*)'\s*:/g, '$1"$2":')
      .replace(/:\s*'([^'\n]*)'/g, ': "$1"');
    const parsed = JSON.parse(repaired);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

const TRUE_WORDS = new Set(["true", "yes", "y", "on", "1"]);
const FALSE_WORDS = new Set(["false", "no", "n", "off", "0"]);

// Coerce a value to the type the schema asks for. Anything ambiguous is left alone,
// so the tool's own validation still gets the last word.
function coerce(value, spec) {
  const type = spec?.type;
  if (!type || value === null || value === undefined) return value;
  if (type === "boolean" && typeof value !== "boolean") {
    const word = String(value).trim().toLowerCase();
    if (TRUE_WORDS.has(word)) return true;
    if (FALSE_WORDS.has(word)) return false;
    return value;
  }
  if ((type === "integer" || type === "number") && typeof value !== "number") {
    const raw = String(value).trim();
    if (!/^-?\d+(\.\d+)?$/.test(raw)) return value;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? (type === "integer" ? Math.trunc(parsed) : parsed) : value;
  }
  if (type === "integer" && typeof value === "number" && !Number.isInteger(value)) return Math.trunc(value);
  if (type === "string" && typeof value !== "string") {
    return typeof value === "object" ? value : String(value);
  }
  if (type === "array" && !Array.isArray(value)) {
    const unwrapped = typeof value === "string" ? tryArray(value) : null;
    return unwrapped || value;
  }
  return value;
}

function tryArray(raw) {
  const text = raw.trim();
  if (!(text.startsWith("[") && text.endsWith("]"))) return null;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

// Rewrite one tool call's arguments into the shape the tool declares.
// Returns the arguments plus a note for every repair, so the fixes can be surfaced.
export function normalizeArgs(tool, rawArgs) {
  const notes = [];
  const schema = tool?.parameters?.properties || {};
  const known = new Set(Object.keys(schema));

  let args = rawArgs;
  if (typeof args === "string") {
    const unwrapped = unwrapJson(args);
    if (unwrapped) { args = unwrapped; notes.push("arguments arrived as a JSON string"); }
    else return { args: {}, notes: ["arguments were an unparseable string and were dropped"] };
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return { args: {}, notes };
  args = { ...args };

  // Some runtimes nest the real arguments one level down.
  for (const key of ["arguments", "args", "input", "parameters", "params"]) {
    if (known.has(key)) continue;
    const nested = args[key] && typeof args[key] === "object" && !Array.isArray(args[key])
      ? args[key]
      : unwrapJson(args[key]);
    if (nested && Object.keys(nested).some((name) => known.has(name))) {
      delete args[key];
      args = { ...nested, ...args };
      notes.push(`unwrapped nested "${key}"`);
    }
  }
  if (typeof args._raw === "string" && known.size) {
    const unwrapped = unwrapJson(args._raw);
    if (unwrapped) { delete args._raw; args = { ...unwrapped, ...args }; notes.push("recovered arguments from malformed JSON"); }
  }

  for (const [canonical, spellings] of ALIASES) {
    if (!known.has(canonical) || args[canonical] !== undefined) continue;
    const found = spellings.find((spelling) => args[spelling] !== undefined);
    if (!found) continue;
    args[canonical] = args[found];
    delete args[found];
    notes.push(`renamed "${found}" to "${canonical}"`);
  }

  for (const [key, value] of Object.entries(args)) {
    if (!schema[key]) continue;
    const fixed = coerce(value, schema[key]);
    if (fixed !== value) { args[key] = fixed; notes.push(`coerced "${key}" to ${schema[key].type}`); }
  }
  return { args, notes };
}

// Finish reasons that mean the model ran out of room rather than out of things to say.
const LENGTH_REASONS = new Set(["length", "max_tokens", "max_output_tokens", "token_limit", "limit", "truncated"]);

// Did the reply stop in the middle of something? Only confident signals count: a false
// positive costs the user a wasted round trip.
export function detectTruncation(text, finishReason) {
  const reason = String(finishReason ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (LENGTH_REASONS.has(reason)) return { truncated: true, why: "the reply hit the output token limit" };

  const body = String(text ?? "");
  if (!body.trim()) return { truncated: false, why: "" };

  const fences = body.match(/^[ \t]*(`{3,}|~{3,})/gm) || [];
  if (fences.length % 2 === 1) return { truncated: true, why: "a code block was opened and never closed" };

  const lines = body.replace(/\s+$/, "").split("\n");
  const last = lines[lines.length - 1] || "";
  if (/[,{([]\s*$/.test(last) && lines.length > 3) {
    return { truncated: true, why: "the last line ends mid-expression" };
  }
  return { truncated: false, why: "" };
}

// Elisions a model leaves behind when it summarises instead of writing the code.
// Deliberately narrow: each pattern has to be something no real source line would be.
const PLACEHOLDER_PATTERNS = [
  /^[ \t]*(?:\/\/|#|--|;)[ \t]*(?:\.\.\.[ \t]*)?(?:the[ \t]+)?(?:rest|remainder)[ \t]+(?:of|stays|remains|is)\b.*$/im,
  /^[ \t]*(?:\/\/|#|--|;)[ \t]*(?:\.\.\.[ \t]*)?(?:remaining|existing|previous|original)[ \t]+(?:code|content|lines|implementation|methods|functions)\b.*$/im,
  /^[ \t]*(?:\/\/|#|--|;)[ \t]*(?:\.\.\.[ \t]*)?(?:unchanged|as[ \t]+before|same[ \t]+as[ \t]+(?:above|before))\b.*$/im,
  /^[ \t]*(?:\/\/|#|--|;)[ \t]*(?:\.\.\.[ \t]*)?omitted[ \t]+for[ \t]+brevity\b.*$/im,
  /^[ \t]*(?:\/\/|#|--|;)[ \t]*(?:\.\.\.[ \t]*)?(?:implementation|logic|code|body)[ \t]+(?:goes[ \t]+)?here\b.*$/im,
  /^[ \t]*(?:\/\/|#|--|;)[ \t]*truncated\b.*$/im,
  /^[ \t]*(?:\.\.\.|…)[ \t]*$/m,
  /^[ \t]*(?:\/\/|#|--|;)[ \t]*(?:\.\.\.|…)[ \t]*$/m,
  /^[ \t]*<!--[ \t]*\.\.\.[ \t]*-->[ \t]*$/m,
];

// Prose is allowed to trail off; source is not.
const PROSE_EXT = new Set([".md", ".markdown", ".txt", ".rst", ".adoc", ".log", ".csv", ".tsv"]);

function extensionOf(name) {
  const base = String(name ?? "").replace(/\\/g, "/").split("/").pop() || "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

// Find the places where a model described code instead of writing it.
// Returns one entry per offending line: { line, text, kind }.
export function findPlaceholders(name, content) {
  if (PROSE_EXT.has(extensionOf(name))) return [];
  const body = String(content ?? "");
  if (!body.trim()) return [];
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const found = [];
  lines.forEach((line, index) => {
    if (line.length > 200) return;
    const pattern = PLACEHOLDER_PATTERNS.find((candidate) => new RegExp(candidate.source, "i").test(line));
    if (pattern) found.push({ line: index + 1, text: line.trim().slice(0, 120) });
  });
  return found;
}

// The message a write tool shows when it refuses a summarised file.
export function placeholderRefusal(name, found) {
  const shown = found.slice(0, 5).map((entry) => `  line ${entry.line}: ${entry.text}`);
  return [
    `${name} was not written: it contains ${found.length} placeholder${found.length === 1 ? "" : "s"} instead of real code.`,
    ...shown,
    found.length > shown.length ? `  … and ${found.length - shown.length} more` : "",
    "Write the file out in full, with every line of code present. If you only need to change part of a file,",
    "use edit_file or multi_edit so the untouched parts stay as they are. If that line is genuinely the code",
    "you meant to write, pass allow_incomplete: true.",
  ].filter(Boolean).join("\n");
}

// Failures worth trying again: the network wobbled or the server is busy.
// A 400, a bad API key or a missing model is never retried — that would just waste the user's time.
const TRANSIENT = /(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|network|fetch failed|terminated|premature close|\b(?:429|500|502|503|504)\b|overloaded|rate.?limit|too many requests|temporarily unavailable|try again)/i;

export function isTransient(error) {
  if (!error) return false;
  if (error.name === "AbortError") return false;
  return TRANSIENT.test(`${error.code || ""} ${error.message || ""}`);
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { signal?.removeEventListener?.("abort", stop); resolve(); }, ms);
  function stop() { clearTimeout(timer); reject(new Error("cancelled")); }
  signal?.addEventListener?.("abort", stop, { once: true });
});

// Run fn, and give a flaky provider a second and third chance with growing gaps.
export async function withRetry(fn, { attempts = 3, baseDelayMs = 700, signal, onRetry } = {}) {
  const total = Math.max(1, Math.min(Number(attempts) || 3, 6));
  let lastError;
  for (let attempt = 1; attempt <= total; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (signal?.aborted || attempt === total || !isTransient(error)) throw error;
      const wait = Math.round(baseDelayMs * 2 ** (attempt - 1) * (0.85 + Math.random() * 0.3));
      onRetry?.({ attempt, of: total, waitMs: wait, error });
      await sleep(wait, signal);
    }
  }
  throw lastError;
}

export default {
  normalizeArgs,
  detectTruncation,
  findPlaceholders,
  placeholderRefusal,
  isTransient,
  withRetry,
};
