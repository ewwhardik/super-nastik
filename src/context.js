// Context engine: spend as few tokens as possible on the same amount of understanding.
// Nothing here changes what the model is told, only how much room the telling takes up.
import { isUnlimited } from "./config.js";
import { contextWindowFor, isLocalConfig, isReasoningModel } from "./providers.js";

// What to assume when nothing has said how large the window is. Every real answer comes
// from the setting, from the machine measurement in tune.js, or from the provider's own
// published window; this is only the floor under all three.
export const DEFAULT_WINDOW = 16384;

// Rough but stable: four characters to a token, with a nudge for punctuation-heavy code.
// A real tokeniser would cost a dependency, which this project does not take.
export function estimateTokens(text) {
  const body = String(text ?? "");
  if (!body) return 0;
  let symbols = 0;
  for (let i = 0; i < body.length; i += 1) {
    const code = body.charCodeAt(i);
    if (code > 32 && (code < 48 || (code > 57 && code < 65) || (code > 90 && code < 97 && code !== 95) || code > 122)) {
      symbols += 1;
    }
  }
  return Math.max(1, Math.ceil(body.length / 4 + symbols / 8));
}

export function messageTokens(message) {
  if (!message) return 0;
  let total = estimateTokens(message.content || "") + 4; // the role and framing cost something too
  if (message.tool_calls?.length) {
    for (const call of message.tool_calls) total += estimateTokens(`${call.name}${JSON.stringify(call.args || {})}`) + 6;
  }
  if (message.name) total += 2;
  return total;
}

export function conversationTokens(messages) {
  return (messages || []).reduce((sum, message) => sum + messageTokens(message), 0);
}

// How much of the window is actually ours to fill. An unlimited window is reported as
// unlimited rather than as a very large number, so nothing downstream divides by it,
// prints a percentage of it, or trims a transcript to fit inside it.
export function contextBudget(config = {}) {
  if (isUnlimited(config.numCtx)) {
    return { window: Infinity, reply: Infinity, usable: Infinity, unlimited: true };
  }
  let window;
  if (Number.isFinite(config.window) && config.window > 0) {
    window = Math.max(2048, Math.floor(config.window));
  } else if (config.sources?.numCtx && config.sources.numCtx !== "default" && config.sources.numCtx !== "auto") {
    window = Math.max(2048, Number(config.numCtx) || DEFAULT_WINDOW);
  } else if (config.model || config.provider || config.kind) {
    const cap = contextWindowFor(config);
    window = Number.isFinite(cap) && cap > 0 ? cap : Math.max(2048, Number(config.numCtx) || DEFAULT_WINDOW);
  } else {
    window = Math.max(2048, Number(config.numCtx) || DEFAULT_WINDOW);
  }

  // Dynamic reply allocation: allocate ample generation and reasoning room for modern models
  const asked = isUnlimited(config.maxTokens) ? 0 : Number(config.maxTokens);
  let reply;
  if (asked > 0) {
    reply = asked;
  } else {
    const modelName = String(config.model || "").toLowerCase();
    const isReasoning = Boolean(config.thinking) || isReasoningModel(modelName) || /(claude-3-7|deepseek-reasoner|o1|o3|o4)/.test(modelName);
    if (isReasoning) {
      reply = Math.min(65536, Math.max(4096, Math.round(window * 0.25)));
    } else if (window >= 65536) {
      reply = Math.min(16384, Math.max(2048, Math.round(window * 0.15)));
    } else {
      reply = Math.min(2048, Math.round(window * 0.2));
    }
  }
  const usable = Math.max(1024, window - reply - 256);
  return { window, reply, usable, unlimited: false };
}

const POINTER = "[the same call was made again later in this conversation; its result is shown there in full]";

function fingerprint(message) {
  return `${message.name || ""}:${estimateTokens(message.content || "")}:${String(message.content || "").slice(0, 200)}`;
}

// Trim a tool result down with structure-aware semantic preservation (diffs, stack traces, signatures)
export function shrink(content, keep) {
  const body = String(content ?? "");
  if (body.length <= keep) return body;

  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length <= 3) {
    const head = Math.round(keep * 0.7);
    const tail = keep - head;
    const dropped = body.length - head - tail;
    return `${body.slice(0, head)}\n[${dropped} characters of this older tool result were dropped to save context]\n${body.slice(-tail)}`;
  }

  const headTargetChars = Math.round(keep * 0.65);
  const tailTargetChars = Math.round(keep * 0.25);

  const headLines = [];
  let headChars = 0;
  let i = 0;
  while (i < lines.length && (headChars + lines[i].length + 1 <= headTargetChars || headLines.length < 2)) {
    headLines.push(lines[i]);
    headChars += lines[i].length + 1;
    i++;
  }

  const tailLines = [];
  let tailChars = 0;
  let j = lines.length - 1;
  while (j >= i && (tailChars + lines[j].length + 1 <= tailTargetChars || tailLines.length < 2)) {
    tailLines.unshift(lines[j]);
    tailChars += lines[j].length + 1;
    j--;
  }

  // Preserve critical structural lines from the middle segment if budget permits
  const middleLines = lines.slice(i, j + 1);
  const preservedMiddle = [];
  let middleChars = 0;
  const maxMiddleChars = Math.max(0, keep - headChars - tailChars);

  if (maxMiddleChars > 120 && middleLines.length > 0) {
    for (const line of middleLines) {
      const isCritical = /^(?:@@|[-+]{3}\s|Error:|Exception:|Traceback|FATAL|\s+at\s|FAIL\s|export\s|import\s|class\s|def\s)/.test(line);
      if (isCritical && middleChars + line.length + 1 <= maxMiddleChars) {
        preservedMiddle.push(line);
        middleChars += line.length + 1;
        if (preservedMiddle.length >= 6) break;
      }
    }
  }

  const totalKeptChars = headChars + tailChars + middleChars;
  const droppedChars = body.length - totalKeptChars;
  const droppedLines = lines.length - headLines.length - tailLines.length - preservedMiddle.length;

  const middleNote = `\n[... ${droppedLines > 0 ? `${droppedLines} lines / ` : ""}${droppedChars} characters of this older tool result were dropped to save context ...]\n`;

  if (preservedMiddle.length > 0) {
    return `${headLines.join("\n")}${middleNote}[preserved key signatures/errors from dropped segment:]\n${preservedMiddle.join("\n")}\n${tailLines.join("\n")}`;
  }

  return `${headLines.join("\n")}${middleNote}${tailLines.join("\n")}`;
}

// Reduce the transcript to fit the window, in order of least harm:
//   1. collapse tool results that are repeated later in the transcript
//   2. shrink tool results from earlier rounds, oldest and largest first
//   3. drop the oldest exchanges, always keeping the first request and the recent tail
// The caller's own history is never modified; this returns a copy to put on the wire.
export function optimizeContext(messages, { system = "", config = {}, keepRecent = 6 } = {}) {
  const budget = contextBudget(config);
  const systemTokens = estimateTokens(system);
  const target = Math.max(512, budget.usable - systemTokens);
  const before = conversationTokens(messages);
  const notes = [];
  let working = (messages || []).map((message) => ({ ...message }));

  // Nothing to fit into, so nothing below is worth doing. Every pass after this point
  // exists only to make a transcript smaller than a window, and each of them walks the
  // whole conversation — the dropping pass re-counts it on every step — which on a long
  // session is the slowest thing that happens between two keystrokes. This is where an
  // unlimited window buys its speed: the transcript goes out as it stands.
  //
  // The orphan repair is the one pass kept, because it is not about size. A round
  // stopped with Esc leaves tool calls with no results in the history, and most
  // providers reject that shape outright, so the next turn would fail rather than merely
  // be large. It is a single walk over the messages and it changes nothing when the
  // transcript is already legal.
  if (budget.unlimited) {
    working = repairOrphans(working);
    const after = conversationTokens(working);
    return {
      messages: working,
      stats: {
        before, after, saved: Math.max(0, before - after), systemTokens, target: Infinity, ...budget, skipped: true,
        notes: [`nothing was trimmed: numCtx is unlimited, so the whole ${working.length}-message transcript was sent`],
      },
    };
  }

  // Read the same file three times and the model needs it once. The newest copy is the
  // one kept, so trimming the older end of the conversation can never leave a dangling
  // pointer to text that is no longer there.
  const newest = new Map();
  for (let index = working.length - 1; index >= 0; index -= 1) {
    const message = working[index];
    if (message.role !== "tool" || (message.content || "").length < 200) continue;
    const key = fingerprint(message);
    if (!newest.has(key)) { newest.set(key, index); continue; }
    message.content = POINTER;
    message.deduped = true;
  }
  const deduped = working.filter((message) => message.deduped).length;
  for (const message of working) delete message.deduped;
  if (deduped) notes.push(`collapsed ${deduped} repeated tool result${deduped === 1 ? "" : "s"}`);

  const protectedFrom = Math.max(0, working.length - keepRecent);

  if (conversationTokens(working) > target) {
    const older = working
      .map((message, index) => ({ message, index }))
      .filter((entry) => entry.index < protectedFrom && entry.message.role === "tool")
      .sort((a, b) => (b.message.content || "").length - (a.message.content || "").length);
    let shrunk = 0;
    for (const entry of older) {
      if (conversationTokens(working) <= target) break;
      const keep = Math.max(300, Math.round((entry.message.content || "").length * 0.25));
      if ((entry.message.content || "").length <= keep) continue;
      entry.message.content = shrink(entry.message.content, keep);
      shrunk += 1;
    }
    if (shrunk) notes.push(`shortened ${shrunk} older tool result${shrunk === 1 ? "" : "s"}`);
  }

  let dropped = 0;
  while (conversationTokens(working) > target && working.length > keepRecent + 1) {
    // Keep the first user message: it is the request everything else hangs off.
    const cutAt = working[0]?.role === "user" ? 1 : 0;
    if (cutAt >= working.length - keepRecent) break;
    working.splice(cutAt, 1);
    dropped += 1;
  }
  if (dropped) notes.push(`dropped ${dropped} of the oldest message${dropped === 1 ? "" : "s"}`);

  working = repairOrphans(working);
  const after = conversationTokens(working);
  return {
    messages: working,
    stats: { before, after, saved: Math.max(0, before - after), systemTokens, target, ...budget, notes },
  };
}

// Dropping messages can leave a tool result with no call, or a call with no result.
// Most providers reject that outright, so put the transcript back into a legal shape.
export function repairOrphans(messages) {
  const announced = new Set();
  for (const message of messages) {
    if (message.role === "assistant" && message.tool_calls?.length) {
      for (const call of message.tool_calls) announced.add(call.id);
    }
  }
  const answered = new Set(messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id));
  const kept = messages.filter((message) => message.role !== "tool" || announced.has(message.tool_call_id));
  return kept.map((message) => {
    if (message.role !== "assistant" || !message.tool_calls?.length) return message;
    const calls = message.tool_calls.filter((call) => answered.has(call.id));
    if (calls.length === message.tool_calls.length) return message;
    if (!calls.length) {
      const { tool_calls: _unused, ...rest } = message;
      return { ...rest, content: message.content || "(tool calls from an earlier round were dropped to save context)" };
    }
    return { ...message, tool_calls: calls };
  });
}

// ─── compaction ─────────────────────────────────────────────────────────────────

// optimizeContext trims the copy that goes on the wire; compaction rewrites the history
// itself, turning the older part into prose so what was learned survives after the
// messages that taught it are gone. These two helpers decide only *where* to cut and
// *when*; the summarising itself needs a model, so it lives on the agent.
export const COMPACT_KEEP_RECENT = 6;

// How full the window may get before compaction runs, as a fraction. Clamped to the
// same range the setting advertises, so a hand-edited config cannot ask for 0.01 and
// compact on every turn.
export function compactAtOf(config = {}) {
  const wanted = Number(config?.compactAt);
  if (!Number.isFinite(wanted) || wanted <= 0) return 0.8;
  return Math.min(0.99, Math.max(0.3, wanted));
}

// Where to cut: everything before the boundary is summarised, everything from it
// onwards is kept word for word. The boundary steps forward over tool results,
// because a result whose call has been summarised away is a message most providers
// reject outright, and repairOrphans catches anything that rule misses.
export function compactionPlan(messages, { keepRecent = COMPACT_KEEP_RECENT } = {}) {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const keep = Math.max(0, Math.floor(Number(keepRecent) || 0));
  let cut = Math.max(0, list.length - keep);
  while (cut < list.length && list[cut].role === "tool") cut += 1;
  const older = list.slice(0, cut);
  const kept = repairOrphans(list.slice(cut));
  return {
    cut,
    older,
    kept,
    tokens: { older: conversationTokens(older), kept: conversationTokens(kept) },
  };
}

// The older half of the conversation as plain text for the summariser. Each message is
// clipped, because a summary of a 200k-token transcript cannot itself be sent in one
// request, and the head of a message is where its point almost always is.
export function transcriptFor(messages, { perMessage = 400, maxChars = 24000 } = {}) {
  const lines = [];
  let total = 0;
  for (const message of messages || []) {
    const body = String(message?.content ?? "").replace(/\s+/g, " ").trim()
      || (message?.tool_calls?.length ? `(called ${message.tool_calls.map((call) => call.name).join(", ")})` : "");
    if (!body) continue;
    const clipped = body.length > perMessage ? `${body.slice(0, perMessage)}…` : body;
    const line = `${message.role}${message.name ? ` (${message.name})` : ""}: ${clipped}`;
    total += line.length + 1;
    if (total > maxChars) { lines.push("[earlier messages were left out of this summary request to keep it inside one window]"); break; }
    lines.push(line);
  }
  return lines.join("\n");
}

// A one-line summary of where the window is going, for /context and the status bar.
// Native tool schemas travel outside the messages, so they are counted separately
// or they look free when they are not.
export function contextReport(messages, { system = "", config = {}, schemas = null } = {}) {
  const budget = contextBudget(config);
  const systemTokens = estimateTokens(system);
  const schemaTokens = schemas ? estimateTokens(typeof schemas === "string" ? schemas : JSON.stringify(schemas)) : 0;
  const parts = { system: systemTokens, schemas: schemaTokens, user: 0, assistant: 0, tools: 0 };
  for (const message of messages || []) {
    const size = messageTokens(message);
    if (message.role === "user") parts.user += size;
    else if (message.role === "assistant") parts.assistant += size;
    else if (message.role === "tool") parts.tools += size;
  }
  const used = parts.system + parts.schemas + parts.user + parts.assistant + parts.tools;
  // A percentage of an unlimited window is not a number, and printing one would invent a
  // limit the session does not have. null is the honest answer, and every surface that
  // draws a meter checks `unlimited` before it reaches for it.
  const percent = budget.unlimited ? null : Math.min(100, Math.round((used / budget.window) * 100));
  return { ...budget, used, parts, percent, messages: (messages || []).length };
}

export default {
  estimateTokens,
  messageTokens,
  conversationTokens,
  contextBudget,
  optimizeContext,
  repairOrphans,
  contextReport,
  compactionPlan,
  compactAtOf,
  transcriptFor,
  shrink,
  COMPACT_KEEP_RECENT,
  DEFAULT_WINDOW,
};
