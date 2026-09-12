// Understanding the model that is loaded, and fitting the agent to it.
//
// A local model is not one thing. The same name at two quantisations wants two
// different context windows, and the window that fits on a 64 GB workstation will
// swap on a 16 GB laptop. So rather than shipping one set of defaults and hoping,
// this module asks three questions — what is this model, what is this machine, and
// what do the two of them together allow — and answers them in numbers the user can
// check. Everything here is pure: no network, no writes, no globals. The provider
// hands in whatever metadata it managed to fetch and gets back a list of proposed
// changes, each with the reason it is proposed. Applying them is somebody else's
// decision, deliberately: a tool that silently rewrites your settings when you
// switch models is a tool you stop trusting.
import os from "node:os";
import { LOCAL_PROVIDERS } from "./pricing.js";
import { LEAN_GROUPS } from "./tools/index.js";
import { isUnlimited, settingNumber } from "./config.js";
import { DEFAULT_WINDOW } from "./context.js";
import { contextWindowFor, isLocalConfig } from "./providers.js";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

// ─── quantisation ───────────────────────────────────────────────────────────────

// Bits per weight, including the block scales and mins that a k-quant stores
// alongside the weights. These are the measured sizes, not the nominal ones: a
// "4-bit" q4_K_M file really costs about 4.8 bits a weight, and using 4 here would
// under-count a 14B model by more than a gigabyte.
export const QUANT_BITS = {
  q2_k: 3.35,
  q3_k_s: 3.5,
  q3_k_m: 3.9,
  q3_k_l: 4.3,
  q3_k: 3.9,
  q4_0: 4.55,
  q4_1: 5.0,
  q4_k_s: 4.6,
  q4_k_m: 4.85,
  q4_k: 4.85,
  iq4_nl: 4.7,
  iq4_xs: 4.35,
  q5_0: 5.55,
  q5_1: 6.0,
  q5_k_s: 5.55,
  q5_k_m: 5.7,
  q5_k: 5.7,
  q6_k: 6.6,
  q8_0: 8.5,
  fp8: 8.5,
  f16: 16,
  fp16: 16,
  bf16: 16,
  f32: 32,
  fp32: 32,
};

// The quantisation the file is in, normalised to a key of the table above. Ollama
// spells it "Q4_K_M", a filename spells it "q4_k_m", and a hosted provider does not
// spell it at all — which is the right answer for a model we do not host.
export function matchQuant(label) {
  const text = String(label || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  if (!text) return null;
  if (QUANT_BITS[text]) return { quant: text, bits: QUANT_BITS[text] };
  let best = null;
  for (const key of Object.keys(QUANT_BITS)) {
    if (text.includes(key) && (!best || key.length > best.length)) best = key;
  }
  return best ? { quant: best, bits: QUANT_BITS[best] } : null;
}

export function quantBits(label) {
  return matchQuant(label)?.bits ?? null;
}

// ─── reading a model name ───────────────────────────────────────────────────────

// A model id carries more than an identity. "qwen2.5-coder:14b-instruct-q4_K_M"
// states the family, the parameter count and the quantisation, and every one of
// those changes what the model needs from the machine. Names are not a standard, so
// this is a reading rather than a parse: anything it cannot see it leaves null, and
// a null travels honestly through the rest of the module as "we do not know".
const MIXTURE = /(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*b(?![a-z0-9])/;
const ACTIVE = /(?:^|[^a-z0-9])a(\d+(?:\.\d+)?)\s*b(?![a-z0-9])/;
const SIZE = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)\s*([bm])(?![a-z0-9])/g;

export function parseModelId(id) {
  const raw = String(id || "").trim();
  const lower = raw.toLowerCase();
  const colon = lower.lastIndexOf(":");
  const base = colon > 0 ? lower.slice(0, colon) : lower;
  const tag = colon > 0 ? lower.slice(colon + 1) : "";
  // A repository path is a route to the weights, not a family name. The last
  // segment is the only part that describes the model, and a size or a role suffix
  // describes the build rather than the family it belongs to.
  const family = (base.split("/").pop() || base)
    .replace(/[-_](instruct|chat|it|text|base|latest|v\d+(?:\.\d+)?)$/i, "")
    .replace(/[-_]\d+(?:\.\d+)?[bm]$/i, "");

  let params = null;
  let active = null;
  let experts = null;

  const mixture = MIXTURE.exec(lower);
  if (mixture) {
    experts = Number(mixture[1]);
    active = Number(mixture[2]) * 1e9;
    // A mixture shares its attention across the experts, so the total is not simply
    // experts times size — Mixtral 8x7B is 46.7B, not 56B. Eighty-five per cent is
    // the ratio that holds across the published mixtures.
    params = Math.round(experts * active * 0.85);
  } else {
    const activeMatch = ACTIVE.exec(lower);
    if (activeMatch) active = Number(activeMatch[1]) * 1e9;
    SIZE.lastIndex = 0;
    for (let found = SIZE.exec(lower); found; found = SIZE.exec(lower)) {
      const size = Number(found[1]) * (found[2] === "m" ? 1e6 : 1e9);
      if (Number.isFinite(size) && (params === null || size > params)) params = size;
    }
  }

  const found = matchQuant(tag) || matchQuant(lower);
  return {
    id: raw,
    family,
    tag,
    params,
    activeParams: active,
    experts,
    quant: found?.quant || "",
    bits: found?.bits ?? null,
  };
}

// ─── what a family wants ────────────────────────────────────────────────────────

// Sampling settings are not a matter of taste for every model. A reasoning model
// run at a low temperature falls into repetition loops — Qwen publish 0.6 and 0.95
// for their thinking models and mean it — while a coder model at 0.7 invents API
// calls that do not exist. Matched by substring, longest match winning, so a dated
// tag and a distilled variant land on the same entry.
export const FAMILY_TRAITS = {
  "qwen2.5-coder": { temperature: 0.15, topP: 0.9, why: "Qwen's coder models are tuned for exact completions and drift at higher temperatures" },
  "deepseek-coder": { temperature: 0.15, topP: 0.9, why: "a coder model is being asked for exact syntax, not for variety" },
  codellama: { temperature: 0.15, topP: 0.9, why: "a coder model is being asked for exact syntax, not for variety" },
  codestral: { temperature: 0.15, topP: 0.9, why: "a coder model is being asked for exact syntax, not for variety" },
  starcoder: { temperature: 0.1, topP: 0.9, why: "a fill-in-the-middle model wants the single most likely continuation" },
  "deepseek-r1": { temperature: 0.6, topP: 0.95, reasoning: true, why: "DeepSeek publish 0.6 for R1; lower temperatures make it loop" },
  qwq: { temperature: 0.6, topP: 0.95, reasoning: true, why: "QwQ repeats itself below 0.6, which is Qwen's own guidance" },
  qwen3: { temperature: 0.6, topP: 0.95, reasoning: true, why: "Qwen's guidance for Qwen3 thinking is 0.6 with top-p 0.95" },
  magistral: { temperature: 0.7, topP: 0.95, reasoning: true, why: "Mistral publish 0.7 for Magistral's reasoning traces" },
  gemma: { temperature: 0.2, topP: 0.95, why: "Gemma is trained with a wide top-p and answers code questions best at a low temperature" },
  phi: { temperature: 0.2, topP: 0.9, why: "the Phi models are small and precise; a low temperature keeps them on task" },
  llama: { temperature: 0.2, topP: 0.9, why: "a low temperature is what a code task wants from a general model" },
  mistral: { temperature: 0.2, topP: 0.9, why: "a low temperature is what a code task wants from a general model" },
  "gpt-oss": { temperature: 0.3, topP: 0.95, reasoning: true, why: "gpt-oss reasons before it answers and wants a little room to do it" },
};

export function traitsFor(profile = {}) {
  const hay = `${profile.family || ""} ${profile.id || ""}`.toLowerCase();
  let best = null;
  for (const [key, traits] of Object.entries(FAMILY_TRAITS)) {
    if (hay.includes(key) && (!best || key.length > best.key.length)) best = { key, ...traits };
  }
  return best;
}

// ─── how much memory a token of context costs ───────────────────────────────────

// The KV cache is the cost nobody sees coming. It is two tensors per layer, sized by
// the number of key/value heads rather than by the number of attention heads, so a
// grouped-query model is far cheaper per token than its parameter count suggests —
// and a deep one is far dearer. Where the real shape is known, this is arithmetic.
// Where it is not, these are the shapes the published models of each size actually
// use, and the answer is marked as an estimate so the UI can say so.
const KV_SHAPES = [
  { upTo: 1.5e9, layers: 28, kvHeads: 2, headDim: 128 },
  { upTo: 4e9, layers: 36, kvHeads: 4, headDim: 128 },
  { upTo: 9e9, layers: 28, kvHeads: 8, headDim: 128 },
  { upTo: 16e9, layers: 48, kvHeads: 8, headDim: 128 },
  { upTo: 40e9, layers: 64, kvHeads: 8, headDim: 128 },
  { upTo: 90e9, layers: 80, kvHeads: 8, headDim: 128 },
  { upTo: Infinity, layers: 96, kvHeads: 8, headDim: 128 },
];

export function kvBytesPerToken(profile = {}) {
  const bytes = Number(profile.cacheBytes) || 2; // Ollama keeps the cache in f16
  const layers = Number(profile.layers) || 0;
  const kvHeads = Number(profile.kvHeads) || 0;
  const headDim = Number(profile.headDim) || 0;
  if (layers > 0 && kvHeads > 0 && headDim > 0) {
    return { bytes: 2 * layers * kvHeads * headDim * bytes, estimated: false };
  }
  const params = Number(profile.params) || 0;
  if (!params) return { bytes: 64 * 1024, estimated: true };
  const shape = KV_SHAPES.find((entry) => params <= entry.upTo) || KV_SHAPES[KV_SHAPES.length - 1];
  return { bytes: 2 * shape.layers * shape.kvHeads * shape.headDim * bytes, estimated: true };
}

// What the weights themselves occupy once loaded. A mixture keeps every expert
// resident even though it only routes through a few, so the total is what counts.
export function weightBytes(profile = {}) {
  // A server that reported the file size has told us the truth; arithmetic from a
  // parameter count and a quantisation name is only the fallback. The size of a
  // *loaded* model is deliberately not used here: it already includes the cache.
  const measured = Number(profile.fileBytes) || 0;
  if (measured > 0) return measured;
  const params = Number(profile.params) || 0;
  const bits = Number(profile.bits) || 0;
  if (!params) return 0;
  return Math.round((params * (bits || 16)) / 8);
}

// ─── the machine ────────────────────────────────────────────────────────────────

// Everything here comes from node:os, which is honest about total memory and less so
// about free memory: on Linux os.freemem() reports pages that are entirely unused and
// ignores the page cache, so it reads far lower than what a process could actually
// get. The fit is therefore planned against total memory minus a reserve, and free
// memory is reported separately as a caution rather than used as the budget.
export function machineProfile({ vramGb = 0, ramReserveGb = 0, env = null } = {}) {
  const source = env || {};
  const totalBytes = Number(source.totalBytes) || os.totalmem();
  const freeBytes = Number(source.freeBytes) || os.freemem();
  const cpus = Number(source.cpus) || (os.cpus() || []).length || 1;
  const platform = source.platform || process.platform;
  const reserveBytes = ramReserveGb > 0
    ? Math.round(ramReserveGb * GIB)
    // Leaving a fifth of the machine, or two gigabytes, whichever is larger: an
    // editor, a browser and a build all have to keep running beside the model.
    : Math.max(2 * GIB, Math.round(totalBytes * 0.2));
  const vramBytes = vramGb > 0 ? Math.round(vramGb * GIB) : 0;
  // Half a gigabyte of a card is gone before a model loads: the display, the driver
  // and the compute buffers all live there too.
  const budgetBytes = vramBytes ? Math.max(0, vramBytes - 512 * MIB) : Math.max(0, totalBytes - reserveBytes);
  return {
    platform,
    arch: source.arch || os.arch(),
    cpus,
    totalBytes,
    freeBytes,
    reserveBytes,
    vramBytes,
    budgetBytes,
    where: vramBytes ? "gpu" : "ram",
  };
}

// The ladder of windows worth suggesting. People type 32k, not 31744, and a provider
// that pages its cache in blocks gains nothing from an odd number, so a fitted window
// is rounded down to a step somebody would have chosen themselves. The ladder runs as
// far as the numCtx setting will accept, because a machine with a terabyte of memory
// and a small model really can hold a window this side of absurd, and stopping the
// ladder short would cap it with a number nobody chose.
export const WINDOW_STEPS = [
  2048, 4096, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304,
  131072, 196608, 262144, 393216, 524288, 786432, 1048576,
  1572864, 2097152, 3145728, 4194304, 6291456, 8388608, 12582912, 16777216,
];

// Where to stop when nothing at all has been said: no trained length from the model and
// no window asked for. Every model built in the last two years handles this much, and
// going further on a pure guess is how a run ends up with a cache larger than the
// weights and answers that drift in the middle. This is a default, not a ceiling —
// the moment either the model or the user names a number, this stops applying, which
// is what makes `numCtx max` able to reach the whole of what memory can hold.
export const UNKNOWN_TRAINED = 32768;

export function roundWindow(tokens) {
  const size = Math.floor(Number(tokens) || 0);
  let best = WINDOW_STEPS[0];
  for (const step of WINDOW_STEPS) if (step <= size) best = step;
  return best;
}

// How much context this model can be given on this machine. The limits are reported
// separately, because which one bites is the thing the user wants to know: a window
// capped by the model is a fact of the weights, one capped by memory is an invitation
// to close a browser or buy a card.
//
// `wanted` may be Infinity, which is how `numCtx max` arrives here. It is not a limit
// then — it is the removal of one: the caution default stops applying and the answer
// becomes the largest window this machine can actually back, which is the whole point
// of asking for the maximum rather than a number.
export function fitContext({ profile = {}, machine = null, wanted = 0 } = {}) {
  const box = machine || machineProfile();
  const kv = kvBytesPerToken(profile);
  const weights = weightBytes(profile);
  // Activations, compute buffers and the graph itself. A tenth of the weights is the
  // ratio llama.cpp actually reserves, with half a gigabyte as the floor.
  const overhead = Math.max(512 * MIB, Math.round(weights * 0.1));
  const room = Math.max(0, box.budgetBytes - weights - overhead);
  const affordable = kv.bytes ? Math.floor(room / kv.bytes) : 0;
  const trained = Number(profile.trainedContext) || 0;
  // `wanted` is a window somebody asked for, and 0 here means nobody asked — which is
  // not the same as the 0 that the numCtx *setting* accepts as a spelling of unlimited.
  // The two meanings are kept apart deliberately: this function is called with 0 by
  // every caller that wants a recommendation rather than a maximum.
  const requested = wanted === Infinity || (typeof wanted === "string" && isUnlimited(wanted))
    ? Infinity
    : Math.max(0, Number(wanted) || 0);
  const asked = requested > 0 ? requested : 0;
  const unlimited = asked === Infinity;
  const limits = [
    { tokens: affordable, by: "memory" },
    trained ? { tokens: trained, by: "model" } : null,
    // Nobody said what length this model was trained for and nobody asked for a window
    // either. Memory alone would happily allocate a quarter of a million tokens of cache
    // for a 3B model, and the server would accept it, and the answers past the trained
    // length would quietly get worse — so a silence on both sides settles here. Say
    // anything at all, including `max`, and this stops applying.
    !trained && !asked ? { tokens: UNKNOWN_TRAINED, by: "caution" } : null,
    asked && Number.isFinite(asked) ? { tokens: asked, by: "your setting" } : null,
  ].filter(Boolean);
  const tightest = limits.reduce((low, entry) => (entry.tokens < low.tokens ? entry : low), limits[0]);
  return {
    tokens: roundWindow(tightest.tokens),
    exact: tightest.tokens,
    limitedBy: tightest.by,
    affordable,
    trained,
    asked: Number.isFinite(asked) ? asked : Infinity,
    unlimited,
    // Whether the trained length is a fact or an absence. A window chosen with this
    // false is a window chosen without the one number that would have settled it.
    trainedKnown: trained > 0,
    kvBytesPerToken: kv.bytes,
    kvEstimated: kv.estimated,
    weightBytes: weights,
    overheadBytes: overhead,
    budgetBytes: box.budgetBytes,
    fitsInMemory: weights + overhead < box.budgetBytes,
  };
}

// What to actually put on the wire for the context window.
//
// A provider needs an integer. `numCtx max` is not one, and neither Infinity nor NaN can
// be sent — JSON.stringify turns both into null, which a server reads as "no preference"
// and answers with its own small default, the opposite of what was asked for. So the
// word is turned into the largest real figure the measurement supports, and the fact
// that a substitution happened is returned rather than hidden, for the caller to say
// once. contextGuard off means the trained length is asked for outright and the server
// gets to answer for it, which is the right call on a hosted model whose memory is not
// this machine's problem.
export function resolveWindow({ config = {}, profile = null, machine = null, fit = null } = {}) {
  const asked = settingNumber(config.numCtx, DEFAULT_WINDOW);
  const unlimited = asked === Infinity;
  const userPinned = Boolean(config.sources?.numCtx && config.sources.numCtx !== "default" && config.sources.numCtx !== "auto");

  // If the user explicitly set a non-default numeric numCtx, strictly respect their choice
  if (!unlimited && (userPinned || (Number(config.numCtx) > 0 && Number(config.numCtx) !== DEFAULT_WINDOW))) {
    const tokens = Math.max(1024, Math.floor(asked));
    return { tokens, asked, unlimited: false, guarded: false, by: "your setting", note: "" };
  }

  const shape = profile || {};
  const guard = config.contextGuard !== false;
  const trained = Number(shape.trainedContext) || 0;
  const local = shape.local ?? (isLocalConfig(config) || isLocalProvider(config));

  // If numCtx is not explicitly user-pinned, dynamically scale according to model & machine
  if (!unlimited && (config.model || shape.id)) {
    if (!local) {
      const modelCap = contextWindowFor({ ...config, model: shape.id || config.model });
      const tokens = Math.max(1024, trained || modelCap);
      return {
        tokens, asked, unlimited: false, guarded: false, by: "model",
        note: `dynamically scaled to ${shape.id || config.model}'s full ${tokens.toLocaleString("en-US")} token context window`,
      };
    } else {
      const box = machine || machineProfile({ vramGb: config.vramGb, ramReserveGb: config.ramReserveGb });
      const measured = fit || fitContext({ profile: shape, machine: box, wanted: 0 });
      if (measured && measured.tokens > DEFAULT_WINDOW && measured.fitsInMemory) {
        return {
          tokens: measured.tokens, asked, unlimited: false, guarded: true, by: measured.limitedBy,
          note: `dynamically scaled to ${measured.tokens.toLocaleString("en-US")} tokens based on computer memory`,
        };
      }
    }
  }

  if (!unlimited) {
    const tokens = Math.max(1024, Math.floor(asked));
    return { tokens, asked, unlimited: false, guarded: false, by: "your setting", note: "" };
  }

  if (!guard) {
    // Nothing is measured and nothing is held back: ask for the trained length if the
    // model named one, and for the top of the ladder if it did not. A provider that
    // cannot back it will say so, which is the trade this setting exists to make.
    const tokens = trained || WINDOW_STEPS[WINDOW_STEPS.length - 1];
    return {
      tokens, asked, unlimited: true, guarded: false, by: trained ? "model" : "the ceiling",
      note: `asked for an unlimited window and contextGuard is off, so ${tokens.toLocaleString("en-US")} tokens went out unchecked`,
    };
  }
  // A hosted model's cache is held on somebody else's hardware, so this machine's memory
  // is not a limit on its window and measuring it would report a limit that is not there.
  // The only real ceiling is the length the model was trained for.
  if (!local) {
    const tokens = trained || WINDOW_STEPS[WINDOW_STEPS.length - 1];
    return {
      tokens, asked, unlimited: true, guarded: true, by: trained ? "model" : "the ceiling",
      note: trained
        ? `an unlimited window on a hosted model is the whole ${tokens.toLocaleString("en-US")} tokens ${shape.id || "it"} was trained for; this machine's memory does not come into it`
        : `nothing states how long a window ${shape.id || "this model"} accepts, so an unlimited window asks for ${tokens.toLocaleString("en-US")} tokens and lets the provider answer for it`,
    };
  }
  const measured = fit || fitContext({ profile: shape, machine, wanted: Infinity });
  const tokens = Math.max(1024, measured.tokens);
  const parts = [`an unlimited window came out as ${tokens.toLocaleString("en-US")} tokens`];
  if (measured.limitedBy === "memory") parts.push(`held there by memory, not by ${shape.id || "the model"}`);
  else if (measured.limitedBy === "model") parts.push(`which is the whole length ${shape.id || "this model"} was trained for`);
  if (measured.kvEstimated) parts.push("the cache size is an estimate, so treat it as approximate");
  return { tokens, asked, unlimited: true, guarded: true, by: measured.limitedBy, note: parts.join("; ") };
}

export function formatBytes(bytes) {
  const size = Number(bytes) || 0;
  if (size >= GIB) return `${Math.round((size / GIB) * 10) / 10} GB`;
  if (size >= MIB) return `${Math.round(size / MIB)} MB`;
  if (size >= 1024) return `${Math.round(size / 1024)} KB`;
  return `${size} bytes`;
}

export function isLocalProvider(config = {}) {
  return String(config.kind) === "ollama" || LOCAL_PROVIDERS.has(String(config.provider || "").toLowerCase());
}

// ─── reading what the server tells us ───────────────────────────────────────────

function num(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

// "14.8B" and "270M" are how Ollama reports a parameter count in prose.
function parseSizeLabel(label) {
  const match = /^([\d.]+)\s*([bmk])/i.exec(String(label || "").trim());
  if (!match) return 0;
  const scale = { b: 1e9, m: 1e6, k: 1e3 }[match[2].toLowerCase()] || 1;
  return Math.round(Number(match[1]) * scale);
}

const CAPABILITY_KEYS = ["completion", "tools", "thinking", "vision", "insert", "embedding"];

function capabilityMap(list) {
  const have = new Set((Array.isArray(list) ? list : []).map((item) => String(item).toLowerCase()));
  return Object.fromEntries(CAPABILITY_KEYS.map((key) => [key, have.has(key)]));
}

// Ollama's /api/show is the richest description of a model any of these servers
// gives us: the GGUF metadata comes through whole, which means the layer count and
// the key/value head count — the two numbers the cache size actually depends on —
// are facts here rather than guesses.
export function readOllamaShow(data, id = "") {
  const show = data || {};
  const info = show.model_info || {};
  const details = show.details || {};
  const arch = String(info["general.architecture"] || details.family || "").toLowerCase();
  const at = (suffix) => num(info[`${arch}.${suffix}`]);
  const heads = at("attention.head_count");
  const kvHeads = at("attention.head_count_kv") || heads;
  const embedding = at("embedding_length");
  const headDim = at("attention.key_length") || (heads && embedding ? Math.round(embedding / heads) : 0);
  const named = parseModelId(id || show.model || "");
  const capabilities = capabilityMap(show.capabilities);
  // A model that lists no capabilities at all is an older build of Ollama. The
  // template is the fallback: a chat template that iterates .Tools can call them.
  if (!Array.isArray(show.capabilities) || !show.capabilities.length) {
    capabilities.tools = /\{\{-?\s*(?:if|range)?\s*\.?\s*Tools|ToolCalls/i.test(String(show.template || ""));
    capabilities.completion = true;
  }
  // The Modelfile may pin a window of its own, which is what the model loads with
  // unless the request overrides it — worth knowing when a request seems to be ignored.
  const pinned = /(?:^|\n)\s*num_ctx\s+(\d+)/i.exec(String(show.parameters || ""));
  return {
    ...named,
    architecture: arch || named.family,
    family: details.family || named.family,
    params: num(info["general.parameter_count"]) || parseSizeLabel(details.parameter_size) || named.params,
    quant: details.quantization_level || named.quant,
    bits: quantBits(details.quantization_level) ?? named.bits,
    layers: at("block_count"),
    heads,
    kvHeads,
    headDim,
    embedding,
    trainedContext: at("context_length"),
    modelfileContext: pinned ? Number(pinned[1]) : 0,
    capabilities,
    source: "ollama /api/show",
  };
}

// /api/ps describes what is loaded right now, which answers two questions no static
// metadata can: whether the weights made it onto the card, and what window the
// running copy was actually given.
export function readOllamaPs(data, id = "") {
  const wanted = String(id || "").toLowerCase();
  const list = Array.isArray(data?.models) ? data.models : [];
  const entry = list.find((item) => String(item.name || item.model || "").toLowerCase() === wanted)
    || list.find((item) => String(item.name || item.model || "").toLowerCase().startsWith(wanted.split(":")[0]))
    || null;
  if (!entry) return { loaded: false };
  const size = num(entry.size);
  const vram = num(entry.size_vram);
  return {
    loaded: true,
    residentBytes: size,
    vramBytes: vram,
    // Everything on the card, some of it, or none: the three cases have very
    // different speeds, and a split load is the one worth telling the user about.
    placement: vram === 0 ? "cpu" : vram >= size * 0.98 ? "gpu" : "split",
    loadedContext: num(entry.context_length),
  };
}

// One reader for every OpenAI-shaped server, because each of them hides the window
// under a different key: vLLM says max_model_len, LM Studio says max_context_length,
// llama.cpp buries n_ctx_train in a meta object, and OpenRouter says context_length.
export function readOpenAIModel(entry, id = "") {
  const item = entry || {};
  const meta = item.meta || {};
  const named = parseModelId(id || item.id || "");
  const window = num(item.max_model_len) || num(item.max_context_length) || num(item.context_length)
    || num(item.context_window) || num(meta.n_ctx_train);
  const loaded = num(item.loaded_context_length) || num(meta.n_ctx);
  const params = num(meta.n_params) || named.params;
  return {
    ...named,
    architecture: item.arch || named.family,
    params,
    quant: item.quantization || named.quant,
    bits: quantBits(item.quantization) ?? named.bits,
    // A server that reports the file size on disk has told us the true weight size,
    // which beats any arithmetic from a parameter count and a quantisation name.
    fileBytes: num(meta.size),
    trainedContext: window,
    loadedContext: loaded,
    capabilities: capabilityMap(item.capabilities),
    source: item.max_context_length ? "LM Studio /api/v0/models" : "the provider's model list",
  };
}

// ─── one profile, from whatever was available ───────────────────────────────────

export const TIERS = [
  { upTo: 2e9, tier: "tiny", about: "a model this small needs the window kept for code, not for instructions" },
  { upTo: 5e9, tier: "small", about: "capable on one file at a time; keep the tool set and the briefing short" },
  { upTo: 16e9, tier: "medium", about: "comfortable with a full tool set if the window allows it" },
  { upTo: 50e9, tier: "large", about: "no need to economise beyond what memory forces" },
  { upTo: Infinity, tier: "huge", about: "the machine, not the model, is the limit here" },
];

export function tierOf(params) {
  const size = Number(params) || 0;
  if (!size) return { tier: "unknown", about: "the parameter count is not stated, so nothing is assumed from it" };
  return TIERS.find((entry) => size <= entry.upTo) || TIERS[TIERS.length - 1];
}

// Everything the rest of the program should need to know about the loaded model,
// assembled from whichever of the three sources answered. Nothing throws: an
// unreachable server, a provider with no metadata endpoint and a model nobody has
// heard of all produce a profile, just a thinner one.
export function modelProfile({
  id = "",
  config = {},
  show = null,
  ps = null,
  listing = null,
  trainedContext = 0,
  capabilities = null,
  defaults = null,
  source = "",
} = {}) {
  const base = show ? readOllamaShow(show, id) : listing ? readOpenAIModel(listing, id) : { ...parseModelId(id), capabilities: capabilityMap([]), source: source || "the model's name" };
  const running = ps ? readOllamaPs(ps, id) : { loaded: false };
  const profile = {
    ...base,
    ...running,
    id: id || base.id,
    local: isLocalProvider(config),
    trainedContext: Number(base.trainedContext) || Number(trainedContext) || 0,
  };
  // A provider that states its own capability list has the last word: it knows what it
  // will actually send, where a name and a chat template are only evidence.
  if (Array.isArray(capabilities) && capabilities.length) {
    profile.capabilities = capabilityMap(capabilities);
  }
  // Sampling defaults published by the vendor beat anything guessed from a family name.
  if (defaults && typeof defaults === "object" && Object.keys(defaults).length) profile.defaults = { ...defaults };
  const tier = tierOf(profile.params);
  profile.tier = tier.tier;
  profile.tierNote = tier.about;
  profile.reasoning = Boolean(profile.capabilities?.thinking || traitsFor(profile)?.reasoning);
  return profile;
}

// The one call the rest of the program makes: ask the provider what it knows about the
// model it is about to talk to, and turn whatever came back into a profile. A provider
// with no describeModel, an unreachable server and a model nobody has heard of all end
// here with a usable answer rather than an exception.
export async function describeLoadedModel({ provider = null, config = {}, id = "" } = {}) {
  const model = id || config.model || "";
  let described = null;
  try {
    if (typeof provider?.describeModel === "function") described = await provider.describeModel(model);
  } catch { described = null; }
  return modelProfile({ ...(described || {}), id: model, config });
}

// ─── fitting the agent to the model ─────────────────────────────────────────────

// A value the user chose is a value we do not touch. Provenance is what makes that
// promise keepable: loadConfig records where every setting came from, and only the
// ones still sitting at their built-in default are open to being tuned.
export function isTunable(key, sources = null) {
  if (!sources) return true;
  const from = sources[key];
  return !from || from === "default" || from === "auto";
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// The rules. Each one looks at the profile, the machine and the window that fits, and
// either proposes a setting with the reason it is proposing it or says nothing. They
// are written as data rather than as a long function so a rule can be read, argued
// with and tested on its own.
export const RULES = [
  function contextWindow({ profile, config, machine, fit, local }) {
    if (!local || !fit.tokens) return null;
    // Already asked for everything, and more plainly than a rule could. Proposing a
    // number here would be proposing a ceiling where the user asked for none, so the
    // measurement is offered as something to know rather than as something to change.
    if (isUnlimited(config?.numCtx)) {
      const measured = fitContext({ profile, machine, wanted: Infinity });
      return {
        hint: `numCtx is unlimited, so each turn runs in the largest window this machine can back — about ${measured.tokens.toLocaleString("en-US")} tokens, held there by ${measured.limitedBy}. /set numCtx ${measured.tokens} would pin it to that figure instead.`,
      };
    }
    const cache = formatBytes(fit.kvBytesPerToken * fit.tokens);
    const why = fit.limitedBy === "model"
      ? `${profile.id || "this model"} was trained for ${fit.trained.toLocaleString("en-US")} tokens, and the whole of it fits here`
      : fit.limitedBy === "caution"
        ? `nothing told us what length ${profile.id || "this model"} was trained for, so this stops at ${UNKNOWN_TRAINED.toLocaleString("en-US")} tokens, which every recent model handles; raise it with /set numCtx if you know it goes further`
        : `every token of context costs ${formatBytes(fit.kvBytesPerToken)} of key-value cache, so this window is ${cache} on top of ${formatBytes(fit.weightBytes)} of weights`;
    return { key: "numCtx", to: fit.tokens, why };
  },

  function sampling({ profile }) {
    // The vendors' published defaults are deliberately not used here: Google ships
    // Gemini with temperature 1, which is right for prose and wrong for a patch. What
    // the family is known to want for code is the better advice, and a model whose
    // family we do not recognise gets left alone.
    const traits = traitsFor(profile);
    if (!traits) return null;
    return [
      { key: "temperature", to: traits.temperature, why: traits.why },
      { key: "topP", to: traits.topP, why: traits.why },
    ];
  },

  function reasoning({ profile }) {
    // A capability list from a server is authoritative. Without one, the family name is
    // all we have, and the reasoning families are well enough known to act on.
    const stated = Boolean(profile.capabilities?.completion);
    const thinks = stated ? Boolean(profile.capabilities.thinking) : Boolean(profile.reasoning);
    if (thinks && !profile.local) {
      return { hint: `${profile.id || "This model"} can reason before it answers. Thinking is off because it is billed like any other output; /set thinking true turns it on.` };
    }
    if (thinks) {
      return { key: "thinking", to: true, why: "this model reports a thinking capability, so its reasoning can be shown as it arrives instead of thrown away" };
    }
    if (profile.local && stated) {
      return { key: "thinking", to: false, why: "this model has no thinking capability, and Ollama refuses a request that asks one that does not to think", breaks: true };
    }
    return null;
  },

  function toolBudget({ window, profile, config }) {
    if (Array.isArray(config.toolGroups) && config.toolGroups.length) return null;
    const small = profile.params > 0 && profile.params <= 4e9;
    // An unknown parameter count is not evidence of a small model, so only a small
    // window or a model we know to be small buys the lean set.
    if (window > 16384 && !small) return null;
    return {
      key: "toolGroups",
      to: [...LEAN_GROUPS],
      why: `the full tool set is about eight thousand tokens of schema before a word is said, where the lean set is under three and a half; in a ${window.toLocaleString("en-US")}-token window that difference is the file you are editing`,
    };
  },

  function briefing({ window, profile }) {
    if (window > 8192 && !(profile.params > 0 && profile.params <= 2e9)) return null;
    return {
      key: "promptStyle",
      to: "brief",
      why: "the full briefing runs to about fifteen hundred tokens, which a small window needs for the file being edited",
    };
  },

  function compaction({ window }) {
    if (window <= 16384) return { key: "compactAt", to: 0.7, why: "summarising a conversation needs room to write the summary, and eighty per cent of a small window does not leave it" };
    if (window >= 200_000) return { key: "compactAt", to: 0.85, why: "a window this large can be filled further before it is worth spending a turn on compaction" };
    return null;
  },

  function delegation({ profile }) {
    if (!profile.params || profile.params > 4e9) return null;
    return {
      key: "maxAgentDepth",
      to: 0,
      why: "a sub-agent pays for the whole system prompt again, and a model this size loses the thread of a task it was handed second-hand",
    };
  },

  function notes({ window }) {
    const budget = Math.max(500, Math.round((window * 0.08) / 500) * 500);
    if (budget >= 8000) return null;
    return { key: "memoryBudget", to: budget, why: "remembered notes should not take more than a twelfth of the window" };
  },

  function layout({ window }) {
    if (window > 8192) return null;
    return { key: "contextTree", to: false, why: "a project tree costs several hundred tokens, which below eight thousand are better spent on the file itself" };
  },
];

// What the rules would do, what they cannot do because the user has already decided,
// and what nobody can do anything about. Applying the result is a separate step, on
// purpose: switching model should never rewrite settings behind the user's back.
export function tune({ profile = {}, config = {}, sources = null, machine = null } = {}) {
  const box = machine || machineProfile({ vramGb: config.vramGb, ramReserveGb: config.ramReserveGb });
  const local = profile.local ?? isLocalProvider(config);
  const fit = fitContext({ profile, machine: box, wanted: 0 });
  // A window the user chose is the window the turn will run in, so every other rule has
  // to reason about that number rather than about the one that would have fitted.
  //
  // An unlimited window is chosen just as deliberately as a number is, and it is not a
  // number — so the figure the resolver would settle on is what the rules are shown.
  // Without this they would all reason about `fit.tokens`, the cautious window nobody
  // asked for, and propose a lean tool set and an early compaction for a session that is
  // actually running in the largest window the machine can hold.
  const unlimited = isUnlimited(config.numCtx);
  const plan = unlimited ? resolveWindow({ config, profile, machine: box }) : null;
  const chosen = unlimited
    ? plan.tokens
    : (Number(config.numCtx) > 0 && !isTunable("numCtx", sources) ? Number(config.numCtx) : 0);
  const window = local
    ? chosen || fit.tokens
    : (unlimited ? plan.tokens : Number(profile.trainedContext) || Number(config.numCtx) || 128_000);

  const proposals = [];
  const hints = [];
  for (const rule of RULES) {
    const result = rule({ profile, config, machine: box, fit, window, local });
    for (const item of Array.isArray(result) ? result : [result]) {
      if (!item) continue;
      // A rule may have something worth saying that is not a setting to change.
      if (item.hint) hints.push(item.hint);
      else proposals.push(item);
    }
  }

  const changes = [];
  const locked = [];
  const warnings = [];
  for (const item of proposals) {
    const from = config[item.key];
    if (same(from, item.to)) continue;
    if (isTunable(item.key, sources)) changes.push({ ...item, from });
    else {
      locked.push({ ...item, from, source: sources?.[item.key] || "you" });
      if (item.breaks) warnings.push(`${item.key} is ${JSON.stringify(from)} because you set it, and ${item.why}.`);
    }
  }

  if (!fit.fitsInMemory && fit.weightBytes) {
    warnings.push(`These weights need ${formatBytes(fit.weightBytes + fit.overheadBytes)} and only ${formatBytes(box.budgetBytes)} is budgeted on this machine. Expect the model to be paged out, or pick a smaller quantisation.`);
  }
  if (local && fit.trained && Number(config.numCtx) > fit.trained) {
    warnings.push(`You are asking for ${Number(config.numCtx).toLocaleString("en-US")} tokens of context but the weights were trained for ${fit.trained.toLocaleString("en-US")}. Past the trained length the model attends to the middle of a long file poorly, whatever the server accepts.`);
  }
  if (profile.placement === "split") {
    warnings.push("Part of these weights is in system memory rather than on the card, which is the difference between tens of tokens a second and a few.");
  }
  if (profile.loaded && profile.loadedContext && Number(config.numCtx) && profile.loadedContext !== Number(config.numCtx)) {
    warnings.push(`The copy running now was loaded with a ${profile.loadedContext.toLocaleString("en-US")}-token window, so asking for ${Number(config.numCtx).toLocaleString("en-US")} makes the server load it again.`);
  }
  if (profile.modelfileContext && profile.modelfileContext < window) {
    warnings.push(`This model's own file pins num_ctx to ${profile.modelfileContext.toLocaleString("en-US")}; the request overrides it, but that is the number its author expected it to work at.`);
  }
  if (local && fit.kvEstimated) {
    warnings.push("The layer and head counts were not reported, so the cache size behind this window is an estimate from the parameter count rather than a measurement.");
  }
  if (box.freeBytes && box.freeBytes < fit.weightBytes) {
    warnings.push(`Only ${formatBytes(box.freeBytes)} is free at the moment, which is less than the weights alone. Close something before the first turn, or expect the first reply to be slow.`);
  }

  return { changes, locked, warnings, hints, fit, machine: box, profile, window, local, traits: traitsFor(profile) };
}

// Apply what was proposed, and record that it came from tuning rather than from the
// user — so a later /tune is free to revise it, and /config can say where it came from.
export function applyTuning(config, changes = [], sources = null) {
  const applied = [];
  for (const change of changes) {
    config[change.key] = change.to;
    if (sources) sources[change.key] = "auto";
    applied.push(change.key);
  }
  return applied;
}

export default {
  QUANT_BITS, FAMILY_TRAITS, WINDOW_STEPS, RULES, TIERS, UNKNOWN_TRAINED,
  quantBits, parseModelId, traitsFor, kvBytesPerToken, weightBytes, machineProfile,
  roundWindow, fitContext, resolveWindow, formatBytes, isLocalProvider, readOllamaShow, readOllamaPs,
  readOpenAIModel, modelProfile, describeLoadedModel, tierOf, isTunable, tune, applyTuning,
};
