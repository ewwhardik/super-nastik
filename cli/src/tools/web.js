// Web tool: one deliberate, approved request out to the network. Nothing is sent, only fetched.
const MAX_BODY_BYTES = 2_000_000;

function fail(message) {
  return { ok: false, summary: "failed", output: message, error: message };
}

const ENTITIES = new Map([
  ["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", "\""], ["apos", "'"], ["nbsp", " "],
  ["mdash", "—"], ["ndash", "–"], ["hellip", "…"], ["rsquo", "’"], ["lsquo", "‘"],
  ["ldquo", "“"], ["rdquo", "”"], ["copy", "©"], ["reg", "®"], ["trade", "™"], ["deg", "°"],
]);

function decodeEntities(text) {
  return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES.get(body.toLowerCase()) ?? whole;
  });
}

// Turn a page into something worth spending tokens on: the title and the readable text.
export function htmlToText(html) {
  const source = String(html ?? "");
  const title = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(source)?.[1] || "").trim());
  const body = source
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|canvas|template|title)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/li\s*>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|tr|h[1-6]|pre|blockquote|table)\s*>/gi, "\n\n")
    .replace(/<li\b[^>]*>/gi, "  - ")
    .replace(/<t[dh]\b[^>]*>/gi, "\t")
    .replace(/<[^>]+>/g, " ");
  const text = decodeEntities(body)
    .replace(/[ \t ]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

export const fetchUrl = {
  name: "fetch_url",
  title: "Fetch",
  group: "web",
  risk: "exec",
  description: "Fetch one http or https URL and return its readable text: documentation, a changelog, an API response, or a page from a local dev server. HTML is reduced to text and JSON is formatted. Every request is shown to the user for approval, because it is the one thing Super Nastik does that leaves the machine. It only reads; it never posts.",
  parameters: {
    type: "object",
    required: ["url"],
    properties: {
      url: { type: "string", description: "Full URL, including http:// or https://" },
      max_chars: { type: "integer", description: "Characters of text to return (default 8000, maximum 40000)" },
      raw: { type: "boolean", description: "Return the response body untouched instead of extracted text" },
      why: { type: "string", description: "One short sentence explaining what you are looking for" },
    },
  },
  summarize: (args) => String(args?.url ?? ""),
  async preview(args) {
    const why = String(args?.why ?? "").trim();
    return [`GET ${String(args?.url ?? "").trim()}`, why ? `  reason: ${why}` : ""].filter(Boolean).join("\n");
  },
  async run(args, ctx) {
    if (typeof fetch !== "function") return fail("This Node.js build has no global fetch, so fetch_url cannot work. Ask the user to run Node.js 18.17 or newer.");
    const raw = String(args?.url ?? "").trim();
    if (!raw) return fail("url is required.");
    let target;
    try { target = new URL(raw); } catch { return fail(`That is not a valid URL: ${raw}`); }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return fail(`Only http and https URLs are allowed, not ${target.protocol.replace(":", "")}.`);
    }

    const decision = await ctx.approve({
      kind: "exec",
      key: "fetch",
      readOnly: false,
      title: `Fetch ${target.host}${target.pathname.length > 24 ? `${target.pathname.slice(0, 23)}…` : target.pathname}`,
      detail: await this.preview(args, ctx),
    });
    if (decision === "deny") {
      const message = "The user denied this request. Do not retry it; work from what you already know, or ask them for the content.";
      return { ok: false, summary: "denied", output: message, error: message };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    if (timer.unref) timer.unref();
    const relay = () => controller.abort();
    ctx.signal?.addEventListener?.("abort", relay, { once: true });

    let response;
    try {
      response = await fetch(target, {
        redirect: "follow",
        signal: controller.signal,
        headers: { "User-Agent": "Super Nastik CLI", Accept: "text/html,application/json,text/plain,*/*" },
      });
    } catch (error) {
      clearTimeout(timer);
      ctx.signal?.removeEventListener?.("abort", relay);
      const reason = error.name === "AbortError" ? "the request timed out or was cancelled" : error.message;
      return fail(`Could not fetch ${target.href}: ${reason}`);
    }

    const type = String(response.headers.get("content-type") || "").toLowerCase();
    const isText = /^(text\/|application\/(json|xml|javascript|x-ndjson|ld\+json))/.test(type) || !type;
    if (!isText) {
      clearTimeout(timer);
      ctx.signal?.removeEventListener?.("abort", relay);
      return fail(`${target.href} returned ${type || "an unknown content type"}, which is not text. fetch_url only reads text.`);
    }

    let body;
    try {
      const buffer = await response.arrayBuffer();
      body = Buffer.from(buffer.byteLength > MAX_BODY_BYTES ? buffer.slice(0, MAX_BODY_BYTES) : buffer).toString("utf8");
    } catch (error) {
      return fail(`Could not read the response from ${target.href}: ${error.message}`);
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener?.("abort", relay);
    }

    const cap = Math.max(500, Math.min(Number(args?.max_chars) || 8000, 40_000));
    let title = "";
    let text = body;
    if (args?.raw !== true) {
      if (type.includes("json")) {
        try { text = JSON.stringify(JSON.parse(body), null, 2); } catch { text = body; }
      } else if (type.includes("html") || /^\s*<(!doctype|html)\b/i.test(body)) {
        const extracted = htmlToText(body);
        title = extracted.title;
        text = extracted.text;
      }
    }
    const trimmed = text.length > cap ? `${text.slice(0, cap)}\n[trimmed at ${cap} of ${text.length} characters — raise max_chars if you need more]` : text;
    const header = [
      `${response.status} ${response.statusText || ""}`.trim(),
      response.url && response.url !== target.href ? `redirected to ${response.url}` : target.href,
      type || "unknown type",
      title ? `title: ${title}` : "",
    ].filter(Boolean).join("  ·  ");

    return {
      ok: response.ok,
      summary: `${response.status}, ${text.length} chars`,
      output: `${header}\n\n${trimmed || "(empty response)"}`,
      error: response.ok ? undefined : `${target.href} returned ${response.status}`,
      data: { status: response.status, chars: text.length, type },
    };
  },
};

// Pull the real destination out of a DuckDuckGo redirect link. The HTML endpoint
// wraps every result as //duckduckgo.com/l/?uddg=<encoded target>, so the encoded
// parameter is the URL worth returning.
export function unwrapDuckDuckGo(href) {
  const raw = String(href || "").trim();
  if (!raw) return "";
  const match = /[?&]uddg=([^&]+)/.exec(raw);
  if (match) { try { return decodeURIComponent(match[1]); } catch { /* fall through */ } }
  if (raw.startsWith("//")) return `https:${raw}`;
  return raw;
}

// Turn DuckDuckGo's HTML results page into a list of {title, url, snippet}. Kept
// pure and exported so it can be checked against a saved page without a network.
export function parseDuckDuckGo(html) {
  const source = String(html || "");
  const results = [];
  const linkRe = /<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a\b[^>]*class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippets = [];
  let snip;
  while ((snip = snippetRe.exec(source))) snippets.push(clean(snip[1]));
  let hit;
  let index = 0;
  while ((hit = linkRe.exec(source))) {
    const url = unwrapDuckDuckGo(hit[1]);
    const title = clean(hit[2]);
    if (!url || !title) { index += 1; continue; }
    results.push({ title, url, snippet: snippets[index] || "" });
    index += 1;
  }
  return results;
}

function clean(html) {
  return decodeEntities(String(html || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

// Run one search and return normalised results, choosing the backend from config.
// DuckDuckGo's HTML endpoint needs no key and is the default; a SearXNG instance
// or Brave are used when configured, so a team can point at its own search.
export async function runSearch(query, { config = {}, signal, limit = 8 } = {}) {
  const provider = String(config.searchProvider || "duckduckgo").toLowerCase();
  // "none" is a real answer, not a fall-through. A project that has switched searching off must
  // not quietly reach DuckDuckGo instead, which is what happens to any name nobody implemented.
  if (provider === "none") {
    throw new Error('web search is switched off for this project (searchProvider is "none"). Ask the user to choose duckduckgo, brave or searxng if they want it back.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  if (timer.unref) timer.unref();
  const relay = () => controller.abort();
  signal?.addEventListener?.("abort", relay, { once: true });
  const fetchOptions = (headers) => ({ redirect: "follow", signal: controller.signal, headers: { "User-Agent": "Super Nastik CLI", ...headers } });

  try {
    if (provider === "brave") {
      if (!config.searchApiKey) throw new Error("the brave search provider needs a searchApiKey in your config");
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`;
      const response = await fetch(url, fetchOptions({ Accept: "application/json", "X-Subscription-Token": config.searchApiKey }));
      if (!response.ok) throw new Error(`Brave returned ${response.status}`);
      const body = await response.json();
      const items = body?.web?.results || [];
      return { source: "Brave", results: items.slice(0, limit).map((item) => ({ title: item.title, url: item.url, snippet: clean(item.description || "") })) };
    }
    if (provider === "searxng" || config.searchUrl) {
      const base = config.searchUrl || "https://searx.be/search";
      const url = `${base}${base.includes("?") ? "&" : "?"}q=${encodeURIComponent(query)}&format=json`;
      const response = await fetch(url, fetchOptions({ Accept: "application/json" }));
      if (!response.ok) throw new Error(`the search endpoint returned ${response.status}`);
      const body = await response.json();
      const items = body?.results || [];
      return { source: "SearXNG", results: items.slice(0, limit).map((item) => ({ title: item.title, url: item.url, snippet: clean(item.content || "") })) };
    }
    // Default: DuckDuckGo's HTML results page, scraped.
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const response = await fetch(url, fetchOptions({ Accept: "text/html" }));
    if (!response.ok) throw new Error(`DuckDuckGo returned ${response.status}`);
    const html = await response.text();
    return { source: "DuckDuckGo", results: parseDuckDuckGo(html).slice(0, limit) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", relay);
  }
}

export const webSearch = {
  name: "web_search",
  title: "Search",
  group: "web",
  risk: "exec",
  description: "Search the web and return the top results as title, URL and snippet. Use it to find current information, documentation or the right page to fetch with fetch_url. It leaves the machine, so the query is shown to the user for approval. No results are guaranteed; read the snippets and fetch a page for detail.",
  parameters: {
    type: "object",
    required: ["query"],
    properties: {
      query: { type: "string", description: "What to search for, as you would type into a search box" },
      limit: { type: "integer", description: "How many results to return (default 8, maximum 20)" },
    },
  },
  summarize: (args) => String(args?.query ?? ""),
  async preview(args) {
    return `search: ${String(args?.query ?? "").trim()}`;
  },
  async run(args, ctx) {
    if (typeof fetch !== "function") return fail("This Node.js build has no global fetch, so web_search cannot work. Ask the user to run Node.js 18.17 or newer.");
    const query = String(args?.query ?? "").trim();
    if (!query) return fail("query is required.");
    const limit = Math.max(1, Math.min(Number(args?.limit) || 8, 20));

    const decision = await ctx.approve({
      kind: "exec",
      key: "web_search",
      readOnly: false,
      title: `Search the web for "${query.length > 48 ? `${query.slice(0, 47)}…` : query}"`,
      detail: await this.preview(args, ctx),
    });
    if (decision === "deny") {
      const message = "The user denied this search. Do not retry it; work from what you already know, or ask them.";
      return { ok: false, summary: "denied", output: message, error: message };
    }

    let found;
    try {
      found = await runSearch(query, { config: ctx.config || {}, signal: ctx.signal, limit });
    } catch (error) {
      const reason = error.name === "AbortError" ? "the search timed out or was cancelled" : error.message;
      return fail(`Could not search: ${reason}`);
    }

    if (!found.results.length) {
      return { ok: true, summary: "no results", output: `No results for "${query}" via ${found.source}.`, data: { count: 0 } };
    }
    const body = found.results
      .map((item, index) => `${index + 1}. ${item.title}\n   ${item.url}${item.snippet ? `\n   ${item.snippet}` : ""}`)
      .join("\n\n");
    return {
      ok: true,
      summary: `${found.results.length} results (${found.source})`,
      output: `Top ${found.results.length} results for "${query}" via ${found.source}:\n\n${body}`,
      data: { count: found.results.length, source: found.source },
    };
  },
};

export const webTools = [fetchUrl, webSearch];
export default webTools;

