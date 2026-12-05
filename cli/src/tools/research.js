// The research tool: search and fetch put in a loop with one rule attached.
//
// Nothing comes back from here as a fact unless a page was fetched and a span of that page can be
// shown for it. That is the whole difference between this and web_search followed by fetch_url,
// which a model can already do for itself: the loop is the same, but the answer is checked on the
// way out, and what failed the check is printed rather than dropped quietly.
//
// It lives in its own file rather than beside web_search because src/research.js reads from
// tools/web.js — htmlToText and runSearch — and a tool that imports the research module from
// inside web.js would close that into a cycle. The group is still "web": a cycle is a loading
// problem, not a reason to invent a group nobody asked for.
import { runResearch, markdownResearch, LIMITS, DEEP_LIMITS, ROUNDS, DEEP_ROUNDS } from "../research.js";

const MAX_PAGES = 30;

function fail(message) {
  return { ok: false, summary: "failed", output: message, error: message };
}

export const deepResearch = {
  name: "deep_research",
  title: "Research",
  group: "web",
  risk: "exec",
  description: "Research a question on the web and return an answer where every claim is tied to a numbered source. It plans several searches, picks pages from different sites, fetches them, and reads them one at a time — each claim must arrive with a quote copied from that page, and the quote is checked against the text that was actually fetched. A claim whose quote is not in the page is reported as unsupported instead of stated, and a page that failed to load can never be cited. Use it when the answer turns on something current, specific, or outside what you know, and when a wrong answer would cost more than a slow one. It leaves the machine, so the run is shown to the user for approval once, as a run.",
  parameters: {
    type: "object",
    required: ["question"],
    properties: {
      question: { type: "string", description: "The question to settle, written as a question" },
      deep: { type: "boolean", description: "More rounds, more searches, more pages: slower, and worth it when one pass would only skim" },
      rounds: { type: "integer", description: "Search-read-check passes (default 2, or 4 when deep). A later round searches whatever the last one left unanswered." },
      pages: { type: "integer", description: `How many pages to fetch in total (default ${LIMITS.fetch}, or ${DEEP_LIMITS.fetch} when deep, maximum ${MAX_PAGES})` },
      save_report: { type: "string", description: "Path for a Markdown report carrying every source, quote and unsupported claim, relative to the attached folder" },
    },
  },
  summarize: (args) => String(args?.question ?? ""),
  // What the run will actually do, which is not only what the model asked for: the project's
  // own settings decide the depth, the rounds and the page budget whenever the call leaves them out.
  settle(args, ctx) {
    const config = ctx?.config || {};
    const deep = args?.deep === undefined ? String(config.researchDepth || "standard") === "deep" : Boolean(args.deep);
    const caps = deep ? DEEP_LIMITS : LIMITS;
    const rounds = Math.max(0, Number(args?.rounds) || Number(config.researchRounds) || 0);
    const asked = Math.max(0, Number(args?.pages) || Number(config.researchPages) || 0);
    return {
      deep,
      caps,
      rounds,
      pages: asked ? Math.max(1, Math.min(asked, MAX_PAGES)) : 0,
      provider: String(config.searchProvider || "duckduckgo"),
    };
  },
  async preview(args, ctx) {
    const question = String(args?.question ?? "").trim();
    const { deep, caps, rounds, pages, provider } = this.settle(args, ctx);
    const budget = pages || caps.fetch;
    const passes = rounds || (deep ? DEEP_ROUNDS : ROUNDS);
    const lines = [
      `Research: ${question}`,
      `${passes} ${passes === 1 ? "round" : "rounds"} of up to ${caps.queries} searches through ${provider}, then up to ${budget} ${budget === 1 ? "page" : "pages"} fetched and read.`,
      `At most ${caps.perHost} pages per site, so two sources agreeing means two sites agreeing.`,
      "Every claim is checked against a quote from its own page. Unsupported claims are reported, not stated.",
    ];
    if (args?.save_report) lines.push(`A full report will be written to ${String(args.save_report).trim()}.`);
    return lines.join("\n");
  },
  async run(args, ctx) {
    if (typeof fetch !== "function") return fail("This Node.js build has no global fetch, so deep_research cannot work. Ask the user to run Node.js 18.17 or newer.");
    const question = String(args?.question ?? "").trim();
    if (!question) return fail("question is required.");
    // Without a model there is nobody to read the pages, every claim would be dropped for want of a
    // reader, and the run would spend the user's bandwidth to produce an empty report. Say so instead.
    if (typeof ctx?.consult !== "function") {
      return fail("deep_research needs a model to read the pages it fetches, and none is available here. Use web_search and fetch_url instead, and read the pages yourself.");
    }
    const settled = this.settle(args, ctx);
    if (settled.provider.toLowerCase() === "none") {
      return fail('Web search is switched off for this project (searchProvider is "none"), so there is no way to find pages to read. Answer from what you know, and say which parts you are unsure of.');
    }

    const decision = await ctx.approve({
      kind: "exec",
      key: "research",
      readOnly: false,
      title: `Research "${question.length > 44 ? `${question.slice(0, 43)}…` : question}" on the web`,
      detail: await this.preview(args, ctx),
    });
    if (decision === "deny") {
      const message = "The user declined this research run. Do not start it again; answer from what you already know and say plainly which parts you are unsure of.";
      return { ok: false, summary: "denied", output: message, error: message };
    }

    let report;
    try {
      report = await runResearch({
        question,
        deep: settled.deep,
        rounds: settled.rounds,
        limits: settled.pages ? { fetch: settled.pages } : null,
        config: ctx.config || {},
        model: String(ctx.config?.model || ""),
        // The research module never sees an agent, only a function that answers one question.
        ask: ({ system, user, signal }) => ctx.consult({ system, user, signal }),
        signal: ctx.signal,
      });
    } catch (error) {
      const reason = error?.name === "AbortError" ? "the run was cancelled" : (error?.message || String(error));
      return fail(`The research run failed: ${reason}`);
    }

    let saved = "";
    if (args?.save_report && ctx.ws) {
      const resolved = ctx.ws.resolve(args.save_report);
      if (resolved.ok) {
        const written = await ctx.ws.writeFile(resolved.abs, markdownResearch(report)).then(() => true).catch(() => false);
        if (written) saved = resolved.rel || resolved.abs;
      }
    }

    const body = markdownResearch(report);
    return {
      ok: report.counts.read > 0,
      summary: report.headline,
      output: saved ? `${body}\n\n[the full report was written to ${saved}]` : body,
      error: report.counts.read ? undefined : "no page could be read, so nothing here is supported",
      data: {
        counts: report.counts,
        sources: report.counts.read,
        claims: report.counts.claims,
        corroborated: report.counts.corroborated,
        open: report.open,
        saved,
      },
    };
  },
};

export const researchTools = [deepResearch];
export default researchTools;
