// Pricing: turn token counts into a dollar estimate for the hosted providers.
// A local model costs nothing, so the whole point of this table is to make the
// convenience of a hosted API visible while a session runs, rather than a
// surprise on the bill at the end of the month.
//
// Rates are US dollars per million tokens, { in, out }. They are estimates and
// they go stale — a provider is free to change them overnight — so any figure
// here can be overridden per model through the `pricing` config key, and the
// UI always calls the number an estimate rather than a charge.

// Providers that run on the user's own machine. Anything served from here is
// free whatever the model is called, so it never touches the substring table.
export const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "llamacpp", "vllm"]);

// Matched by the longest key that occurs in the model id, so
// "claude-sonnet-4-5-20250629" and "anthropic/claude-sonnet-4-5" both land on
// the sonnet rate, and a more specific key ("gpt-4o-mini") always wins over a
// looser one ("gpt-4o") because the longer match is preferred.
export const PRICING = {
  // Anthropic
  "claude-opus-4": { in: 15, out: 75 },
  "claude-opus": { in: 15, out: 75 },
  "claude-sonnet-4": { in: 3, out: 15 },
  "claude-3-7-sonnet": { in: 3, out: 15 },
  "claude-3-5-sonnet": { in: 3, out: 15 },
  "claude-sonnet": { in: 3, out: 15 },
  "claude-3-5-haiku": { in: 0.8, out: 4 },
  "claude-haiku": { in: 0.8, out: 4 },
  "claude-3-haiku": { in: 0.25, out: 1.25 },
  // OpenAI
  "gpt-4o-mini": { in: 0.15, out: 0.6 },
  "gpt-4o": { in: 2.5, out: 10 },
  "gpt-4.1-nano": { in: 0.1, out: 0.4 },
  "gpt-4.1-mini": { in: 0.4, out: 1.6 },
  "gpt-4.1": { in: 2, out: 8 },
  "o4-mini": { in: 1.1, out: 4.4 },
  "o3-mini": { in: 1.1, out: 4.4 },
  "o3": { in: 2, out: 8 },
  "o1-mini": { in: 1.1, out: 4.4 },
  "o1": { in: 15, out: 60 },
  // Google Gemini
  "gemini-2.0-flash": { in: 0.1, out: 0.4 },
  "gemini-1.5-flash": { in: 0.075, out: 0.3 },
  "gemini-1.5-pro": { in: 1.25, out: 5 },
  "gemini-2.5-pro": { in: 1.25, out: 10 },
  "gemini": { in: 0.1, out: 0.4 },
  // DeepSeek
  "deepseek-reasoner": { in: 0.55, out: 2.19 },
  "deepseek-chat": { in: 0.27, out: 1.1 },
  "deepseek": { in: 0.27, out: 1.1 },
  // Groq (Llama)
  "llama-3.3-70b": { in: 0.59, out: 0.79 },
  "llama-3.1-8b": { in: 0.05, out: 0.08 },
  // Mistral
  "mistral-large": { in: 2, out: 6 },
  "mistral-small": { in: 0.2, out: 0.6 },
  "codestral": { in: 0.3, out: 0.9 },
  // Qwen (OpenRouter / Together, rough)
  "qwen3-coder": { in: 0.3, out: 1.2 },
  "qwen2.5-coder": { in: 0.3, out: 1.2 },
};

// The rate for a model, or null when it is local or simply unknown. `pricing` is
// the user's own override map, checked first so a hand-set rate always wins.
export function priceFor(model, { provider = "", pricing = null } = {}) {
  if (LOCAL_PROVIDERS.has(String(provider).toLowerCase())) return null;
  const id = String(model ?? "").toLowerCase();
  if (!id) return null;
  const table = { ...PRICING, ...(pricing && typeof pricing === "object" ? lower(pricing) : {}) };
  let best = null;
  for (const [key, rate] of Object.entries(table)) {
    if (!rate || typeof rate.in !== "number" || typeof rate.out !== "number") continue;
    if (id.includes(key) && (!best || key.length > best.key.length)) best = { key, rate };
  }
  return best ? { in: best.rate.in, out: best.rate.out, id: best.key } : null;
}

function lower(object) {
  return Object.fromEntries(Object.entries(object).map(([key, value]) => [String(key).toLowerCase(), value]));
}

// Dollars for a usage tally. Returns { usd, known, rate }: known is false when the
// model has no rate, so the caller can say "local" or "unknown" rather than "$0".
export function costOf(usage, { model = "", provider = "", pricing = null } = {}) {
  const rate = priceFor(model, { provider, pricing });
  if (!rate) return { usd: 0, known: false, rate: null };
  const promptTokens = Number(usage?.promptTokens) || 0;
  const completionTokens = Number(usage?.completionTokens) || 0;
  const usd = (promptTokens / 1e6) * rate.in + (completionTokens / 1e6) * rate.out;
  return { usd, known: true, rate };
}

// A short money string. Very small amounts round to a floor rather than "$0.00",
// because "$0.00" reads as free when it is not.
export function formatCost(usd) {
  const value = Number(usd) || 0;
  if (value <= 0) return "$0.00";
  if (value < 0.01) return value < 0.0001 ? "<$0.0001" : `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}

export default { PRICING, LOCAL_PROVIDERS, priceFor, costOf, formatCost };
