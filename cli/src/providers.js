// Providers: one small adapter per wire protocol (Ollama, OpenAI chat completions,
// Anthropic messages, Google Gemini), plus the plumbing they all share.
//
// The adapters stay thin on purpose. Everything that is the same for every vendor
// lives here once: a request timeout that can be aborted, retries that honour a
// Retry-After header, stream parsers that survive a chunk split in the middle of a
// line, one normalised usage shape, and error text that names the provider and the
// fix instead of echoing a raw HTTP body. That way adding a vendor is a table entry
// rather than a new pile of edge cases, and the agent loop never branches on vendor.
import { isUnlimited } from "./config.js";

const DEFAULT_TIMEOUT = 600_000; // a long reasoning turn can genuinely take minutes
const PROBE_TIMEOUT = 10_000; // health and model listing should fail fast instead

function joinUrl(base, suffix) {
  return `${String(base || "").replace(/\/+$/, "")}${suffix}`;
}

function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clip(text, limit = 240) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}...` : line;
}

// Models answer with a JSON string that is occasionally not quite JSON. A trailing
// comma or single quotes should not cost the user a whole round trip, so repair the
// cheap mistakes and keep the raw text when even that fails.
function parseArguments(value) {
  if (value && typeof value === "object") return value;
  const raw = String(value ?? "").trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { /* fall through */ }
  const repaired = raw.replace(/,\s*([}\]])/g, "$1").replace(/'/g, '"');
  try { return JSON.parse(repaired); } catch { return { _raw: raw }; }
}

let callSeed = 0;
const nextCallId = () => `call_${Date.now().toString(36)}_${(callSeed += 1)}`;

const EPHEMERAL = { type: "ephemeral" };

// ─── streaming ──────────────────────────────────────────────────────────────────

// One parser for both streaming styles we meet in the wild: server-sent events
// ("data: {...}" separated by blank lines) and newline-delimited JSON. A socket is
// free to hand us half a line, so bytes are buffered until a newline actually
// arrives; a lone "[DONE]" ends the stream rather than being parsed as JSON.
export function createStreamParser({ mode = "sse", onEvent, onDone } = {}) {
  let buffer = "";
  let finished = false;
  const data = [];

  function flush() {
    if (!data.length) return;
    const payload = data.join("\n").trim();
    data.length = 0;
    if (!payload) return;
    if (payload === "[DONE]") { finished = true; onDone?.(); return; }
    let event;
    try { event = JSON.parse(payload); } catch { return; }
    onEvent?.(event);
  }

  function takeLine(raw) {
    const line = raw.replace(/\r$/, "");
    if (mode === "ndjson") {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed === "[DONE]") { finished = true; onDone?.(); return; }
      let event;
      try { event = JSON.parse(trimmed); } catch { return; }
      onEvent?.(event);
      return;
    }
    if (!line.trim()) { flush(); return; } // a blank line closes one event
    if (line.startsWith(":")) return; // a comment, usually a keep-alive ping
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
  }

  return {
    push(chunk) {
      buffer += String(chunk ?? "");
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const part of parts) takeLine(part);
    },
    end() {
      if (buffer) { const rest = buffer; buffer = ""; takeLine(rest); }
      flush();
    },
    get done() { return finished; },
  };
}

// Feed a response body through a parser. Some test servers and some proxies answer
// a stream request with one plain body, so a missing reader is handled rather than
// treated as a failure.
async function drain(response, parser) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    parser.push(await response.text());
    parser.end();
    return;
  }
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
      if (parser.done) break;
    }
    parser.push(decoder.decode());
  } finally {
    try { await reader.cancel(); } catch { /* the stream was already closed */ }
  }
  parser.end();
}

// ─── errors ─────────────────────────────────────────────────────────────────────

// One line, naming the provider and the thing to change. A raw provider body is
// appended in brackets when it says something useful, but never on its own: "401
// Unauthorized" tells the user nothing about which key to set.
export function explainFailure({ status, statusText = "", detail = "", label = "The provider", baseUrl = "", model = "", keyEnv = "" } = {}) {
  const note = detail ? ` (${clip(detail)})` : "";
  const setKey = keyEnv ? `Set ${keyEnv} in your environment` : "Set the API key with /config apiKey";
  switch (Number(status)) {
    case 400:
    case 422:
      return `${label} rejected the request as malformed. Check the model name "${model}" and any custom settings.${note}`;
    case 401:
      return `${label} rejected the API key. ${setKey}, then run /health.${note}`;
    case 403:
      return `${label} accepted the key but refused this request. The key may lack access to "${model}", or the region may be blocked.${note}`;
    case 404:
      return `${label} has no such endpoint or model. Check baseUrl "${baseUrl}" and model "${model}".${note}`;
    case 408:
      return `${label} timed out before answering. Try again, or lower numCtx so the request is smaller.${note}`;
    case 413:
      return `${label} says the request is too large. Lower numCtx or maxTokens.${note}`;
    case 429:
      return `${label} is rate limiting this key. Wait a moment, slow the loop down, or use a smaller model.${note}`;
    default:
      break;
  }
  if (status >= 500) return `${label} is having trouble on its side (${status} ${statusText}). Retrying usually fixes it.${note}`;
  return `${label} returned ${status} ${statusText}.${note}`;
}

// Pull the human part out of an error body, whatever shape the vendor chose.
function detailOf(text) {
  const raw = String(text ?? "");
  try {
    const parsed = JSON.parse(raw);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    const error = first?.error ?? first;
    if (typeof error === "string") return error;
    return String(error?.message || first?.message || first?.detail || raw);
  } catch {
    return raw.slice(0, 500);
  }
}

async function httpError(response, meta) {
  const body = await response.text().catch(() => "");
  const detail = detailOf(body);
  const error = new Error(explainFailure({
    status: response.status,
    statusText: response.statusText,
    detail,
    ...meta,
  }));
  error.status = response.status;
  error.detail = detail;
  error.retryAfterMs = retryAfterMs(response.headers);
  return error;
}

// A rejected `tools` field is worth spotting: the same conversation can still be
// driven through the text tool protocol, so this decides whether to fall back
// instead of failing the turn.
export function looksLikeToolRejection(detail) {
  const text = String(detail ?? "").toLowerCase();
  if (!text) return false;
  if (/tool|function[_ -]?call|functiondeclaration/.test(text) === false) return false;
  return /unsupport|not support|unrecognized|unknown|invalid|unexpected|no longer|does not|isn't supported|not available|extra input/.test(text);
}

// ─── retries ────────────────────────────────────────────────────────────────────

// Retry-After is either a number of seconds or an HTTP date; both are honoured so a
// rate-limited key waits exactly as long as the provider asked rather than guessing.
export function retryAfterMs(headers, now = Date.now()) {
  const raw = headers?.get?.("retry-after") ?? headers?.["retry-after"] ?? null;
  if (raw === null || raw === undefined || raw === "") return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const when = Date.parse(String(raw));
  if (Number.isFinite(when)) return Math.max(0, when - now);
  return 0;
}

// Which failures are worth another attempt, and how long to wait. Exponential with
// a small jitter so a whole fleet of retries does not land on the same second, and
// capped so a wrong Retry-After of an hour cannot hang the session.
export const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 522, 524]);
const RETRY_CAP = 60_000;

export function retryPlan({ status = 0, headers = null, attempt = 1, attempts = 3, base = 500, now = Date.now() } = {}) {
  const asked = retryAfterMs(headers, now);
  const retryable = status === 0 || RETRY_STATUS.has(Number(status));
  if (!retryable || attempt >= attempts) {
    return { retry: false, waitMs: 0, reason: retryable ? "out of attempts" : `${status} is not retryable` };
  }
  const backoff = Math.min(RETRY_CAP, base * 2 ** (attempt - 1));
  const jitter = Math.round(backoff * 0.25 * Math.random());
  const waitMs = asked > 0 ? Math.min(RETRY_CAP, asked) : backoff + jitter;
  return { retry: true, waitMs, reason: asked > 0 ? "the provider asked us to wait" : "exponential backoff" };
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (ms <= 0) return resolve();
  const timer = setTimeout(resolve, ms);
  const stop = () => { clearTimeout(timer); reject(new Error("The request was cancelled.")); };
  if (signal?.aborted) return stop();
  signal?.addEventListener?.("abort", stop, { once: true });
  return undefined;
});

// A timeout that can also be cancelled from outside. AbortSignal.timeout alone
// cannot be combined with the caller's signal on Node 18, so the two are merged by
// hand and the timer is only cleared once the body has been read.
function deadline(signal, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`No answer within ${Math.round(ms / 1000)}s.`)), ms);
  const forward = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) forward();
    else signal.addEventListener("abort", forward, { once: true });
  }
  return {
    signal: controller.signal,
    release() {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", forward);
    },
  };
}

// ─── transport ──────────────────────────────────────────────────────────────────

// The one place that talks to the network. Every adapter goes through it, so a
// timeout, a retry or a rephrased error is fixed once for all vendors. Retries only
// happen before the first byte of a body is read: once tokens are streaming, a
// second attempt would print the answer twice.
function makeTransport(config, spec) {
  const attempts = Math.max(1, Number(config.retryAttempts ?? 3));
  const timeoutMs = Math.max(1000, Number(config.requestTimeoutMs ?? DEFAULT_TIMEOUT));
  const meta = (model) => ({ label: spec.label, baseUrl: spec.baseUrl, keyEnv: spec.keyEnv, model: model || config.model });

  async function perform({ path = "", method = "POST", body, query, signal, timeout = timeoutMs, tries = attempts, model, accept, onResponse }) {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      const url = new URL(joinUrl(spec.baseUrl, path));
      for (const [key, value] of Object.entries(query || {})) {
        if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
      }
      const guard = deadline(signal, timeout);
      let response;
      try {
        response = await fetch(url, {
          method,
          headers: { ...spec.headers(), ...(accept ? { Accept: accept } : {}) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: guard.signal,
        });
      } catch (error) {
        guard.release();
        if (signal?.aborted) throw error;
        const plan = retryPlan({ status: 0, attempt, attempts: tries });
        if (!plan.retry) {
          throw new Error(`Cannot reach ${spec.label} at ${spec.baseUrl}. Check that it is running and that baseUrl is right (${clip(error.message, 120)}).`);
        }
        await sleep(plan.waitMs, signal);
        continue;
      }
      if (!response.ok) {
        guard.release();
        const error = await httpError(response, meta(model));
        const plan = retryPlan({ status: response.status, headers: response.headers, attempt, attempts: tries });
        if (!plan.retry) throw error;
        await sleep(plan.waitMs, signal);
        continue;
      }
      try {
        return await onResponse(response);
      } finally {
        guard.release();
      }
    }
  }

  return {
    meta,
    perform,
    json(options) { return perform({ ...options, onResponse: (response) => response.json() }); },
    stream(options) { return perform({ ...options, onResponse: (response) => drain(response, options.parser) }); },
  };
}

// ─── usage ──────────────────────────────────────────────────────────────────────

// Four vendors, four names for the same four numbers. Everything downstream — the
// status bar, the cost estimate, the context meter — reads this one shape.
// Cached and reasoning tokens are counted inside prompt and completion rather than
// beside them, because they were still processed and still billed.
export function normalizeUsage(raw, kind = "openai") {
  const source = raw || {};
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;

  if (kind === "anthropic") {
    cachedTokens = num(source.cache_read_input_tokens);
    cacheWriteTokens = num(source.cache_creation_input_tokens);
    promptTokens = num(source.input_tokens) + cachedTokens + cacheWriteTokens;
    completionTokens = num(source.output_tokens);
  } else if (kind === "gemini") {
    cachedTokens = num(source.cachedContentTokenCount);
    reasoningTokens = num(source.thoughtsTokenCount);
    promptTokens = num(source.promptTokenCount);
    completionTokens = num(source.candidatesTokenCount) + reasoningTokens;
  } else if (kind === "ollama") {
    promptTokens = num(source.prompt_eval_count);
    completionTokens = num(source.eval_count);
  } else {
    promptTokens = num(source.prompt_tokens) || num(source.input_tokens);
    completionTokens = num(source.completion_tokens) || num(source.output_tokens);
    cachedTokens = num(source.prompt_tokens_details?.cached_tokens)
      || num(source.cached_tokens)
      || num(source.prompt_cache_hit_tokens);
    reasoningTokens = num(source.completion_tokens_details?.reasoning_tokens);
  }

  const reported = num(source.total_tokens) || num(source.totalTokenCount);
  const usage = {
    promptTokens,
    completionTokens,
    cachedTokens,
    reasoningTokens,
    totalTokens: reported || promptTokens + completionTokens,
  };
  // Older callers read these two names for Anthropic caching; keep them working.
  if (cachedTokens) usage.cacheReadTokens = cachedTokens;
  if (cacheWriteTokens) usage.cacheWriteTokens = cacheWriteTokens;
  return usage;
}

// ─── capabilities ───────────────────────────────────────────────────────────────

// Context windows for models we can name, matched by the longest substring that
// occurs in the model id so "anthropic/claude-sonnet-4-5" and a dated snapshot both
// land on the same entry. An unknown hosted model falls back to a conservative
// 128k rather than pretending to know.
export const CONTEXT_WINDOWS = {
  "claude-3-haiku": 200_000,
  "claude-3-5": 200_000,
  "claude-3-7": 200_000,
  "claude-sonnet-4": 200_000,
  "claude-opus-4": 200_000,
  "claude-haiku-4": 200_000,
  claude: 200_000,
  "gpt-4o": 128_000,
  "gpt-4.1": 1_047_576,
  "gpt-5": 400_000,
  o1: 200_000,
  o3: 200_000,
  o4: 200_000,
  "gemini-1.5-flash": 1_000_000,
  "gemini-1.5-pro": 2_000_000,
  "gemini-2.0-flash": 1_048_576,
  "gemini-2.5-flash": 1_048_576,
  "gemini-2.5-pro": 1_048_576,
  gemini: 1_000_000,
  "deepseek-reasoner": 128_000,
  "deepseek-chat": 128_000,
  "llama-3.3-70b": 128_000,
  "llama-3.1": 128_000,
  "mistral-large": 128_000,
  "qwen3-coder": 262_144,
  "qwen2.5-coder": 32_768,
  "grok-4": 256_000,
  "grok-3": 131_072,
  grok: 131_072,
};

const THINKING_MODELS = /(claude-3-7|claude-sonnet-4|claude-opus-4|claude-haiku-4|^o1|^o3|^o4|\bo1\b|\bo3\b|\bo4-mini|gpt-5|gemini-2\.5|deepseek-reasoner|qwen3|magistral|glm-4\.[56]|minimax-m[12]|kimi-k2-thinking)/;
const CACHING_PROVIDERS = new Set(["anthropic", "openai", "deepseek", "openrouter", "azure", "gemini", "gemini-openai"]);
const LOCAL_KINDS = new Set(["ollama"]);
const LOCAL_PROVIDER_IDS = new Set(["ollama", "lmstudio", "llamacpp", "vllm"]);

export function isLocalConfig(config = {}) {
  return LOCAL_KINDS.has(String(config.kind || "")) || LOCAL_PROVIDER_IDS.has(String(config.provider || "").toLowerCase());
}

export function contextWindowFor(config = {}) {
  const id = String(config.model || "").toLowerCase();
  // A local model's window is whatever the user loaded it with, so their own
  // numCtx is the honest answer and a guess from the name would only mislead.
  // Unlimited is not a number and must not be reported as one: the caller is asking
  // what the window is, and the truthful answer is Infinity until something measures
  // the machine. Every surface that prints a percentage already checks for it.
  if (isLocalConfig(config)) {
    if (isUnlimited(config.numCtx)) return Infinity;
    return Math.max(1024, num(config.numCtx) || 16_384);
  }
  let best = null;
  for (const [key, size] of Object.entries(CONTEXT_WINDOWS)) {
    if (id.includes(key) && (!best || key.length > best.key.length)) best = { key, size };
  }
  return best ? best.size : 128_000;
}

// The largest reply each family will actually produce, for when maxTokens is unlimited.
// Only Anthropic truly needs this: max_tokens is mandatory there, so "as much as the
// provider allows" has to be spelled as a number rather than left out. Everywhere else
// an unlimited cap omits the parameter, which is the same request phrased as a silence.
export const REPLY_CAPS = {
  "claude-opus-4": 32_000,
  "claude-sonnet-4": 64_000,
  "claude-haiku-4": 64_000,
  "claude-3-7": 64_000,
  "claude-3-5": 8_192,
  "claude-3": 4_096,
  claude: 8_192,
};

export function replyCapFor(model) {
  const id = String(model || "").toLowerCase();
  let best = null;
  for (const [key, size] of Object.entries(REPLY_CAPS)) {
    if (id.includes(key) && (!best || key.length > best.key.length)) best = { key, size };
  }
  return best ? best.size : 8_192;
}

// A reply cap in the shape the wire wants: a positive integer, or 0 meaning "send no
// cap at all". Unlimited becomes 0 here, and every caller below already omits the
// parameter on 0 — which is precisely a request for as much as the provider allows.
// The point of routing all four adapters through one reader is that Number("max") is
// NaN, and a NaN in a request body serialises to null, which some servers accept and
// then answer in forty tokens.
export function replyLimit(config = {}) {
  if (isUnlimited(config.maxTokens)) return 0;
  const asked = num(config.maxTokens ?? -1);
  return asked > 0 ? Math.floor(asked) : 0;
}

// What this provider and model can actually do. The agent uses it to decide whether
// to send tool schemas or fall back to the text protocol, and the UI uses it to stop
// offering a feature the endpoint would reject.
export function capabilitiesFor(config = {}) {
  const kind = String(config.kind || "ollama");
  const provider = String(config.provider || "").toLowerCase();
  const model = String(config.model || "").toLowerCase();
  const supportsTools = config.toolMode !== "text";
  return {
    supportsTools,
    supportsThinking: kind === "ollama" ? Boolean(config.thinking) || THINKING_MODELS.test(model) : THINKING_MODELS.test(model),
    supportsCaching: kind === "anthropic" || CACHING_PROVIDERS.has(provider),
    // Every hosted protocol can return several calls in one turn. Local Ollama
    // models usually emit one at a time, so the loop should not count on batching.
    supportsParallelTools: supportsTools && kind !== "ollama",
    maxContext: contextWindowFor(config),
  };
}

// ─── describing the loaded model ─────────────────────────────────────────────────

// The hosted vendors publish no capability list, but the provider layer already knows
// what it is willing to send for a given model, which answers the same question.
function statedCapabilities(config, model) {
  const able = capabilitiesFor({ ...config, model });
  return ["completion", ...(able.supportsTools ? ["tools"] : []), ...(able.supportsThinking ? ["thinking"] : [])];
}

// What we can say about a model without asking anyone: the window from the built-in
// table and the capabilities the protocol implies. Every describeModel falls back to
// this rather than to nothing, so the tuner always has something to work with.
function staticModel(config, model, source = "the built-in model table") {
  const local = isLocalConfig(config);
  return {
    id: model,
    // For a local server the table has nothing to say — it would only echo the
    // window the user already set, which would then look like the model's own limit.
    trainedContext: local ? 0 : contextWindowFor({ ...config, model }),
    capabilities: statedCapabilities(config, model),
    source: local ? "the model's name" : source,
  };
}

function shortCount(value) {
  const size = num(value);
  if (size >= 1_000_000) return `${Math.round(size / 100_000) / 10}M`;
  if (size >= 1000) return `${Math.round(size / 1000)}k`;
  return String(size);
}

// One line for the header and for /health: who we are talking to, with what, and
// which of the expensive features are available.
export function describeProvider(config = {}) {
  const capabilities = capabilitiesFor(config);
  const label = config.providerLabel || config.provider || config.kind || "provider";
  const local = LOCAL_KINDS.has(config.kind) || LOCAL_PROVIDER_IDS.has(String(config.provider || "").toLowerCase());
  const traits = [
    capabilities.supportsTools ? "tools" : "text tools only",
    capabilities.supportsThinking ? "thinking" : null,
    capabilities.supportsCaching ? "prompt caching" : null,
  ].filter(Boolean);
  const where = local && config.baseUrl ? ` at ${config.baseUrl}` : "";
  // An unlimited window is not a number, and num() turns one into 0 — which would put
  // "0 context" in the header of a session running in the largest window the machine
  // can hold. The word is the only honest thing to print here.
  const window = Number.isFinite(capabilities.maxContext)
    ? `${shortCount(capabilities.maxContext)} context`
    : "unlimited context";
  return `${label}${where} · ${config.model || "no model set"} · ${window} · ${traits.join(", ")}`;
}

// ─── Anthropic wire ─────────────────────────────────────────────────────────────

// Split our neutral message list into Anthropic's shape: a system string and a
// content-block message array. Kept pure so the request body can be checked in a test.
export function anthropicWire(messages) {
  const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
  const wire = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      const block = { type: "tool_result", tool_use_id: message.tool_call_id, content: message.content || "" };
      const last = wire[wire.length - 1];
      if (last?.role === "user" && Array.isArray(last.content)) last.content.push(block);
      else wire.push({ role: "user", content: [block] });
      continue;
    }
    if (message.role === "assistant" && message.tool_calls?.length) {
      const content = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const call of message.tool_calls) {
        content.push({ type: "tool_use", id: call.id, name: call.name, input: call.args || {} });
      }
      wire.push({ role: "assistant", content });
      continue;
    }
    wire.push({ role: message.role, content: [{ type: "text", text: message.content || "" }] });
  }
  return { system, wire };
}

// Anthropic wants a name, a description and an input_schema, not the OpenAI wrapper.
export function toAnthropicTools(tools) {
  if (!tools?.length) return null;
  return tools.map((tool) => ({
    name: tool.function.name,
    description: tool.function.description,
    input_schema: tool.function.parameters || { type: "object", properties: {} },
  }));
}

// Build the /messages request body. Prompt caching (on by default for Anthropic,
// disable with promptCache:false) marks the two large, stable prefixes — the system
// prompt and the tool schemas — plus the tail of the conversation, so each round
// reuses the cached prefix instead of re-billing it. OpenAI-compatible endpoints
// cache automatically and need no markers, so this lives only here.
export function buildAnthropicBody({ messages, model, tools, config = {} }) {
  const { system, wire } = anthropicWire(messages);
  const caching = config.promptCache !== false;
  const maxTokens = replyLimit(config);
  const mappedTools = toAnthropicTools(tools);
  if (caching && mappedTools?.length) {
    mappedTools[mappedTools.length - 1] = { ...mappedTools[mappedTools.length - 1], cache_control: EPHEMERAL };
  }
  if (caching && wire.length) {
    const lastMessage = wire[wire.length - 1];
    if (Array.isArray(lastMessage.content) && lastMessage.content.length) {
      const idx = lastMessage.content.length - 1;
      lastMessage.content[idx] = { ...lastMessage.content[idx], cache_control: EPHEMERAL };
    }
  }
  const systemField = system
    ? (caching ? [{ type: "text", text: system, cache_control: EPHEMERAL }] : system)
    : undefined;
  const budget = Number(config.thinkingBudget ?? -1);
  // Extended thinking has to fit inside max_tokens, and Anthropic rejects a budget
  // under 1024, so the two numbers are reconciled here rather than at the call site.
  // The floor wins: when the reply cap is too small to hold a legal budget, the cap is
  // raised instead of sending a body Anthropic would refuse. An unlimited cap is the
  // one case that cannot be left out — max_tokens is mandatory on this wire — so it
  // becomes the largest reply this model will actually produce.
  const asked = maxTokens > 0
    ? maxTokens
    : (isUnlimited(config.maxTokens) ? replyCapFor(model) : 8192);
  const wantsThinking = config.thinking && THINKING_MODELS.test(String(model || "").toLowerCase());
  const budgetTokens = wantsThinking
    ? Math.max(1024, Math.min(budget > 0 ? budget : Math.floor(asked / 2), Math.max(1024, asked - 512)))
    : 0;
  const limit = wantsThinking ? Math.max(asked, budgetTokens + 512) : asked;
  const thinking = wantsThinking ? { type: "enabled", budget_tokens: budgetTokens } : null;
  return {
    model,
    messages: wire,
    stream: true,
    max_tokens: limit,
    ...(thinking ? { thinking } : { temperature: Number(config.temperature ?? 0.25) }),
    ...(systemField ? { system: systemField } : {}),
    ...(mappedTools ? { tools: mappedTools } : {}),
  };
}

// ─── OpenAI wire ────────────────────────────────────────────────────────────────

export function openaiWire(messages) {
  return messages.map((message) => {
    if (message.role === "tool") {
      return { role: "tool", tool_call_id: message.tool_call_id, content: message.content || "" };
    }
    if (message.role === "assistant" && message.tool_calls?.length) {
      return {
        role: "assistant",
        content: message.content || "",
        tool_calls: message.tool_calls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args || {}) },
        })),
      };
    }
    return { role: message.role, content: message.content || "" };
  });
}

// The o-series and GPT-5 reasoning models reject temperature, top_p and max_tokens
// and want max_completion_tokens instead. Getting this wrong is a hard 400, so the
// body is shaped from the model name rather than from a per-provider flag.
export function isReasoningModel(model) {
  return /(^|\/)(o1|o3|o4)(-|$)|gpt-5/.test(String(model || "").toLowerCase());
}

export function buildOpenAIBody({ messages, model, tools, config = {} }) {
  const maxTokens = replyLimit(config);
  const reasoning = isReasoningModel(model);
  const body = {
    model,
    messages: openaiWire(messages),
    stream: true,
    // Usage is not sent with a stream unless it is asked for, and without it the
    // cost estimate would silently read zero for every hosted turn.
    stream_options: { include_usage: true },
    ...(reasoning ? {} : { temperature: Number(config.temperature ?? 0.25), top_p: Number(config.topP ?? 0.9) }),
    ...(maxTokens > 0 ? (reasoning ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }) : {}),
    ...(tools?.length ? { tools, tool_choice: "auto", parallel_tool_calls: config.parallelTools !== false } : {}),
  };
  if (reasoning && config.thinking) body.reasoning_effort = config.reasoningEffort || "medium";
  return body;
}

// Some OpenAI-compatible endpoints are strict and reject a field they do not know.
// Rather than keeping a per-vendor allow list that goes stale, the request is retried
// once per offending field, guided by what the endpoint complained about. Returns the
// smaller body and the name of the field that was dropped, or null when nothing here
// would help.
export function relaxBody(body, detail) {
  const text = String(detail || "").toLowerCase();
  const next = { ...body };
  if (next.stream_options && /stream_options/.test(text)) {
    delete next.stream_options;
    return { body: next, dropped: "stream_options" };
  }
  if (next.parallel_tool_calls !== undefined && /parallel_tool_calls/.test(text)) {
    delete next.parallel_tool_calls;
    return { body: next, dropped: "parallel_tool_calls" };
  }
  if (next.tools && looksLikeToolRejection(text)) {
    delete next.tools;
    delete next.tool_choice;
    delete next.parallel_tool_calls;
    return { body: next, dropped: "tools" };
  }
  if (next.temperature !== undefined && /temperature|top_p|sampling/.test(text)) {
    delete next.temperature;
    delete next.top_p;
    return { body: next, dropped: "temperature" };
  }
  if (next.max_tokens !== undefined && /max_tokens|max_completion_tokens/.test(text)) {
    const value = next.max_tokens;
    delete next.max_tokens;
    next.max_completion_tokens = value;
    return { body: next, dropped: "max_tokens" };
  }
  return null;
}

// ─── Gemini wire ────────────────────────────────────────────────────────────────

// Gemini accepts a subset of OpenAPI schema and rejects the JSON Schema extras our
// tool definitions carry, so the schema is copied across key by key with the type
// names upper-cased the way the API documents them.
const GEMINI_TYPES = { string: "STRING", number: "NUMBER", integer: "INTEGER", boolean: "BOOLEAN", array: "ARRAY", object: "OBJECT" };

export function geminiSchema(schema) {
  if (!schema || typeof schema !== "object") return undefined;
  const type = Array.isArray(schema.type) ? schema.type.find((entry) => entry !== "null") : schema.type;
  const out = {};
  if (type) out.type = GEMINI_TYPES[String(type).toLowerCase()] || String(type).toUpperCase();
  if (schema.description) out.description = String(schema.description);
  if (Array.isArray(schema.enum) && schema.enum.length) out.enum = schema.enum.map(String);
  if (schema.nullable === true || (Array.isArray(schema.type) && schema.type.includes("null"))) out.nullable = true;
  if (schema.items) out.items = geminiSchema(schema.items);
  if (schema.properties && typeof schema.properties === "object") {
    const properties = {};
    for (const [name, child] of Object.entries(schema.properties)) {
      const mapped = geminiSchema(child);
      if (mapped) properties[name] = mapped;
    }
    if (Object.keys(properties).length) out.properties = properties;
  }
  if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required.map(String);
  return out;
}

export function toGeminiTools(tools) {
  if (!tools?.length) return null;
  return tools.map((tool) => {
    const parameters = geminiSchema(tool.function.parameters);
    const declaration = { name: tool.function.name, description: tool.function.description };
    // A declaration with an empty OBJECT would be rejected, and a tool that takes no
    // arguments is legitimate, so the field is left out instead of sent empty.
    if (parameters?.properties) declaration.parameters = parameters;
    return declaration;
  });
}

// Gemini keeps the system prompt outside the turn list, calls the assistant "model",
// and carries tool results as functionResponse parts on a user turn. Consecutive
// turns with the same role are merged, because the API rejects two user turns in a row.
export function geminiWire(messages) {
  const instructions = [];
  const contents = [];
  const names = new Map(); // tool call id -> tool name, so a result can name its call

  const push = (role, parts) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  for (const message of messages) {
    if (message.role === "system") {
      if (message.content) instructions.push(message.content);
      continue;
    }
    if (message.role === "tool") {
      const name = message.name || names.get(message.tool_call_id) || "tool";
      push("user", [{ functionResponse: { name, response: { name, content: message.content || "" } } }]);
      continue;
    }
    if (message.role === "assistant") {
      const parts = [];
      if (message.content) parts.push({ text: message.content });
      for (const call of message.tool_calls || []) {
        names.set(call.id, call.name);
        parts.push({ functionCall: { name: call.name, args: call.args || {} } });
      }
      if (parts.length) push("model", parts);
      continue;
    }
    push("user", [{ text: message.content || "" }]);
  }

  const systemInstruction = instructions.length ? { parts: [{ text: instructions.join("\n\n") }] } : null;
  return { systemInstruction, contents };
}

export function buildGeminiBody({ messages, model, tools, config = {} }) {
  const { systemInstruction, contents } = geminiWire(messages);
  const maxTokens = replyLimit(config);
  const budget = Number(config.thinkingBudget ?? -1);
  const declarations = toGeminiTools(tools);
  const generationConfig = {
    temperature: Number(config.temperature ?? 0.25),
    topP: Number(config.topP ?? 0.9),
    ...(maxTokens > 0 ? { maxOutputTokens: maxTokens } : {}),
  };
  if (config.thinking) {
    // A budget of -1 lets Gemini decide how long to think, which is what a user who
    // never set the key wants; includeThoughts is what makes the summary streamable.
    generationConfig.thinkingConfig = { includeThoughts: true, thinkingBudget: budget >= 0 ? budget : -1 };
  }
  return {
    contents,
    ...(systemInstruction ? { systemInstruction } : {}),
    ...(declarations ? { tools: [{ functionDeclarations: declarations }], toolConfig: { functionCallingConfig: { mode: "AUTO" } } } : {}),
    generationConfig,
  };
}

// ─── Ollama ─────────────────────────────────────────────────────────────────────

function ollamaProvider(config) {
  const base = config.baseUrl || "http://127.0.0.1:11434";
  const net = makeTransport(config, {
    label: config.providerLabel || "Ollama",
    baseUrl: base,
    keyEnv: null,
    headers: () => ({ "Content-Type": "application/json" }),
  });

  function toWire(messages) {
    return messages.map((message) => {
      if (message.role === "tool") {
        return { role: "tool", content: message.content, ...(message.name ? { tool_name: message.name } : {}) };
      }
      if (message.role === "assistant" && message.tool_calls?.length) {
        return {
          role: "assistant",
          content: message.content || "",
          tool_calls: message.tool_calls.map((call) => ({ function: { name: call.name, arguments: call.args || {} } })),
        };
      }
      return { role: message.role, content: message.content || "" };
    });
  }

  return {
    id: config.provider || "ollama",
    kind: "ollama",
    label: config.providerLabel || "Ollama",
    baseUrl: base,
    capabilities: capabilitiesFor(config),
    describe: () => describeProvider(config),

    async health() {
      try {
        const response = await fetch(joinUrl(base, "/api/tags"), { signal: AbortSignal.timeout(4000) });
        if (!response.ok) return { ok: false, detail: `Ollama responded ${response.status}` };
        return { ok: true, detail: base };
      } catch {
        return { ok: false, detail: `Cannot reach Ollama at ${base}. Start it with 'ollama serve'.` };
      }
    },

    async listModels() {
      const data = await net.json({ path: "/api/tags", method: "GET", timeout: PROBE_TIMEOUT, tries: 1 });
      return (data.models || []).map((model) => model.name).sort();
    },

    async supportsTools(model) {
      if (config.toolMode === "text") return false;
      try {
        const data = await net.json({
          path: "/api/show",
          body: { model: model || config.model },
          timeout: PROBE_TIMEOUT,
          tries: 1,
        });
        const capabilities = Array.isArray(data.capabilities) ? data.capabilities : [];
        if (capabilities.length) return capabilities.includes("tools");
        return /\{\{-?\s*\.?\s*Tools|ToolCalls/i.test(data.template || "");
      } catch { return false; }
    },

    // Everything Ollama knows about this model: the GGUF metadata from /api/show and,
    // if a copy is loaded, where it sits and what window it was given. Both probes are
    // allowed to fail — a description is a convenience, never a precondition for a turn.
    async describeModel(model) {
      const id = model || config.model;
      if (!id) return null;
      let show = null;
      try {
        show = await net.json({ path: "/api/show", body: { model: id }, timeout: PROBE_TIMEOUT, tries: 1 });
      } catch {
        return staticModel(config, id);
      }
      let ps = null;
      try {
        ps = await net.json({ path: "/api/ps", method: "GET", timeout: PROBE_TIMEOUT, tries: 1 });
      } catch { /* the running list is a bonus; the metadata already arrived */ }
      return { id, show, ps };
    },

    async chat({ messages, model, tools, signal, onText, onThink, numCtx }) {
      // The window is the one number on this wire that cannot be guessed. `numCtx max`
      // is a request to be given as much as this machine can back, and only something
      // that has measured the machine can turn that into an integer — so the caller
      // hands the resolved figure in. Nothing here invents one: an unlimited setting
      // that reached this point unresolved leaves num_ctx out entirely rather than
      // sending Infinity or NaN, both of which arrive at the server as null.
      const resolved = Math.floor(num(numCtx));
      const window = resolved >= 1024
        ? resolved
        : (isUnlimited(config.numCtx) ? 0 : Math.max(1024, num(config.numCtx) || 16_384));
      const predict = replyLimit(config);
      const body = {
        model: model || config.model,
        messages: toWire(messages),
        stream: true,
        keep_alive: config.keepAlive || "10m",
        options: {
          temperature: Number(config.temperature ?? 0.25),
          top_p: Number(config.topP ?? 0.9),
          ...(window ? { num_ctx: window } : {}),
          // Ollama spells "keep going until you are done" as -1, so an unlimited reply
          // cap is one of the few that is said rather than left unsaid.
          num_predict: predict > 0 ? predict : -1,
        },
        ...(config.thinking ? { think: true } : {}),
        ...(tools?.length ? { tools } : {}),
      };
      let text = "";
      let thinking = "";
      const toolCalls = [];
      let usage = normalizeUsage(null, "ollama");
      let finishReason = "";
      let durationMs = 0;
      const parser = createStreamParser({
        mode: "ndjson",
        onEvent: (event) => {
          if (event.error) throw new Error(`${config.providerLabel || "Ollama"} could not answer: ${clip(event.error)}`);
          const reasoning = event.message?.thinking || "";
          const chunk = event.message?.content || "";
          if (reasoning) { thinking += reasoning; onThink?.(reasoning); }
          if (chunk) { text += chunk; onText?.(chunk); }
          for (const call of event.message?.tool_calls || []) {
            toolCalls.push({
              id: call.id || nextCallId(),
              name: call.function?.name || "",
              args: parseArguments(call.function?.arguments),
            });
          }
          if (event.done) {
            finishReason = String(event.done_reason || "stop");
            usage = normalizeUsage(event, "ollama");
            durationMs = Math.round(num(event.total_duration) / 1e6);
          }
        },
      });
      await net.stream({ path: "/api/chat", body, parser, signal, accept: "application/x-ndjson", model: body.model });
      return { text, thinking, toolCalls, usage: { ...usage, durationMs }, finishReason };
    },
  };
}

// ─── OpenAI-compatible ──────────────────────────────────────────────────────────

// One adapter covers OpenAI, Groq, DeepSeek, OpenRouter, xAI, Mistral, Together,
// Fireworks, Cerebras, NVIDIA NIM, Azure OpenAI, LM Studio, llama.cpp and vLLM.
// The differences are all in the headers and the path, so they live in these few
// lines rather than in a copy of the streaming loop per vendor.
function openaiProvider(config) {
  const provider = String(config.provider || "openai").toLowerCase();
  const azure = provider === "azure" || /\.openai\.azure\.com/i.test(config.baseUrl || "");
  const base = config.baseUrl || "https://api.openai.com/v1";
  const label = config.providerLabel || "OpenAI-compatible";
  const apiVersion = config.apiVersion || "2024-10-21";
  const state = { toolsBlocked: config.toolMode === "text" };

  const headers = () => ({
    "Content-Type": "application/json",
    // Azure authenticates with its own header and versions every request through a
    // query parameter; a Bearer token there is silently ignored.
    ...(config.apiKey ? (azure ? { "api-key": config.apiKey } : { Authorization: `Bearer ${config.apiKey}` }) : {}),
    // OpenRouter asks callers to identify the app; without these two the request
    // still works but the account shows an anonymous client.
    ...(provider === "openrouter"
      ? { "HTTP-Referer": config.appUrl || "https://github.com/nastik-ai", "X-Title": config.appTitle || "Super Nastik" }
      : {}),
    ...(config.headers && typeof config.headers === "object" ? config.headers : {}),
  });

  const net = makeTransport(config, { label, baseUrl: base, keyEnv: config.keyEnv || null, headers });
  const version = azure ? { "api-version": apiVersion } : undefined;
  const chatPath = (model) => (azure ? `/openai/deployments/${encodeURIComponent(model || "")}/chat/completions` : "/chat/completions");
  const modelsPath = azure ? "/openai/models" : "/models";
  const loopback = /^(localhost|127\.|0\.0\.0\.0|\[?::1)/i.test((() => { try { return new URL(base).host; } catch { return ""; } })());

  // LM Studio answers the OpenAI shape but keeps its own, far richer description at the
  // server root: the window the model was loaded with, the quantisation and the
  // architecture. Only worth a round trip when the server could plausibly be LM Studio.
  async function lmStudioModels() {
    if (azure || (provider !== "lmstudio" && !loopback)) return [];
    let root = "";
    try { root = new URL(base).origin; } catch { return []; }
    try {
      const response = await fetch(new URL("/api/v0/models", root), { headers: headers(), signal: AbortSignal.timeout(PROBE_TIMEOUT) });
      if (!response.ok) return [];
      const data = await response.json();
      return Array.isArray(data?.data) ? data.data : [];
    } catch { return []; }
  }

  // One streaming attempt. Kept separate so a rejected field can be dropped and the
  // whole request retried with fresh accumulators rather than half-filled ones.
  async function once({ body, signal, onText, onThink }) {
    let text = "";
    let thinking = "";
    let usage = normalizeUsage(null, "openai");
    let finishReason = "";
    const pending = new Map();
    const parser = createStreamParser({
      onEvent: (event) => {
        if (event.error) throw new Error(`${label} could not answer: ${clip(event.error.message || event.error)}`);
        if (event.usage) usage = normalizeUsage(event.usage, "openai");
        const choice = event.choices?.[0];
        if (choice?.finish_reason) finishReason = String(choice.finish_reason);
        const delta = choice?.delta;
        if (!delta) return;
        const reasoning = delta.reasoning_content || delta.reasoning || "";
        if (reasoning) { thinking += reasoning; onThink?.(reasoning); }
        if (delta.content) { text += delta.content; onText?.(delta.content); }
        for (const call of delta.tool_calls || []) {
          const key = call.index ?? pending.size;
          const entry = pending.get(key) || { id: call.id || nextCallId(), name: "", raw: "" };
          if (call.id) entry.id = call.id;
          if (call.function?.name) entry.name = call.function.name;
          if (call.function?.arguments) entry.raw += call.function.arguments;
          pending.set(key, entry);
        }
      },
    });
    await net.stream({
      path: chatPath(body.model),
      query: version,
      body,
      parser,
      signal,
      accept: "text/event-stream",
      model: body.model,
    });
    const toolCalls = [...pending.values()]
      .filter((entry) => entry.name)
      .map((entry) => ({ id: entry.id, name: entry.name, args: parseArguments(entry.raw) }));
    return { text, thinking, toolCalls, usage, finishReason };
  }

  return {
    id: config.provider || "openai",
    kind: "openai",
    label,
    baseUrl: base,
    capabilities: capabilitiesFor(config),
    describe: () => describeProvider(config),

    async health() {
      if (!config.apiKey && config.keyEnv) {
        return { ok: false, detail: `${config.keyEnv} is not set, so ${label} will refuse every request.` };
      }
      try {
        const response = await fetch(new URL(joinUrl(base, modelsPath)), { headers: headers(), signal: AbortSignal.timeout(6000) });
        if (response.ok) return { ok: true, detail: base };
        if (response.status === 401 || response.status === 403) return { ok: false, detail: `${label} rejected the API key.` };
        return { ok: false, detail: `${base} responded ${response.status}` };
      } catch (error) {
        return { ok: false, detail: `Cannot reach ${base}: ${error.message}` };
      }
    },

    async listModels() {
      const data = await net.json({ path: modelsPath, method: "GET", query: version, timeout: PROBE_TIMEOUT, tries: 1 });
      return (data.data || data.models || []).map((model) => model.id || model.name).filter(Boolean).sort();
    },

    async supportsTools() { return !state.toolsBlocked; },

    // Three places an OpenAI-shaped server may describe a model, tried richest first:
    // LM Studio's own catalogue, the single-model endpoint, then the plain list. Each of
    // them names the context window differently, which is readOpenAIModel's problem.
    async describeModel(model) {
      const id = model || config.model;
      if (!id) return null;
      const wanted = String(id).toLowerCase();
      const listOf = (data) => (Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []);
      const pick = (list) => list.find((item) => String(item?.id || item?.name || "").toLowerCase() === wanted)
        // OpenRouter names a model vendor/model, so a bare name should still match.
        || list.find((item) => String(item?.id || item?.name || "").toLowerCase().endsWith(`/${wanted}`))
        || null;

      let entry = pick(await lmStudioModels());
      if (!entry) {
        try {
          const one = await net.json({
            path: `${modelsPath}/${encodeURIComponent(id)}`,
            method: "GET",
            query: version,
            timeout: PROBE_TIMEOUT,
            tries: 1,
          });
          entry = listOf(one).length ? pick(listOf(one)) : one?.id || one?.name ? one : null;
        } catch { /* not every server has a single-model endpoint */ }
      }
      if (!entry) {
        try {
          entry = pick(listOf(await net.json({ path: modelsPath, method: "GET", query: version, timeout: PROBE_TIMEOUT, tries: 1 })));
        } catch { /* offline, or the key cannot list models */ }
      }
      if (!entry) return staticModel(config, id);
      return { id, listing: entry, capabilities: statedCapabilities(config, id) };
    },

    async chat({ messages, model, tools, signal, onText, onThink }) {
      const chosen = model || config.model;
      let body = buildOpenAIBody({ messages, model: chosen, tools: state.toolsBlocked ? undefined : tools, config });
      let droppedTools = false;
      for (let relaxed = 0; ; relaxed += 1) {
        try {
          const reply = await once({ body, signal, onText, onThink });
          return droppedTools ? { ...reply, toolsRejected: true } : reply;
        } catch (error) {
          const status = Number(error.status || 0);
          const smaller = relaxed < 4 && status >= 400 && status < 500 ? relaxBody(body, error.detail) : null;
          if (!smaller) throw error;
          if (smaller.dropped === "tools") {
            // The endpoint will not take tool schemas. The turn can still succeed
            // through the text tool protocol, so remember that and keep going.
            state.toolsBlocked = true;
            droppedTools = true;
          }
          body = smaller.body;
        }
      }
    },
  };
}

// ─── Anthropic ──────────────────────────────────────────────────────────────────

function anthropicProvider(config) {
  const base = config.baseUrl || "https://api.anthropic.com/v1";
  const label = config.providerLabel || "Anthropic";
  const keyEnv = config.keyEnv || "ANTHROPIC_API_KEY";
  const headers = () => ({
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    ...(config.apiKey ? { "x-api-key": config.apiKey } : {}),
    ...(config.headers && typeof config.headers === "object" ? config.headers : {}),
  });
  const net = makeTransport(config, { label, baseUrl: base, keyEnv, headers });

  return {
    id: config.provider || "anthropic",
    kind: "anthropic",
    label,
    baseUrl: base,
    capabilities: capabilitiesFor(config),
    describe: () => describeProvider(config),

    async health() {
      if (!config.apiKey) return { ok: false, detail: `${keyEnv} is not set.` };
      return { ok: true, detail: base };
    },

    async listModels() {
      const data = await net.json({ path: "/models", method: "GET", timeout: PROBE_TIMEOUT, tries: 1 });
      return (data.data || []).map((model) => model.id).filter(Boolean);
    },

    async supportsTools() { return config.toolMode !== "text"; },

    // Anthropic's catalogue lists names and nothing else — no window, no parameter
    // count — so the built-in table is the better answer and costs no round trip.
    async describeModel(model) {
      const id = model || config.model;
      return id ? staticModel(config, id, "the built-in model table") : null;
    },

    async chat({ messages, model, tools, signal, onText, onThink }) {
      const body = buildAnthropicBody({ messages, model: model || config.model, tools, config });
      let text = "";
      let thinking = "";
      let usage = normalizeUsage(null, "anthropic");
      let finishReason = "";
      const blocks = new Map();
      const parser = createStreamParser({
        onEvent: (event) => {
          if (event.type === "error") throw new Error(`${label} could not answer: ${clip(event.error?.message || "stream error")}`);
          if (event.type === "content_block_start" && event.content_block?.type === "tool_use") {
            blocks.set(event.index, { id: event.content_block.id, name: event.content_block.name, raw: "" });
          }
          if (event.type === "content_block_delta") {
            const delta = event.delta || {};
            if (delta.type === "text_delta" && delta.text) { text += delta.text; onText?.(delta.text); }
            if (delta.type === "thinking_delta" && delta.thinking) { thinking += delta.thinking; onThink?.(delta.thinking); }
            if (delta.type === "input_json_delta") {
              const entry = blocks.get(event.index);
              if (entry) entry.raw += delta.partial_json || "";
            }
          }
          // The opening event carries the input side of the tally and the closing one
          // carries the output side, so the two are merged rather than replaced.
          if (event.type === "message_start" && event.message?.usage) {
            usage = { ...normalizeUsage(event.message.usage, "anthropic"), completionTokens: usage.completionTokens };
          }
          if (event.type === "message_delta") {
            if (event.delta?.stop_reason) finishReason = String(event.delta.stop_reason);
            if (event.usage) {
              usage.completionTokens = num(event.usage.output_tokens);
              usage.totalTokens = usage.promptTokens + usage.completionTokens;
            }
          }
        },
      });
      await net.stream({ path: "/messages", body, parser, signal, accept: "text/event-stream", model: body.model });
      const toolCalls = [...blocks.values()].map((entry) => ({
        id: entry.id, name: entry.name, args: parseArguments(entry.raw),
      }));
      return { text, thinking, toolCalls, usage, finishReason };
    },
  };
}

// ─── Gemini ─────────────────────────────────────────────────────────────────────

// Google's own API rather than its OpenAI compatibility layer. The native endpoint
// is the only one that exposes thinking summaries and the full function-calling
// surface, which is why it is worth a separate adapter.
function geminiProvider(config) {
  const base = config.baseUrl || "https://generativelanguage.googleapis.com/v1beta";
  const label = config.providerLabel || "Gemini";
  const keyEnv = config.keyEnv || "GEMINI_API_KEY";
  const state = { toolsBlocked: config.toolMode === "text" };
  const headers = () => ({
    "Content-Type": "application/json",
    // The key goes in a header rather than the query string so it cannot end up in
    // a proxy log or in an error message that quotes the URL.
    ...(config.apiKey ? { "x-goog-api-key": config.apiKey } : {}),
    ...(config.headers && typeof config.headers === "object" ? config.headers : {}),
  });
  const net = makeTransport(config, { label, baseUrl: base, keyEnv, headers });
  const modelPath = (model, method) => `/models/${encodeURIComponent(String(model || "").replace(/^models\//, ""))}:${method}`;

  async function once({ body, model, signal, onText, onThink }) {
    let text = "";
    let thinking = "";
    let usage = normalizeUsage(null, "gemini");
    let finishReason = "";
    const toolCalls = [];
    const parser = createStreamParser({
      onEvent: (event) => {
        if (event.error) throw new Error(`${label} could not answer: ${clip(event.error.message || event.error)}`);
        if (event.usageMetadata) usage = normalizeUsage(event.usageMetadata, "gemini");
        const candidate = event.candidates?.[0];
        if (candidate?.finishReason) finishReason = String(candidate.finishReason).toLowerCase();
        for (const part of candidate?.content?.parts || []) {
          if (part.functionCall) {
            toolCalls.push({ id: nextCallId(), name: part.functionCall.name || "", args: part.functionCall.args || {} });
            continue;
          }
          if (typeof part.text !== "string" || !part.text) continue;
          // A thought summary arrives as an ordinary text part flagged with `thought`,
          // so it has to be routed away from the answer or it would be printed twice.
          if (part.thought) { thinking += part.text; onThink?.(part.text); }
          else { text += part.text; onText?.(part.text); }
        }
      },
    });
    await net.stream({
      path: modelPath(model, "streamGenerateContent"),
      query: { alt: "sse" },
      body,
      parser,
      signal,
      accept: "text/event-stream",
      model,
    });
    return { text, thinking, toolCalls, usage, finishReason };
  }

  return {
    id: config.provider || "gemini",
    kind: "gemini",
    label,
    baseUrl: base,
    capabilities: capabilitiesFor(config),
    describe: () => describeProvider(config),

    async health() {
      if (!config.apiKey) return { ok: false, detail: `${keyEnv} is not set.` };
      return { ok: true, detail: base };
    },

    async listModels() {
      const data = await net.json({ path: "/models", method: "GET", timeout: PROBE_TIMEOUT, tries: 1 });
      return (data.models || [])
        .map((model) => String(model.name || "").replace(/^models\//, ""))
        .filter(Boolean)
        .sort();
    },

    async supportsTools() { return !state.toolsBlocked; },

    // Google is the one hosted vendor whose catalogue states the real limits, so this
    // is worth asking for: inputTokenLimit is authoritative where the table is a guess.
    async describeModel(model) {
      const id = model || config.model;
      if (!id) return null;
      const fallback = staticModel(config, id, "the built-in model table");
      if (!config.apiKey) return fallback;
      try {
        const data = await net.json({
          path: `/models/${encodeURIComponent(String(id).replace(/^models\//, ""))}`,
          method: "GET",
          timeout: PROBE_TIMEOUT,
          tries: 1,
        });
        const window = num(data?.inputTokenLimit);
        if (!window) return fallback;
        return {
          id,
          trainedContext: window,
          capabilities: statedCapabilities(config, id),
          source: "the Gemini model catalogue",
          // Google publishes the sampling defaults it tuned the model with, which are
          // better advice than anything a family name could tell us.
          defaults: {
            ...(num(data.temperature) ? { temperature: num(data.temperature) } : {}),
            ...(num(data.topP) ? { topP: num(data.topP) } : {}),
          },
        };
      } catch {
        return fallback;
      }
    },

    async chat({ messages, model, tools, signal, onText, onThink }) {
      const chosen = model || config.model;
      const wanted = state.toolsBlocked ? undefined : tools;
      try {
        return await once({ body: buildGeminiBody({ messages, model: chosen, tools: wanted, config }), model: chosen, signal, onText, onThink });
      } catch (error) {
        const status = Number(error.status || 0);
        if (!wanted?.length || status < 400 || status >= 500 || !looksLikeToolRejection(error.detail)) throw error;
        state.toolsBlocked = true;
        const reply = await once({ body: buildGeminiBody({ messages, model: chosen, config }), model: chosen, signal, onText, onThink });
        return { ...reply, toolsRejected: true };
      }
    },
  };
}

// ─── factory ────────────────────────────────────────────────────────────────────

export const PROTOCOLS = ["ollama", "openai", "anthropic", "gemini"];

export function createProvider(config) {
  const kind = config.kind || "ollama";
  if (kind === "ollama") return ollamaProvider(config);
  if (kind === "anthropic") return anthropicProvider(config);
  if (kind === "gemini") return geminiProvider(config);
  return openaiProvider(config);
}

export default {
  createProvider,
  capabilitiesFor,
  describeProvider,
  contextWindowFor,
  replyCapFor,
  replyLimit,
  normalizeUsage,
  createStreamParser,
  retryPlan,
  retryAfterMs,
  explainFailure,
  PROTOCOLS,
};
