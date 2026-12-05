// Research, held to the four promises its header makes.
//
// The module fetches pages and asks a model to read them, so the interesting failures are not
// parsing failures — they are the ways a research tool can end up sounding certain about something
// nobody checked. Every case here is one of those ways:
//
//   a source number that means a different page than the one it points at;
//   a claim printed as a fact when the quote behind it was not in the page;
//   three pages on one domain counted as three independent voices;
//   a page that failed to load turning up as a citation anyway;
//   an answer citing a number that has no checked claim behind it;
//   a question the run never answered, quietly filled in from memory.
//
// No network and no provider: `search`, `page` and `ask` are plain functions, which is the whole
// contract runResearch has with the outside world.
import {
  runResearch, renderResearch, markdownResearch,
  Dossier, normaliseUrl, hostOf, unreadable, quoteFound, corroborate, checkCitations,
  planQueries, subQuestions, keywords, rankCandidates, readClaims, writeAnswer, openQuestions,
  LIMITS, DEEP_LIMITS, ROUNDS, DEEP_ROUNDS,
} from "../../src/research.js";
import { getTool } from "../../src/tools/index.js";
import { parseResearchFlags } from "../../src/repl.js";

// A search that always returns the same four results, so a test can watch what the loop does with
// them rather than what an engine does.
const fakeSearch = (results) => async (query, { limit = 8 } = {}) => ({
  source: "Fake",
  results: results.slice(0, limit),
});

// A page store: a null body is a page that failed, which is a different thing from an empty one.
const fakePage = (pages) => async (url) => {
  const text = pages[url];
  if (text == null) return { ok: false, status: 404, title: "", text: "", error: "the page returned 404" };
  return { ok: true, status: 200, title: `title of ${hostOf(url)}`, text, error: "" };
};

// A model that reports the claims it is told to, and writes whatever answer it is told to.
const fakeAsk = ({ claims = [], answer = "", relevant = true, note = "" } = {}) => async ({ system }) => {
  if (system.startsWith("You are reading ONE")) return JSON.stringify({ relevant, claims, note });
  return answer;
};

export default function register(test, { assert }) {
  test("a url is one source however many ways it is spelled", () => {
    const dossier = new Dossier();
    const first = dossier.add({ title: "Guide", url: "https://Docs.Example.com/guide/?utm_source=x#top" }, { query: "a", rank: 1 });
    const again = dossier.add({ title: "Guide", url: "https://docs.example.com/guide" }, { query: "b", rank: 4 });
    assert.equal(dossier.sources.length, 1, "the same page found twice is one source");
    assert.equal(again.n, first.n, "and keeps the number it was given first");
    assert.equal(again.hits, 2, "but is recorded as having been found twice");
    assert.equal(again.rank, 1, "and keeps its best rank");
    assert.deepEqual(again.queries, ["a", "b"], "with every query that found it");
    assert.equal(normaliseUrl("https://Docs.Example.com/guide/?utm_source=x&a=1#top"), "https://docs.example.com/guide?a=1");
    assert.equal(normaliseUrl("mailto:someone@example.com"), "", "only http and https can be read");
  });

  test("source numbers are handed out here, in the order pages were found", () => {
    const dossier = new Dossier();
    for (const url of ["https://a.org/1", "https://b.org/2", "https://c.org/3"]) dossier.add({ url, title: url });
    assert.deepEqual(dossier.sources.map((source) => source.n), [1, 2, 3]);
    assert.equal(dossier.get(2).host, "b.org");
    assert.equal(dossier.get(4), null, "a number nobody assigned points at nothing");
    assert.equal(dossier.get(0), null);
  });

  test("a page that failed to load can never be cited", () => {
    const dossier = new Dossier();
    const source = dossier.add({ url: "https://gone.example.org/x", title: "Gone" });
    dossier.kill(source, "the page returned 404");
    assert.equal(dossier.citable(source.n), false);
    assert.equal(dossier.live().length, 0);
    assert.deepEqual(dossier.dead().map((one) => one.reason), ["the page returned 404"]);
  });

  test("being citable means the page was actually read", () => {
    const dossier = new Dossier();
    const source = dossier.add({ url: "https://a.org/1", title: "A" });
    assert.equal(dossier.citable(source.n), false, "found is not read");
    dossier.read(source, { chars: 100 });
    assert.equal(dossier.citable(source.n), true);
    // Being read is necessary but not sufficient: the stronger promise — that a number in the
    // answer has a surviving claim under it — is checked further down, in writeAnswer.
  });

  test("what cannot be read is refused before it is fetched", () => {
    assert.match(unreadable("https://example.com/spec.pdf"), /pdf/);
    assert.match(unreadable("https://youtube.com/watch?v=1"), /video/i);
    assert.match(unreadable("https://duckduckgo.com/?q=x"), /search page/i);
    assert.equal(unreadable("https://docs.example.com/guide"), "");
  });

  test("a quote is only found when it is actually in the page", () => {
    const page = "The Widget API supports batching of up to 500 records per call.";
    assert.equal(quoteFound(page, "batching of up to 500 records"), "exact");
    assert.equal(quoteFound(page, "batching  of up to 500 records"), "exact", "whitespace is not a difference");
    assert.equal(quoteFound("hello, world - ok", "hello world ok"), "loose", "punctuation is a weaker match, not a pass");
    assert.equal(quoteFound(page, "batching of up to 5000 records"), "", "a number that was changed is not a quote");
    assert.equal(quoteFound(page, ""), "");
  });

  test("a claim whose quote is not in the page is dropped, with the page named", async () => {
    const source = { n: 1, url: "https://a.org/1", host: "a.org", title: "A" };
    const out = await readClaims({
      question: "What is the batch limit?",
      source,
      text: "Batches may hold up to 500 records per call.",
      ask: fakeAsk({ claims: [
        { claim: "Batches hold up to 500 records.", quote: "up to 500 records per call" },
        { claim: "The API is free of charge.", quote: "the API is free of charge for everyone" },
      ] }),
    });
    assert.equal(out.claims.length, 1, "only the supported claim survives");
    assert.equal(out.claims[0].support, "exact");
    assert.equal(out.dropped.length, 1);
    assert.equal(out.dropped[0].host, "a.org", "a dropped claim is reported against the page that made it");
    assert.match(out.dropped[0].why, /not in the page/);
  });

  test("a claim with no quote at all is dropped rather than trusted", async () => {
    const out = await readClaims({
      question: "What is the limit?",
      source: { n: 1, url: "https://a.org/1", host: "a.org", title: "A" },
      text: "Batches may hold up to 500 records per call.",
      ask: fakeAsk({ claims: [{ claim: "The limit is 500.", quote: "" }, { claim: "The limit is 500 records.", quote: "500 records" }] }),
    });
    assert.equal(out.claims.length, 1);
    assert.equal(out.dropped.length, 1);
  });

  test("corroboration counts sites, not pages", () => {
    const claim = (n, host) => ({ n, host, claim: "The Widget API batches up to 500 records per call.", quote: "up to 500 records", support: "exact" });
    const oneVoice = corroborate([claim(1, "docs.example.com"), claim(2, "docs.example.com"), claim(3, "docs.example.com")]);
    assert.equal(oneVoice.length, 1);
    assert.equal(oneVoice[0].voices, 1, "three pages on one domain are one voice");
    assert.deepEqual(oneVoice[0].sources, [1, 2, 3], "while still crediting every page it was found on");

    const twoVoices = corroborate([claim(1, "docs.example.com"), claim(2, "blog.other.org")]);
    assert.equal(twoVoices[0].voices, 2);
  });

  test("claims about different things are not merged into one group", () => {
    const groups = corroborate([
      { n: 1, host: "a.org", claim: "The Widget API batches up to 500 records per call.", quote: "q1", support: "exact" },
      { n: 2, host: "b.org", claim: "The Widget API was first released in March 2026.", quote: "q2", support: "exact" },
    ]);
    assert.equal(groups.length, 2);
  });

  test("a citation the model invented is cut out and reported, never renumbered", () => {
    const checked = checkCitations("Batches hold 500 records [1]. It is endorsed by NASA [9]. It is fast [2, 9].", [1, 2]);
    assert.deepEqual(checked.cited, [1, 2]);
    assert.deepEqual(checked.invalid, [9]);
    assert.ok(!checked.text.includes("[9]"), "the marker goes");
    assert.match(checked.text, /NASA\./, "the sentence stays, so a reader can see what was unsupported");
    assert.match(checked.text, /\[2\]/, "a valid number beside an invalid one survives");
  });

  test("a sentence with no citation at all is counted", () => {
    const checked = checkCitations("Batches hold 500 records [1]. Everyone knows this.", [1]);
    assert.equal(checked.uncited, 1);
    assert.equal(checked.sentences, 2);
  });

  test("the answer may only cite a page that produced a surviving claim", async () => {
    const dossier = new Dossier();
    const first = dossier.add({ url: "https://a.org/1", title: "A" });
    const second = dossier.add({ url: "https://b.org/2", title: "B" });
    dossier.read(first, { chars: 10 });
    dossier.read(second, { chars: 10 });
    // Only [1] has evidence: [2] was read, but nothing it said survived its quote check.
    const groups = corroborate([{ n: 1, host: "a.org", claim: "The limit is 500 records per call.", quote: "500 records", support: "exact" }]);
    const answer = await writeAnswer({
      question: "What is the limit?",
      groups,
      dossier,
      ask: async () => "The limit is 500 records [1], and it is also documented as 400 [2].",
    });
    assert.deepEqual(answer.invalid, [2], "the number with no checked claim behind it is stripped");
    assert.deepEqual(answer.cited, [1]);
    assert.ok(!answer.text.includes("[2]"));
  });

  test("with nothing read, the answer is empty rather than remembered", async () => {
    const dossier = new Dossier();
    const answer = await writeAnswer({ question: "What is the limit?", groups: [], dossier, ask: async () => "The limit is 500." });
    assert.equal(answer.written, "none");
    assert.equal(answer.text, "");
  });

  test("an answer that cites nothing checked falls back to the claims themselves", async () => {
    const dossier = new Dossier();
    const source = dossier.add({ url: "https://a.org/1", title: "A" });
    dossier.read(source, { chars: 10 });
    const groups = corroborate([{ n: 1, host: "a.org", claim: "The limit is 500 records per call.", quote: "500 records", support: "exact" }]);
    const answer = await writeAnswer({ question: "What is the limit?", groups, dossier, ask: async () => "Everything is fine and nothing needs a source." });
    assert.equal(answer.written, "claims", "prose with no citations in it is not an answer this can print");
    assert.match(answer.text, /\[1\]/);
    assert.match(answer.error, /cited nothing that was read|no checked claim/);
  });

  test("a model that throws does not lose the claims that were checked", async () => {
    const dossier = new Dossier();
    const source = dossier.add({ url: "https://a.org/1", title: "A" });
    dossier.read(source, { chars: 10 });
    const groups = corroborate([{ n: 1, host: "a.org", claim: "The limit is 500 records per call.", quote: "500 records", support: "exact" }]);
    const answer = await writeAnswer({
      question: "What is the limit?",
      groups,
      dossier,
      ask: async () => { throw new Error("the provider hung up"); },
    });
    assert.equal(answer.written, "claims");
    assert.match(answer.error, /hung up/);
    assert.match(answer.text, /500 records/);
  });

  test("a question the run did not answer is reported as open", () => {
    const parts = subQuestions("What is the batch limit and when was it released?");
    assert.equal(parts.length, 2);
    const open = openQuestions(parts, [{ claim: "The batch limit is 500 records per call.", n: 1, host: "a.org" }]);
    assert.equal(open.length, 1);
    assert.match(open[0], /released/);
  });

  test("planning asks the question as asked, and adds the year only when freshness matters", () => {
    const fresh = planQueries("What is the latest version of Node?", { year: 2026 });
    assert.equal(fresh[0], "What is the latest version of Node", "the question as typed comes first");
    assert.ok(fresh.some((query) => query.includes("2026")), "a question about what is current gets the year");
    const timeless = planQueries("How does a hash table work?", { year: 2026 });
    assert.ok(!timeless.some((query) => query.includes("2026")), "a timeless question does not");
    assert.ok(planQueries("x?", { limit: 3 }).length <= 3);
    assert.deepEqual(keywords("What is the LATEST version of Node.js?"), ["latest", "version", "node.js"]);
  });

  test("fetching is spread across sites rather than spent on one", () => {
    const dossier = new Dossier();
    for (const url of ["https://a.org/1", "https://a.org/2", "https://a.org/3", "https://b.org/1", "https://c.org/1"]) {
      dossier.add({ url, title: url });
    }
    const picked = rankCandidates(dossier, { perHost: 2, limit: 4 });
    assert.equal(picked.length, 4);
    assert.equal(picked.filter((source) => source.host === "a.org").length, 2, "no more than the per-host cap from one site");
  });

  test("a whole run reports what it read, what it dropped and what it never got", async () => {
    const pages = {
      "https://docs.example.com/guide": "The Widget API supports batching of up to 500 records per call.",
      "https://blog.other.org/widgets": "In production we rely on batching of up to 500 records per call.",
    };
    const report = await runResearch({
      question: "What is the Widget API batch limit?",
      model: "test",
      rounds: 1,
      search: fakeSearch([
        { title: "Guide", url: "https://docs.example.com/guide?utm_source=x", snippet: "" },
        { title: "Blog", url: "https://blog.other.org/widgets", snippet: "" },
        { title: "Gone", url: "https://dead.example.org/x", snippet: "" },
        { title: "Spec", url: "https://docs.example.com/spec.pdf", snippet: "" },
      ]),
      page: fakePage(pages),
      ask: fakeAsk({
        claims: [
          { claim: "The Widget API batches up to 500 records per call.", quote: "batching of up to 500 records per call" },
          { claim: "The Widget API costs nothing.", quote: "the Widget API is free of charge" },
        ],
        answer: "The Widget API batches up to 500 records per call [1, 2]. NASA uses it [9].",
      }),
    });

    assert.equal(report.counts.read, 2, "two pages were readable");
    assert.equal(report.counts.dead, 2, "the 404 and the pdf are dead, not sources");
    assert.equal(report.counts.claims, 2, "one checked claim from each readable page");
    assert.equal(report.counts.dropped, 2, "and one unsupported claim from each, dropped");
    assert.equal(report.counts.groups, 1);
    assert.equal(report.counts.corroborated, 1, "two sites said the same thing");
    assert.deepEqual(report.answer.invalid, [9], "the invented source number was removed and reported");
    assert.equal(report.answer.written, "model");
    assert.ok(report.dead.every((one) => one.reason), "every dead page says why");
    assert.ok(report.sources.every((source) => source.n >= 1 && source.n <= report.sources.length));
    assert.match(report.headline, /2 pages read across 2 sites/);
  });

  test("a run where nothing could be read says so instead of answering", async () => {
    const report = await runResearch({
      question: "What is the Widget API batch limit?",
      rounds: 1,
      search: fakeSearch([{ title: "Gone", url: "https://dead.example.org/x", snippet: "" }]),
      page: fakePage({}),
      ask: fakeAsk({ answer: "The limit is 500 records." }),
    });
    assert.equal(report.counts.read, 0);
    assert.equal(report.answer.text, "", "no page, no answer");
    assert.match(report.headline, /nothing was read/);
    assert.equal(report.open.length, 1, "the question is still open, and is printed as such");
  });

  test("a run with no model reports honestly rather than inventing an answer", async () => {
    const report = await runResearch({
      question: "What is the Widget API batch limit?",
      rounds: 1,
      search: fakeSearch([{ title: "Guide", url: "https://docs.example.com/guide", snippet: "" }]),
      page: fakePage({ "https://docs.example.com/guide": "Batches hold up to 500 records." }),
      ask: null,
    });
    assert.equal(report.counts.read, 1, "the page was still fetched");
    assert.equal(report.counts.claims, 0, "but nobody read it, so nothing is claimed");
    assert.equal(report.answer.written, "none");
    assert.ok(report.errors.length > 0, "and the run says what was missing");
  });

  test("a search that throws is recorded, not swallowed", async () => {
    const report = await runResearch({
      question: "What is the Widget API batch limit?",
      rounds: 1,
      search: async () => { throw new Error("the engine returned 429"); },
      page: fakePage({}),
      ask: fakeAsk({}),
    });
    assert.ok(report.errors.some((message) => message.includes("429")));
    assert.equal(report.counts.found, 0);
  });

  test("a second round searches what the first one left open, and never repeats a query", async () => {
    const seen = [];
    const report = await runResearch({
      question: "What is the batch limit and when was it released?",
      rounds: 2,
      limits: { fetch: 4, queries: 3 },
      search: async (query) => {
        seen.push(query);
        return { source: "Fake", results: [{ title: "Guide", url: `https://a${seen.length}.org/p`, snippet: "" }] };
      },
      page: fakePage({
        "https://a1.org/p": "Batches hold up to 500 records per call.",
        "https://a2.org/p": "Batches hold up to 500 records per call.",
        "https://a3.org/p": "Batches hold up to 500 records per call.",
        "https://a4.org/p": "Batches hold up to 500 records per call.",
        "https://a5.org/p": "Batches hold up to 500 records per call.",
        "https://a6.org/p": "Batches hold up to 500 records per call.",
      }),
      ask: fakeAsk({
        claims: [{ claim: "Batches hold up to 500 records per call.", quote: "up to 500 records per call" }],
        answer: "Batches hold up to 500 records per call [1].",
      }),
    });
    assert.equal(new Set(seen.map((query) => query.toLowerCase())).size, seen.length, "no query is made twice in one run");
    assert.ok(report.rounds >= 1);
    assert.ok(seen.some((query) => /released/i.test(query)), "the second round goes after the part still open");
  });

  test("the page budget is a limit on fetches, not a suggestion", async () => {
    const urls = Array.from({ length: 12 }, (_, i) => ({ title: `P${i}`, url: `https://h${i}.org/p`, snippet: "" }));
    const pages = Object.fromEntries(urls.map((one) => [one.url, "Batches hold up to 500 records per call."]));
    let fetched = 0;
    const report = await runResearch({
      question: "What is the batch limit?",
      rounds: 2,
      limits: { fetch: 3, resultsPerQuery: 12 },
      search: fakeSearch(urls),
      page: async (url) => { fetched += 1; return fakePage(pages)(url); },
      ask: fakeAsk({ claims: [{ claim: "Batches hold up to 500 records per call.", quote: "up to 500 records per call" }], answer: "Yes [1]." }),
    });
    assert.ok(fetched <= 3, `the budget was 3 pages, ${fetched} were fetched`);
    assert.equal(report.counts.read, fetched);
  });

  test("deep is a bigger run than standard, and both are settled here rather than by a caller", () => {
    assert.ok(DEEP_ROUNDS > ROUNDS);
    for (const key of ["queries", "resultsPerQuery", "perHost", "fetch", "charsPerPage", "claimsPerPage"]) {
      assert.ok(DEEP_LIMITS[key] >= LIMITS[key], `deep should not be smaller in ${key}`);
    }
    assert.ok(DEEP_LIMITS.fetch > LIMITS.fetch);
  });

  test("the report renders without a model, a source or an answer", async () => {
    const report = await runResearch({
      question: "What is the batch limit?",
      rounds: 1,
      search: fakeSearch([]),
      page: fakePage({}),
      ask: fakeAsk({}),
    });
    const lines = renderResearch(report, { limit: 80 });
    assert.ok(lines.length > 2, "an empty run still prints something a reader can act on");
    assert.ok(lines.some((line) => /open/i.test(line)));
    const markdown = markdownResearch(report);
    assert.match(markdown, /^# Research: What is the batch limit\?/);
  });

  test("the markdown report carries every quote, so a reader can check the run", async () => {
    const report = await runResearch({
      question: "What is the batch limit?",
      rounds: 1,
      search: fakeSearch([{ title: "Guide", url: "https://docs.example.com/guide", snippet: "" }]),
      page: fakePage({ "https://docs.example.com/guide": "Batches hold up to 500 records per call." }),
      ask: fakeAsk({
        claims: [
          { claim: "Batches hold up to 500 records per call.", quote: "up to 500 records per call" },
          { claim: "It is free.", quote: "no charge at all" },
        ],
        answer: "Batches hold up to 500 records per call [1].",
      }),
    });
    const markdown = markdownResearch(report);
    assert.match(markdown, /## Sources/);
    assert.match(markdown, /\[1\]/);
    assert.match(markdown, /up to 500 records per call/, "the quote behind the claim is in the report");
    assert.match(markdown, /## Dropped as unsupported/);
    assert.match(markdown, /It is free\./, "and so is the claim that failed, named as unsupported");
  });

  // ---- the two front ends ----------------------------------------------------------------------
  //
  // The command and the tool are the only two ways in, and each of them can lie in a way the module
  // cannot: the command by mis-reading its flags, the tool by describing a run other than the one it
  // is about to make. Both are checked here without a network and without a model.

  test("/research reads its flags, and refuses the ones that would run away", () => {
    const plain = parseResearchFlags("what changed in Node 24?");
    assert.equal(plain.question, "what changed in Node 24?");
    assert.equal(plain.deep, false);
    assert.equal(plain.rounds, 0);
    assert.equal(plain.pages, 0);
    assert.equal(plain.save, "");
    assert.ok(!plain.error);

    const full = parseResearchFlags("--deep --rounds 3 --pages=12 --save notes/out.md how fast is it?");
    assert.equal(full.deep, true);
    assert.equal(full.rounds, 3);
    assert.equal(full.pages, 12);
    assert.equal(full.save, "notes/out.md");
    assert.equal(full.question, "how fast is it?", "the flags come out and the question is left whole");

    assert.equal(parseResearchFlags("-d -r 4 -p 8 why?").deep, true, "the short flags mean the same thing");
    assert.equal(parseResearchFlags("--save x").save, "x");
    assert.equal(parseResearchFlags("--save y?").question, "", "a flag that ate the question is caught as no question");
    assert.match(parseResearchFlags("--deep").error, /Ask a question/);
    assert.match(parseResearchFlags("--pages 99 what?").error, /Thirty pages/);
    assert.match(parseResearchFlags("--rounds 20 what?").error, /Eight rounds/);
    assert.match(parseResearchFlags("--rounds x what?").error, /needs a number/);
    assert.match(parseResearchFlags("--depth 3 what?").error, /do not know the flag/);
  });

  test("a question is not mistaken for a flag because it contains a dash", () => {
    const flags = parseResearchFlags("is node-fetch still maintained?");
    assert.equal(flags.question, "is node-fetch still maintained?");
    assert.ok(!flags.error);
  });

  test("deep_research describes the run it is about to make, settings and all", async () => {
    const tool = getTool("deep_research");
    assert.equal(tool.group, "web", "it searches the web, so it is offered with the web tools");
    assert.equal(tool.risk, "exec", "it leaves the machine, so it is approved as a run");

    // Nothing in the call, everything in the project's settings: the preview must describe what the
    // settings will actually do, or the approval prompt is describing a different run.
    const settled = tool.settle({ question: "what?" }, { config: { researchDepth: "deep", researchPages: 9, searchProvider: "brave" } });
    assert.equal(settled.deep, true);
    assert.equal(settled.pages, 9);
    assert.equal(settled.provider, "brave");

    const preview = await tool.preview(
      { question: "what changed in Node 24?" },
      { config: { researchDepth: "deep", researchPages: 9, searchProvider: "brave" } },
    );
    assert.match(preview, /what changed in Node 24\?/);
    assert.match(preview, /brave/i, "the engine that will be queried is named");
    assert.match(preview, /9 pages/, "and the page budget the settings chose, not the built-in one");
    assert.match(preview, /Unsupported claims are reported/);

    // An explicit argument beats the setting, and the page budget has a ceiling.
    assert.equal(tool.settle({ question: "q", deep: false }, { config: { researchDepth: "deep" } }).deep, false);
    assert.equal(tool.settle({ question: "q", pages: 500 }, {}).pages, 30);
  });

  test("deep_research refuses, with a reason, rather than running blind", async () => {
    const tool = getTool("deep_research");
    const approve = async () => "allow";

    const noQuestion = await tool.run({}, { approve, consult: async () => "", config: {} });
    assert.equal(noQuestion.ok, false);
    assert.match(noQuestion.error, /question is required/);

    // No model means nobody to read the pages, so the run would spend the user's bandwidth to
    // produce an empty report.
    const noModel = await tool.run({ question: "what?" }, { approve, config: {} });
    assert.equal(noModel.ok, false);
    assert.match(noModel.error, /needs a model/);
    assert.match(noModel.error, /web_search and fetch_url/, "and it says what to use instead");

    const searchOff = await tool.run({ question: "what?" }, { approve, consult: async () => "", config: { searchProvider: "none" } });
    assert.equal(searchOff.ok, false);
    assert.match(searchOff.error, /switched off/);

    const denied = await tool.run({ question: "what?" }, { approve: async () => "deny", consult: async () => "", config: {} });
    assert.equal(denied.ok, false);
    assert.equal(denied.summary, "denied");
    assert.match(denied.output, /Do not start it again/, "a denial tells the model not to try again");
  });
}
