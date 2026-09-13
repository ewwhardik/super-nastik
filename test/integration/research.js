// Research, end to end: the real command, the real agent, a scripted model on a socket, and
// injected search and fetch so the run reads pages that exist only in this file.
//
// The unit suite proves the checks. This proves the wiring around them, which is where a feature
// like this actually breaks: the model pass has to go through the session so its tokens are
// counted, the report has to reach the terminal, `--save` has to land inside the attached folder,
// and a project that has switched searching off has to be refused before anything leaves.
import fs from "node:fs/promises";
import path from "node:path";
import { runResearchCommand, parseResearchFlags } from "../../src/repl.js";
import { setSink } from "../../src/ui.js";
import { stripAnsi } from "../../src/theme.js";

const PAGES = {
  "https://docs.example.com/guide": "The Widget API supports batching of up to 500 records per call.",
  "https://blog.other.org/widgets": "In production we rely on batching of up to 500 records per call.",
};

// Four results, and the two that cannot become sources are there on purpose: a pdf, which is
// refused before the network is touched, and a page that answers 404, which is refused after. Both
// have to survive into the report with their reason, because a page quietly dropped is a page a
// reader cannot know was ever considered.
const search = async () => ({
  source: "Fake",
  results: [
    { title: "The Widget guide", url: "https://docs.example.com/guide?utm_source=readme", snippet: "" },
    { title: "Widgets in production", url: "https://blog.other.org/widgets", snippet: "" },
    { title: "The spec", url: "https://docs.example.com/spec.pdf", snippet: "" },
    { title: "An older post", url: "https://news.elsewhere.net/gone", snippet: "" },
  ],
});

const page = async (url) => {
  const text = PAGES[url];
  if (text == null) return { ok: false, status: 404, title: "", text: "", error: "the page returned 404" };
  return { ok: true, status: 200, title: `Notes from ${new URL(url).host}`, text, error: "" };
};

// What the scripted model says, in the order the run asks: one JSON reply per page read, then the
// prose. The second claim in each reply is unsupported on purpose, and [9] is a page that does not
// exist, so this one script exercises both of the checks that can change what a reader is told.
const CLAIMS = JSON.stringify({
  relevant: true,
  claims: [
    { claim: "The Widget API batches up to 500 records per call.", quote: "batching of up to 500 records per call" },
    { claim: "The Widget API is free of charge.", quote: "the Widget API is free of charge" },
  ],
  note: "",
});
const PROSE = "The Widget API batches up to 500 records per call [1, 2]. NASA runs on it [9].";

// The report is drawn with the real renderer, so it is captured rather than printed: an
// integration run should read as a list of results, not as a research report.
async function capture(fn) {
  const lines = [];
  setSink((text) => { lines.push(stripAnsi(String(text))); });
  try { return { value: await fn(), text: lines.join("\n") }; }
  finally { setSink(null); }
}

export default function register(integration, { assert, mockProvider, scratch, makeAgent }) {
  integration("/research reads pages through the session, and every claim carries its quote", async () => {
    const mock = await mockProvider([{ content: CLAIMS }, { content: CLAIMS }, { content: PROSE }]);
    const dir = await scratch();
    try {
      const { agent, workspace, config } = await makeAgent(dir, mock);
      const before = agent.usage.promptTokens + agent.usage.completionTokens;
      const { value: report, text } = await capture(() => runResearchCommand(
        parseResearchFlags("--rounds 1 --pages 3 --save notes/widgets.md what is the Widget API batch limit?"),
        { workspace, config, agent, search, page },
      ));

      assert.equal(report.counts.read, 2, "two pages were readable");
      assert.equal(report.counts.dead, 2, "the pdf and the 404 are reported with a reason, not dropped");
      assert.equal(report.counts.claims, 2, "one checked claim from each page");
      assert.equal(report.counts.dropped, 2, "and one unsupported claim from each, dropped");
      assert.equal(report.counts.corroborated, 1, "two different sites said the same thing");
      assert.deepEqual(report.answer.invalid, [9], "the source number the model invented was removed");
      assert.equal(report.answer.written, "model");

      // The reading and the writing were both real requests to the scripted model, and both were
      // billed to this session: a pass that spends tokens without telling /cost makes the meter lie.
      assert.equal(mock.seen.length, 3, "two pages read one at a time, then one synthesis");
      assert.ok(agent.usage.promptTokens + agent.usage.completionTokens > before, "the tokens landed on the session");
      assert.equal(agent.messages.length, 0, "and none of it became a turn in the conversation");

      // Each page was read on its own, with its own number in front of the model.
      const reads = mock.seen.filter((body) => JSON.stringify(body).includes("page text begins"));
      assert.equal(reads.length, 2);
      for (const body of reads) {
        const sent = JSON.stringify(body);
        const pagesInside = Object.keys(PAGES).filter((url) => sent.includes(url.replace(/^https:\/\//, "")));
        assert.equal(pagesInside.length, 1, "one page per request, or a claim could carry another page's number");
      }

      assert.match(text, /500 records per call/, "the answer reached the terminal");
      assert.match(text, /Sources/);
      assert.match(text, /Dropped, because the quote was not in the page/);
      assert.match(text, /free of charge/, "including the claim that failed its check");
      assert.match(text, /never cited/, "and the pages that could not be read");

      const saved = await fs.readFile(path.join(dir, "notes", "widgets.md"), "utf8");
      assert.match(saved, /^# Research: what is the Widget API batch limit\?/);
      assert.match(saved, /## Sources/);
      assert.match(saved, /batching of up to 500 records per call/, "the report keeps the quotes");
      assert.match(saved, /## Dropped as unsupported/);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("a run with nothing readable says so rather than answering from memory", async () => {
    const mock = await mockProvider([{ content: "The limit is 500 records per call." }]);
    const dir = await scratch();
    try {
      const { agent, workspace, config } = await makeAgent(dir, mock);
      const { value: report, text } = await capture(() => runResearchCommand(
        parseResearchFlags("--rounds 1 what is the Widget API batch limit?"),
        { workspace, config, agent, search, page: async () => ({ ok: false, status: 500, title: "", text: "", error: "the page returned 500" }) },
      ));
      assert.equal(report.counts.read, 0);
      assert.equal(report.answer.text, "", "no page, no answer");
      assert.match(text, /Nothing was supported well enough/);
      assert.match(text, /Still open/);
      assert.equal(mock.seen.length, 0, "with nothing read there was nothing to ask a model about");
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("searching switched off is refused with something to do about it", async () => {
    const mock = await mockProvider([{ content: "nothing to say" }]);
    const dir = await scratch();
    try {
      const { agent, workspace, config } = await makeAgent(dir, mock);
      const { value, text } = await capture(() => runResearchCommand(
        parseResearchFlags("what is the Widget API batch limit?"),
        { workspace, config: { ...config, searchProvider: "none" }, agent, search, page },
      ));
      assert.equal(value, null, "the run does not start");
      assert.match(text, /switched off/);
      assert.match(text, /searchProvider duckduckgo/, "and the message says how to turn it back on");
      assert.equal(mock.seen.length, 0);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("with no model attached the run refuses instead of fetching pages nobody will read", async () => {
    const mock = await mockProvider([]);
    const dir = await scratch();
    try {
      const { workspace, config } = await makeAgent(dir, mock);
      let fetched = 0;
      const { value, text } = await capture(() => runResearchCommand(
        parseResearchFlags("what is the Widget API batch limit?"),
        { workspace, config, agent: null, search, page: async (url) => { fetched += 1; return page(url); } },
      ));
      assert.equal(value, null);
      assert.equal(fetched, 0, "the user's bandwidth is not spent on pages with no reader");
      assert.match(text, /No model is attached/);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  integration("the project's own settings shape a run nobody gave flags to", async () => {
    const mock = await mockProvider([{ content: CLAIMS }, { content: PROSE }]);
    const dir = await scratch();
    try {
      const { agent, workspace, config } = await makeAgent(dir, mock);
      const { value: report } = await capture(() => runResearchCommand(
        parseResearchFlags("what is the Widget API batch limit?"),
        { workspace, config: { ...config, researchDepth: "deep", researchRounds: 1, researchPages: 1 }, agent, search, page },
      ));
      assert.equal(report.deep, true, "researchDepth deep means deep without --deep");
      assert.equal(report.rounds, 1, "researchRounds settled the passes");
      assert.equal(report.counts.read, 1, "researchPages settled the budget");
      assert.equal(report.limits.fetch, 1);
    } finally {
      await mock.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
}
