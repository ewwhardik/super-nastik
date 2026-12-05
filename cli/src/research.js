// Research: the pass where the agent goes and finds out instead of remembering.
//
// A model asked a question it cannot answer will answer anyway, fluently, from whatever was in its
// training data — and the reader has no way to tell that answer from one drawn from a page that
// exists. This file is the machinery for telling them apart, and every rule in it exists to make a
// citation mean something rather than decorate a paragraph.
//
// The shape is: plan queries, search, pick pages worth the tokens, fetch them, and ask the model to
// read one page at a time and say what THAT page claims. Every claim it makes has to come with a
// span of words copied out of the page, and that span is checked against the text that was actually
// fetched. A claim whose quote is not in the page is not printed as a fact; it is listed as
// unsupported, with the claim it wanted to make, so a reader can see what the model tried to say.
//
// Four rules carry the honesty of the whole pass:
//
//   1. Source numbers are assigned here, in order of discovery, and never by the model. A number
//      the model invents is dropped rather than renumbered onto whatever page it happens to hit.
//   2. A page that failed to fetch is never a source. It is listed as dead, with the reason.
//   3. Corroboration is counted by host. Three pages on one domain are one voice, not three.
//   4. What was not answered is printed. A question with no supported claim behind it is reported
//      as open, because the alternative is prose that quietly fills the gap from memory.
import { htmlToText, runSearch } from "./tools/web.js";
import { extractJson } from "./security/review.js";
import { t, glyph } from "./theme.js";

// How many search-read-extract passes a run makes. A second round is where the real value is: the
// first round finds the shape of the answer, and the gaps it leaves are what the second round
// searches for.
export const ROUNDS = 2;
export const DEEP_ROUNDS = 4;

// Ceilings, so a deep run is slow rather than unbounded. Every one of them is reported when it
// bites, because a page that was never read must not read afterwards as a page that said nothing.
export const LIMITS = {
  queries: 4, resultsPerQuery: 8, perHost: 2, fetch: 6,
  charsPerPage: 12_000, claimsPerPage: 6, quoteWords: 6,
};
export const DEEP_LIMITS = {
  queries: 8, resultsPerQuery: 10, perHost: 3, fetch: 16,
  charsPerPage: 20_000, claimsPerPage: 10, quoteWords: 6,
};

// ---- planning, without asking the model ------------------------------------------------------

// Words that carry no search weight. Kept short on purpose: an aggressive stop list turns "how to
// be a good reviewer" into "reviewer" and loses the question.
const STOP = new Set((
  "a about after all also an and any are as at be because been before being between both but by can " +
  "could did do does doing done for from further had has have having how i if in into is it its just " +
  "me more most my no nor not now of off on once only or other our out over own same should so some " +
  "such than that the their them then there these they this those through to too under until up very " +
  "was we were what when where which while who whom why will with would you your"
).split(" "));

// The content words of a question, in the order they were asked, deduplicated. Used for building
// queries and, later, for deciding whether two claims are the same claim.
export function keywords(question, { limit = 12 } = {}) {
  const words = String(question || "").toLowerCase().match(/[a-z0-9][a-z0-9+#.$_-]*/g) || [];
  const out = [];
  for (const word of words) {
    const bare = word.replace(/[.$_-]+$/, "");
    if (!bare || STOP.has(bare)) continue;
    if (bare.length < 3 && !/\d/.test(bare)) continue;
    if (out.includes(bare)) continue;
    out.push(bare);
    if (out.length >= limit) break;
  }
  return out;
}

// A question that asks about the present has to be searched as a question about the present, or the
// top result is a blog post from four years ago that reads as current.
const FRESH = /\b(latest|newest|current|currently|now|today|recent|recently|this year|release[ds]?|version|news|update[ds]?|price|pricing|cost|status|still)\b/i;

// The queries a round will run. The question as asked comes first, because a search engine is
// better at natural language than any reduction of it and this is the query most likely to find the
// page that answers it. Everything after it is a different angle: the gaps a previous round left,
// the same words with a year, the bare terms, and the terms with a word that favours primary
// sources. No model is consulted, so a run starts searching immediately and a run with no model
// configured still gathers pages.
export function planQueries(question, { limit = LIMITS.queries, extra = [], year = new Date().getFullYear() } = {}) {
  const asked = String(question || "").replace(/\s+/g, " ").trim();
  const words = keywords(asked);
  const core = words.slice(0, 6).join(" ");
  const out = [];
  const push = (query) => {
    const clean = String(query || "").replace(/\s+/g, " ").trim();
    if (!clean || out.length >= Math.max(1, limit)) return;
    if (out.some((one) => one.toLowerCase() === clean.toLowerCase())) return;
    out.push(clean);
  };
  push(asked.replace(/\?+\s*$/, ""));
  for (const one of extra) push(one);
  if (FRESH.test(asked) && core) push(`${core} ${year}`);
  push(core);
  if (core) push(`${core} documentation`);
  if (core) push(`${core} explained`);
  return out;
}

// Split a compound question into the things it actually asks. Deterministic and conservative: it
// only splits on a question mark, a semicolon, or an "and" that is followed by another question
// word, so "cats and dogs" stays one question and "what is X and how does Y work" becomes two.
export function subQuestions(question) {
  const asked = String(question || "").replace(/\s+/g, " ").trim();
  if (!asked) return [];
  const parts = asked
    .split(/(?<=\?)\s+|\s*;\s*|\s+and\s+(?=(?:what|when|where|which|who|why|how|is|are|was|were|does|do|did|can|could|should|will)\b)/i)
    .map((part) => part.trim())
    .filter((part) => part.replace(/[^a-z0-9]/gi, "").length > 8);
  return parts.length > 1 ? parts : [asked];
}

// ---- addresses ---------------------------------------------------------------------------------

// Parameters that identify the click rather than the page. Two results carrying different campaign
// tags are one page, and fetching both spends a page of the budget on nothing.
const TRACKING = /^(utm_[a-z_]+|ref|ref_src|referrer|fbclid|gclid|msclkid|mc_cid|mc_eid|igshid|si|spm|source|amp)$/i;

// The host, without the www, lowercased. Corroboration is counted with this, so it decides whether
// two pages are two voices or one.
export function hostOf(url) {
  try { return new URL(String(url)).host.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
}

// One address for one page, so the same page found by three queries is fetched once and cited once.
// Returns "" for anything that is not http or https, which is how a mailto or a javascript: link in
// a results page stops being a candidate.
export function normaliseUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  let parsed;
  try { parsed = new URL(raw); } catch { return ""; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  parsed.hash = "";
  parsed.host = parsed.host.toLowerCase();
  for (const key of [...parsed.searchParams.keys()]) {
    if (TRACKING.test(key)) parsed.searchParams.delete(key);
  }
  let path = parsed.pathname.replace(/\/{2,}/g, "/");
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  parsed.pathname = path;
  return parsed.toString();
}

// ---- the dossier -------------------------------------------------------------------------------

// Every page the run has heard of, in the order it heard of them. The index into this list is the
// citation number, which is why the number is handed out here and never by the model: a number the
// model invents cannot be renumbered onto a real page without silently attributing a claim to
// whatever page happens to sit at that index.
export class Dossier {
  constructor() {
    this.sources = [];
    this.index = new Map();
    this.searches = [];
  }

  // Record a search result. Returns the source, whether it was new or already known. A page found
  // by a second query is the same page with one more hit, not a second source.
  add(result, { query = "", round = 1, rank = 0 } = {}) {
    const url = normaliseUrl(result?.url);
    if (!url) return null;
    const known = this.index.get(url);
    if (known) {
      known.hits += 1;
      if (rank && rank < known.rank) known.rank = rank;
      if (query && !known.queries.includes(query)) known.queries.push(query);
      if (!known.snippet && result?.snippet) known.snippet = String(result.snippet).trim();
      return known;
    }
    const source = {
      n: this.sources.length + 1,
      url,
      host: hostOf(url),
      title: String(result?.title || "").trim() || url,
      snippet: String(result?.snippet || "").trim(),
      queries: query ? [query] : [],
      round,
      rank: rank || 99,
      hits: 1,
      state: "found",
      reason: "",
      chars: 0,
      claims: 0,
    };
    this.sources.push(source);
    this.index.set(url, source);
    return source;
  }

  // A number the model wrote down, turned back into the page it points at — or nothing. Both halves
  // matter: out of range is nothing, and so is a page that never loaded, because a citation to a
  // page nobody read is the exact thing this pass exists to prevent.
  get(n) {
    const wanted = Number(n);
    if (!Number.isInteger(wanted) || wanted < 1 || wanted > this.sources.length) return null;
    return this.sources[wanted - 1];
  }

  citable(n) {
    const source = this.get(n);
    return Boolean(source && source.state === "read");
  }

  waiting() { return this.sources.filter((source) => source.state === "found"); }
  live() { return this.sources.filter((source) => source.state === "read"); }
  dead() { return this.sources.filter((source) => source.state === "dead"); }

  read(source, { chars = 0, title = "" } = {}) {
    if (!source) return null;
    source.state = "read";
    source.chars = Number(chars) || 0;
    if (title && (!source.title || source.title === source.url)) source.title = String(title).trim();
    return source;
  }

  // A page that failed is kept, with the reason, and can never become a citation. Dropping it
  // instead would leave a run that read four pages of six looking like a run that read four.
  kill(source, reason) {
    if (!source) return null;
    source.state = "dead";
    source.reason = String(reason || "could not be read").trim();
    return source;
  }
}

// Addresses that cannot become readable text, and hosts that never carry the answer: a search
// engine's own result page, a login wall, a video. Refusing them up front matters because the fetch
// budget is small, and a slot spent on a page that cannot be read is a slot the answer needed.
const UNREADABLE = /\.(pdf|zip|gz|tar|rar|7z|docx?|pptx?|xlsx?|png|jpe?g|gif|webp|svg|ico|mp[34]|m4a|mov|avi|woff2?|ttf|exe|dmg|iso)$/i;
const NOISE = new Set([
  "duckduckgo.com", "html.duckduckgo.com", "google.com", "bing.com", "search.yahoo.com",
  "webcache.googleusercontent.com", "translate.google.com", "facebook.com", "instagram.com",
  "pinterest.com", "x.com", "twitter.com", "youtube.com", "youtu.be", "tiktok.com",
]);

export function unreadable(url) {
  const address = String(url || "");
  if (!address) return "not a usable address";
  let parsed;
  try { parsed = new URL(address); } catch { return "not a usable address"; }
  if (UNREADABLE.test(parsed.pathname)) return `${parsed.pathname.split(".").pop().toLowerCase()} is not text this can read`;
  if (NOISE.has(hostOf(address))) return "a search page, a login wall or a video, not a source";
  return "";
}

// Which of the pages we have heard of are worth the budget. Found by more than one query first,
// then by how high the search put it, then by the order it was discovered so the same dossier always
// ranks the same way. The per-host cap is the point: six pages from one domain is one source read
// six times, and it would read on the page as six agreeing sources.
export function rankCandidates(dossier, { perHost = LIMITS.perHost, limit = LIMITS.fetch } = {}) {
  const queue = dossier.waiting().slice().sort((a, b) => b.hits - a.hits || a.rank - b.rank || a.n - b.n);
  const perDomain = new Map();
  const picked = [];
  for (const source of queue) {
    if (picked.length >= Math.max(1, limit)) break;
    const seen = perDomain.get(source.host) || 0;
    if (seen >= Math.max(1, perHost)) continue;
    perDomain.set(source.host, seen + 1);
    picked.push(source);
  }
  return picked;
}

// ---- reading one page --------------------------------------------------------------------------

// One page per call, and the page's own number in front of the model, so a claim can only ever be
// attributed to the page it was extracted from. Handing the model six pages at once is how a
// sentence from one page arrives carrying another page's citation.
export const CLAIM_SYSTEM = [
  "You are reading ONE web page and reporting what THAT PAGE says. Nothing else.",
  "",
  "Rules:",
  "1. Every claim must be supported by a quote copied character for character out of the page text you were given. Copy it; do not compose it, do not paraphrase inside it, do not correct its spelling, and do not join two distant sentences into one quote.",
  "2. Quotes are checked against the page. A quote that is not in the page is thrown away and the claim with it, so an invented quote costs you the claim.",
  "3. Report only what this page states. If it does not address the question, answer with relevant false and no claims. That is a useful answer, not a failure.",
  "4. Use nothing you remember from training. If the page contradicts what you believe, report the page and let the reader judge.",
  "5. One sentence per claim, specific enough to stand alone: names, numbers, versions and dates rather than \"it is fast\".",
  "",
  "Reply with JSON and nothing else, in this shape:",
  '{ "relevant": true, "claims": [ { "claim": "one sentence", "quote": "verbatim span copied from the page" } ], "note": "" }',
].join("\n");

export function buildReadQuestion(question, source, text, { charsPerPage = LIMITS.charsPerPage, claimsPerPage = LIMITS.claimsPerPage } = {}) {
  const body = String(text || "");
  const cut = body.length > charsPerPage
    ? `${body.slice(0, charsPerPage)}\n[cut here: the page runs for ${body.length} characters and you were given the first ${charsPerPage}]`
    : body;
  return [
    `Question being researched: ${String(question || "").trim()}`,
    "",
    `This page is source [${source?.n}].`,
    `Title: ${source?.title || "(none)"}`,
    `URL: ${source?.url || ""}`,
    `At most ${claimsPerPage} claims. Two solid claims beat six padded ones.`,
    "",
    "--- page text begins ---",
    cut,
    "--- page text ends ---",
  ].join("\n");
}

// The check that makes a citation mean something. A page fetched from the network is full of curly
// quotes, non-breaking spaces and hyphens that are not hyphens, and a model copying a span out of it
// will normalise some of them without meaning to. So the comparison is made twice: once on text with
// only its whitespace and its typography flattened, which is an exact copy; and once with
// punctuation removed altogether, which is a loose copy and is marked as one. Anything that fails
// both was not in the page.
const flatten = (text) => String(text || "")
  .replace(/[‘’ʼ′`]/g, "'")
  .replace(/[“”″]/g, '"')
  .replace(/[‐-―−]/g, "-")
  .replace(/[   ​]/g, " ")
  .replace(/\s+/g, " ")
  .toLowerCase()
  .trim();

const loosen = (text) => flatten(text).replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

export function quoteFound(text, quote) {
  const wanted = flatten(quote);
  if (!wanted) return "";
  if (flatten(text).includes(wanted)) return "exact";
  const loose = loosen(quote);
  if (loose && loosen(text).includes(loose)) return "loose";
  return "";
}

const words = (text) => String(text || "").trim().split(/\s+/).filter(Boolean);

// Ask the model what one page says, then throw away everything it cannot show you in the page. The
// dropped claims are kept and reported rather than deleted: a reader who can see what the model
// wanted to say and could not support learns something about the answer that silence would hide.
export async function readClaims({ question, source, text, ask, limits = LIMITS, signal = null } = {}) {
  const out = { relevant: true, note: "", claims: [], dropped: [], error: "" };
  if (typeof ask !== "function") { out.error = "no model was available to read the page"; return out; }
  if (!source) { out.error = "no source to attribute a claim to"; return out; }

  let reply = "";
  try {
    reply = await ask({ system: CLAIM_SYSTEM, user: buildReadQuestion(question, source, text, limits), signal });
  } catch (error) {
    out.error = error?.name === "AbortError" ? "cancelled" : (error?.message || String(error));
    return out;
  }

  const parsed = extractJson(reply);
  if (!parsed || typeof parsed !== "object") {
    out.error = "the model did not answer with JSON, so nothing from this page could be used";
    return out;
  }
  out.relevant = parsed.relevant !== false;
  out.note = String(parsed.note || "").trim().slice(0, 300);

  const listed = Array.isArray(parsed.claims) ? parsed.claims : [];
  for (const raw of listed) {
    if (out.claims.length >= Math.max(1, limits.claimsPerPage || LIMITS.claimsPerPage)) break;
    const claim = String(raw?.claim ?? raw?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
    const quote = String(raw?.quote ?? raw?.evidence ?? "").replace(/\s+/g, " ").trim().slice(0, 600);
    if (!claim) continue;
    const already = out.claims.some((one) => loosen(one.claim) === loosen(claim));
    if (already) continue;
    const record = { n: source.n, url: source.url, host: source.host, title: source.title, claim, quote };
    const minimum = Math.max(3, limits.quoteWords || LIMITS.quoteWords);
    if (words(quote).length < minimum && !(quote && flatten(text).includes(flatten(quote)))) {
      out.dropped.push({ ...record, why: quote ? `the quote is ${words(quote).length} words, too short to check` : "no quote was given" });
      continue;
    }
    const support = quoteFound(text, quote);
    if (!support) {
      out.dropped.push({ ...record, why: "that quote is not in the page" });
      continue;
    }
    out.claims.push({ ...record, support });
  }
  return out;
}

// ---- agreement ---------------------------------------------------------------------------------

// Two claims are the same claim when most of their content words are the same. Nothing clever: the
// point is not to cluster perfectly, it is to count voices honestly, and the count is of distinct
// HOSTS rather than of pages. Three pages on one domain are one voice — often literally one article
// syndicated three times — and reporting them as three sources agreeing is the most flattering lie
// this pass could tell.
export function corroborate(claims, { overlap = 0.55 } = {}) {
  const groups = [];
  for (const claim of Array.isArray(claims) ? claims : []) {
    const mine = new Set(keywords(claim.claim, { limit: 40 }));
    let home = null;
    for (const group of groups) {
      let shared = 0;
      for (const word of mine) if (group.words.has(word)) shared += 1;
      const smaller = Math.min(mine.size, group.words.size) || 1;
      if (shared >= 2 && shared / smaller >= overlap) { home = group; break; }
    }
    if (!home) {
      home = { claim: claim.claim, words: mine, members: [], sources: [], hosts: [] };
      groups.push(home);
    }
    home.members.push(claim);
    for (const word of mine) home.words.add(word);
    if (!home.sources.includes(claim.n)) home.sources.push(claim.n);
    if (claim.host && !home.hosts.includes(claim.host)) home.hosts.push(claim.host);
  }
  return groups
    .map((group) => ({
      claim: group.claim,
      sources: group.sources.slice().sort((a, b) => a - b),
      hosts: group.hosts.slice(),
      voices: group.hosts.length,
      members: group.members,
    }))
    .sort((a, b) => b.voices - a.voices || a.sources[0] - b.sources[0]);
}

// ---- the answer --------------------------------------------------------------------------------

// The synthesis pass sees only the claims that survived their quote check, each with the number of
// the page it came from. It never sees the pages again, so it cannot quietly widen a claim, and it is
// told the numbers it may use — because the marker is the whole contract with the reader.
export const SYNTH_SYSTEM = [
  "You are writing the answer to a research question from a list of claims, each already checked against the page it came from.",
  "",
  "Rules:",
  "1. Use only the claims listed. Add nothing from memory. If the claims do not answer part of the question, say plainly that they do not.",
  "2. Every sentence that states a fact ends with the source numbers it came from, written like [3] or [2, 5]. A sentence with no marker reads as something you knew, which is the one thing this answer must not contain.",
  "3. Use only the source numbers you were given. Any other number is stripped out of your sentence and reported, so guessing costs you the citation.",
  "4. Where sources disagree, say so and cite both sides rather than picking the one that reads better.",
  "5. Prose, in short paragraphs. No headings, no bullet lists, no preamble about what you are about to do.",
  "6. Prefer the specific: versions, numbers, dates and names, as the claims give them.",
].join("\n");

export function buildSynthesisQuestion(question, groups, dossier, { open = [], allowed = null } = {}) {
  const lines = [`Question: ${String(question || "").trim()}`, ""];
  const numbers = [];
  // Only pages that produced a claim which survived its quote check. A page that was read but whose
  // every claim was dropped has nothing behind it the answer could be pointing at, so offering its
  // number would be offering a citation with no content under it.
  const may = allowed ? new Set(allowed.map(Number)) : null;
  lines.push("Sources you may cite:");
  for (const source of dossier.live()) {
    if (may && !may.has(source.n)) continue;
    numbers.push(source.n);
    lines.push(`  [${source.n}] ${source.title} — ${source.host}`);
  }
  lines.push("", `Valid source numbers: ${numbers.join(", ") || "(none)"}`, "", "Checked claims:");
  for (const group of groups) {
    const voices = group.voices > 1 ? ` (${group.voices} independent sites)` : "";
    lines.push(`  - ${group.claim} [${group.sources.join(", ")}]${voices}`);
    for (const member of group.members.slice(0, 3)) {
      lines.push(`      quote from [${member.n}]: "${member.quote.slice(0, 220)}"`);
    }
  }
  if (open.length) {
    lines.push("", "Parts of the question no checked claim covers. Say so rather than filling them in:");
    for (const one of open) lines.push(`  - ${one}`);
  }
  return lines.join("\n");
}

// Hold the prose to the numbers it was allowed. Every marker is checked against the pages that were
// actually read: a valid number stays, an invalid one is cut out of the sentence and reported, and a
// sentence left carrying no marker at all is counted so the report can say how much of its own answer
// is unsourced. Renumbering an invalid marker onto a real page would be the worst possible repair —
// it would attribute a sentence to a page chosen by arithmetic.
export function checkCitations(text, allowed = []) {
  const ok = new Set([...allowed].map(Number).filter((n) => Number.isInteger(n)));
  const cited = [];
  const invalid = [];
  const cleaned = String(text || "").replace(/\[\s*(\d+(?:\s*[,;]\s*\d+)*)\s*\]/g, (whole, list) => {
    const numbers = list.split(/[,;]/).map((piece) => Number(piece.trim())).filter((n) => Number.isInteger(n));
    const good = [];
    for (const n of numbers) {
      if (ok.has(n)) { good.push(n); if (!cited.includes(n)) cited.push(n); }
      else if (!invalid.includes(n)) invalid.push(n);
    }
    return good.length ? `[${good.join(", ")}]` : "";
  });
  const tidy = cleaned
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Sentences with words in them but no marker. Counted, not removed: the model is sometimes right
  // to write a joining sentence, and the honest thing is to say how many there were.
  const sentences = tidy.split(/(?<=[.!?])\s+/).filter((one) => /[a-z]{3}/i.test(one));
  const uncited = sentences.filter((one) => !/\[\d/.test(one)).length;
  return { text: tidy, cited: cited.sort((a, b) => a - b), invalid: invalid.sort((a, b) => a - b), uncited, sentences: sentences.length };
}

// Write the answer, or fall back to the claims themselves. The fallback is not a failure mode to be
// hidden: a list of checked claims, each carrying the page it came from, is a worse read than good
// prose but it is exactly as true, and it is what should appear when there is no model to write with
// or when the prose that came back cited nothing that exists.
export async function writeAnswer({ question, groups = [], dossier, open = [], ask, signal = null } = {}) {
  // The numbers the prose may use are the numbers with surviving evidence behind them, not every page
  // that happened to load. A marker pointing at a page whose claims were all dropped is a marker
  // pointing at nothing the model was shown.
  const allowed = [];
  for (const group of groups) for (const n of group.sources) if (dossier.citable(n) && !allowed.includes(n)) allowed.push(n);
  allowed.sort((a, b) => a - b);
  const listed = () => {
    const text = groups.map((group) => `${group.claim} [${group.sources.join(", ")}]`).join("\n\n");
    const checked = checkCitations(text, allowed);
    return { ...checked, written: "claims", error: "" };
  };
  if (!groups.length || !allowed.length) return { text: "", cited: [], invalid: [], uncited: 0, sentences: 0, written: "none", error: "" };
  if (typeof ask !== "function") return listed();

  let reply = "";
  try {
    reply = await ask({ system: SYNTH_SYSTEM, user: buildSynthesisQuestion(question, groups, dossier, { open, allowed }), signal });
  } catch (error) {
    return { ...listed(), error: error?.name === "AbortError" ? "cancelled" : (error?.message || String(error)) };
  }
  const checked = checkCitations(reply, allowed);
  // Prose that cites nothing real is prose written from memory with the shape of a citation on it.
  if (!checked.cited.length) {
    return { ...listed(), error: checked.invalid.length ? `the answer cited ${checked.invalid.length} source numbers with no checked claim behind them` : "the answer cited nothing that was read" };
  }
  return { ...checked, written: "model", error: "" };
}

// ---- the run -----------------------------------------------------------------------------------

// One page, fetched and reduced to text. Separate from the fetch_url tool on purpose: the tool asks
// the user about every request, which is right for a call the model chose and wrong for the fifteenth
// page of a run the user already approved as a whole. It is injectable, so every test in this file
// runs without a network.
export async function getPage(url, { signal = null, timeout = 30_000, maxBytes = 2_000_000 } = {}) {
  if (typeof fetch !== "function") return { ok: false, status: 0, title: "", text: "", error: "this Node.js build has no global fetch" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  if (timer.unref) timer.unref();
  const relay = () => controller.abort();
  signal?.addEventListener?.("abort", relay, { once: true });
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "Super Nastik CLI", Accept: "text/html,application/json,text/plain,*/*" },
    });
    const type = String(response.headers.get("content-type") || "").toLowerCase();
    if (!response.ok) return { ok: false, status: response.status, title: "", text: "", error: `the page returned ${response.status}` };
    if (type && !/^(text\/|application\/(json|xml|xhtml\+xml|ld\+json))/.test(type)) {
      return { ok: false, status: response.status, title: "", text: "", error: `${type.split(";")[0]} is not text` };
    }
    const buffer = await response.arrayBuffer();
    const body = Buffer.from(buffer.byteLength > maxBytes ? buffer.slice(0, maxBytes) : buffer).toString("utf8");
    const html = type.includes("html") || /^\s*<(!doctype|html)\b/i.test(body);
    const page = html ? htmlToText(body) : { title: "", text: body };
    if (!page.text.trim()) return { ok: false, status: response.status, title: page.title, text: "", error: "the page has no readable text" };
    return { ok: true, status: response.status, title: page.title, text: page.text, error: "" };
  } catch (error) {
    const reason = error?.name === "AbortError" ? "the request timed out or was cancelled" : (error?.message || String(error));
    return { ok: false, status: 0, title: "", text: "", error: reason };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", relay);
  }
}

// Which parts of the question nothing supported. Printed in the report, because a question answered
// in three of its four parts, presented as an answer, is read as an answer to all four.
export function openQuestions(asked, claims) {
  const supported = (Array.isArray(claims) ? claims : []).map((claim) => new Set(keywords(claim.claim, { limit: 40 })));
  const open = [];
  for (const one of asked) {
    const wanted = keywords(one, { limit: 12 });
    if (!wanted.length) continue;
    const covered = supported.some((have) => {
      const shared = wanted.filter((word) => have.has(word)).length;
      return shared >= Math.max(2, Math.ceil(wanted.length * 0.4));
    });
    if (!covered) open.push(one);
  }
  return open;
}

// Plan, search, pick, fetch, read, check, write. Every step reports itself as it happens, because a
// run that takes two minutes and prints only its conclusion is a run nobody can audit. Search and
// fetch are both injectable, which is what lets the whole pass be tested without a network.
export async function runResearch({
  question,
  ask = null,
  model = "",
  config = {},
  deep = false,
  rounds = 0,
  limits = null,
  search = runSearch,
  page = getPage,
  onStep = () => {},
  onSource = () => {},
  onClaim = () => {},
  signal = null,
} = {}) {
  const started = Date.now();
  const asked = String(question || "").replace(/\s+/g, " ").trim();
  const caps = { ...(deep ? DEEP_LIMITS : LIMITS), ...(limits || {}) };
  const wanted = Math.max(1, rounds || (deep ? DEEP_ROUNDS : ROUNDS));
  const parts = subQuestions(asked);
  const dossier = new Dossier();
  const claims = [];
  const dropped = [];
  const errors = [];
  const notes = [];
  let budget = Math.max(1, caps.fetch);
  let ran = 0;
  let open = parts.slice();
  const seenQueries = new Set();

  if (!asked) {
    return report({ question: "", model, deep, caps, rounds: 0, dossier, claims, dropped, open: [], answer: { text: "", cited: [], invalid: [], uncited: 0, sentences: 0, written: "none", error: "" }, groups: [], errors: ["no question was given"], notes, started });
  }

  for (let round = 1; round <= wanted; round += 1) {
    if (signal?.aborted) { errors.push("cancelled"); break; }
    ran = round;
    // Round one searches the question. Every round after it searches what the last round left open,
    // which is the only reason a second round is worth its tokens — and no round repeats a query this
    // run has already made, because the same query returns the same pages and they are already here.
    const gaps = open.map((one) => one.replace(/\?+\s*$/, "").trim()).filter(Boolean).slice(0, 2);
    const planned = round === 1
      ? planQueries(asked, { limit: caps.queries })
      : planQueries(gaps[0] || asked, { limit: caps.queries, extra: gaps.slice(1) });
    const queries = planned.filter((query) => !seenQueries.has(query.toLowerCase()));
    for (const query of queries) seenQueries.add(query.toLowerCase());
    onStep({ phase: "plan", round, queries });

    for (const query of queries) {
      if (signal?.aborted) break;
      let found;
      try {
        found = await search(query, { config, signal, limit: caps.resultsPerQuery });
      } catch (error) {
        errors.push(`search "${query}": ${error?.name === "AbortError" ? "cancelled" : (error?.message || String(error))}`);
        continue;
      }
      const results = Array.isArray(found?.results) ? found.results : [];
      dossier.searches.push({ round, query, source: found?.source || "", count: results.length });
      let fresh = 0;
      results.forEach((result, index) => {
        const before = dossier.sources.length;
        const source = dossier.add(result, { query, round, rank: index + 1 });
        if (!source) return;
        if (dossier.sources.length > before) {
          fresh += 1;
          const why = unreadable(source.url);
          if (why) dossier.kill(source, why);
          else onSource(source);
        }
      });
      onStep({ phase: "search", round, query, engine: found?.source || "", count: results.length, fresh });
    }

    const candidates = rankCandidates(dossier, { perHost: caps.perHost, limit: Math.min(budget, Math.ceil(caps.fetch / wanted) + 1) });
    if (!candidates.length) onStep({ phase: "nothing", round });

    for (const source of candidates) {
      if (signal?.aborted) break;
      if (budget <= 0) { onStep({ phase: "budget", round, limit: caps.fetch }); break; }
      budget -= 1;
      onStep({ phase: "fetch", round, n: source.n, url: source.url, host: source.host });
      const got = await page(source.url, { signal });
      if (!got?.ok) {
        dossier.kill(source, got?.error || "could not be read");
        onStep({ phase: "dead", round, n: source.n, url: source.url, reason: source.reason });
        continue;
      }
      dossier.read(source, { chars: got.text.length, title: got.title });
      onStep({ phase: "read", round, n: source.n, url: source.url, chars: got.text.length });

      const out = await readClaims({ question: asked, source, text: got.text, ask, limits: caps, signal });
      if (out.error) errors.push(`source [${source.n}]: ${out.error}`);
      if (out.note) notes.push({ n: source.n, note: out.note });
      source.claims = out.claims.length;
      for (const claim of out.claims) { claims.push(claim); onClaim(claim); }
      for (const one of out.dropped) dropped.push(one);
      onStep({ phase: "claims", round, n: source.n, kept: out.claims.length, dropped: out.dropped.length, relevant: out.relevant });
    }

    open = openQuestions(parts, claims);
    onStep({ phase: "round", round, sources: dossier.live().length, claims: claims.length, open: open.length });
    // Nothing left unanswered and something to answer it with: another round would spend tokens
    // finding the same pages again.
    if (!open.length && claims.length) break;
    if (budget <= 0) break;
  }

  const groups = corroborate(claims);
  onStep({ phase: "write", groups: groups.length, sources: dossier.live().length });
  const answer = await writeAnswer({ question: asked, groups, dossier, open, ask, signal });
  if (answer.error) errors.push(`answer: ${answer.error}`);
  return report({ question: asked, model, deep, caps, rounds: ran, dossier, claims, dropped, open, answer, groups, errors, notes, started });
}

// ---- the report --------------------------------------------------------------------------------

// One line saying what the run actually established, in the order a reader cares about: how much was
// read, how much of it survived a check, how much of it agrees, and what is still missing. The last
// clause is the one that stops a partial answer reading as a whole one.
function headline(counts, answer) {
  const parts = [
    `${counts.read} ${counts.read === 1 ? "page" : "pages"} read across ${counts.hosts} ${counts.hosts === 1 ? "site" : "sites"}`,
    `${counts.claims} ${counts.claims === 1 ? "claim" : "claims"} quoted and checked`,
  ];
  if (counts.corroborated) parts.push(`${counts.corroborated} backed by more than one site`);
  if (counts.dropped) parts.push(`${counts.dropped} unsupported and dropped`);
  if (counts.dead) parts.push(`${counts.dead} ${counts.dead === 1 ? "page" : "pages"} unreadable`);
  if (counts.open) parts.push(`${counts.open} ${counts.open === 1 ? "part" : "parts"} of the question still open`);
  if (answer.written === "claims") parts.push("answer listed as claims rather than written");
  if (!counts.read) return "nothing was read, so there is no answer here";
  return parts.join(", ");
}

function report({ question, model, deep, caps, rounds, dossier, claims, dropped, open, answer, groups, errors, notes, started }) {
  const live = dossier.live();
  const dead = dossier.dead();
  const hosts = new Set(live.map((source) => source.host).filter(Boolean));
  const counts = {
    queries: dossier.searches.length,
    found: dossier.sources.length,
    read: live.length,
    dead: dead.length,
    hosts: hosts.size,
    claims: claims.length,
    dropped: dropped.length,
    groups: groups.length,
    corroborated: groups.filter((group) => group.voices > 1).length,
    open: open.length,
    uncited: answer.uncited || 0,
    invalid: (answer.invalid || []).length,
  };
  return {
    question,
    model: model || "",
    deep: Boolean(deep),
    rounds,
    limits: caps,
    queries: dossier.searches,
    sources: dossier.sources,
    claims,
    groups,
    dropped,
    dead: dead.map((source) => ({ n: source.n, url: source.url, host: source.host, reason: source.reason })),
    answer,
    open,
    notes,
    counts,
    errors,
    headline: headline(counts, answer),
    ms: Date.now() - started,
  };
}

// ---- rendering ---------------------------------------------------------------------------------

// Lines, not printing. Everything here is pure so the terminal, the desktop window and a test can
// each be handed the same report and none of them can disagree about what it said.
const commas = (n) => Number(n || 0).toLocaleString("en-US");
const cite = (numbers) => `[${numbers.join(", ")}]`;

export function renderResearch(report, { limit = 24 } = {}) {
  const lines = [];
  if (!report) return lines;
  lines.push(t.headline(`Research  ${glyph.dash}  ${report.question}`));
  const how = [
    report.model ? `model ${report.model}` : "no model",
    report.deep ? "deep" : "standard",
    `${report.rounds} ${report.rounds === 1 ? "round" : "rounds"}`,
    `${report.counts.queries} searches`,
    `${(report.ms / 1000).toFixed(1)}s`,
  ].join(` ${glyph.dot} `);
  lines.push(t.faint(how));
  lines.push(t.dim(report.headline));
  lines.push("");

  if (report.answer.text) {
    if (report.answer.written === "claims") {
      lines.push(t.warn(`${glyph.warn} No written answer, so the checked claims are listed as they were found.`));
      lines.push("");
    }
    for (const line of report.answer.text.split("\n")) lines.push(line ? t.text(line) : "");
    lines.push("");
    const marks = [
      `cited ${report.answer.cited.length} of ${report.counts.read} sources`,
      report.counts.uncited ? `${report.counts.uncited} of ${report.answer.sentences} sentences carry no source` : "",
      report.answer.invalid.length ? `${report.answer.invalid.length} markers removed (${report.answer.invalid.join(", ")}) with no checked claim behind them` : "",
    ].filter(Boolean);
    lines.push(t.faint(marks.join(` ${glyph.dot} `)));
    lines.push("");
  } else {
    lines.push(t.err(`${glyph.cross} Nothing was supported well enough to answer with.`));
    lines.push("");
  }

  const live = report.sources.filter((source) => source.state === "read");
  if (live.length) {
    lines.push(t.bold("Sources"));
    for (const source of live.slice(0, limit)) {
      lines.push(`  ${t.accent(cite([source.n]))} ${source.title}`);
      lines.push(`      ${t.faint(`${source.host} ${glyph.dot} ${commas(source.chars)} chars ${glyph.dot} ${source.claims} ${source.claims === 1 ? "claim" : "claims"}`)}`);
      lines.push(`      ${t.dim(source.url)}`);
    }
    if (live.length > limit) lines.push(t.faint(`  ${glyph.ellipsis} ${live.length - limit} more read`));
    lines.push("");
  }

  if (report.groups.length) {
    lines.push(t.bold("What the pages actually say"));
    for (const group of report.groups.slice(0, limit)) {
      const voice = group.voices > 1 ? t.ok(` ${glyph.check} ${group.voices} independent sites`) : t.faint(" one site only");
      lines.push(`  ${t.accent(glyph.bullet)} ${group.claim} ${t.accent(cite(group.sources))}${voice}`);
      const quote = group.members[0]?.quote || "";
      if (quote) lines.push(`      ${t.faint(`"${quote.length > 160 ? `${quote.slice(0, 159)}${glyph.ellipsis}` : quote}"`)}`);
    }
    if (report.groups.length > limit) lines.push(t.faint(`  ${glyph.ellipsis} ${report.groups.length - limit} more`));
    lines.push("");
  }

  if (report.dropped.length) {
    lines.push(t.bold("Dropped, because the quote was not in the page"));
    for (const one of report.dropped.slice(0, 8)) {
      lines.push(`  ${t.warn(glyph.warn)} ${one.claim} ${t.faint(`(from ${one.host || one.url})`)}`);
      lines.push(`      ${t.faint(one.why)}`);
    }
    if (report.dropped.length > 8) lines.push(t.faint(`  ${glyph.ellipsis} ${report.dropped.length - 8} more`));
    lines.push("");
  }

  if (report.dead.length) {
    lines.push(t.bold("Not read, and therefore never cited"));
    for (const one of report.dead.slice(0, 8)) lines.push(`  ${t.dim(`${one.url} ${glyph.dash} ${one.reason}`)}`);
    if (report.dead.length > 8) lines.push(t.faint(`  ${glyph.ellipsis} ${report.dead.length - 8} more`));
    lines.push("");
  }

  if (report.open.length) {
    lines.push(t.bold("Still open"));
    for (const one of report.open) lines.push(`  ${t.warn(glyph.arrow)} ${one}`);
    lines.push("");
  }

  if (report.errors.length) {
    lines.push(t.bold("What went wrong on the way"));
    for (const one of report.errors.slice(0, 8)) lines.push(`  ${t.err(glyph.cross)} ${one}`);
    lines.push("");
  }
  return lines;
}

// The same report as a file worth keeping. The sources are a numbered list with real links, so the
// markers in the prose stay clickable wherever the file ends up, and the unsupported claims travel
// with it — a note that says what it could not prove is worth more later than one that reads clean.
export function markdownResearch(report) {
  if (!report) return "";
  const out = [`# Research: ${report.question}`, "", `*${report.headline}.*`, ""];
  out.push([
    `- Model: ${report.model || "none"}`,
    `- Depth: ${report.deep ? "deep" : "standard"}, ${report.rounds} ${report.rounds === 1 ? "round" : "rounds"}, ${report.counts.queries} searches`,
    `- Pages: ${report.counts.found} found, ${report.counts.read} read, ${report.counts.dead} unreadable`,
    `- Claims: ${report.counts.claims} checked, ${report.counts.dropped} dropped as unsupported`,
    `- Took ${(report.ms / 1000).toFixed(1)}s`,
  ].join("\n"), "");

  out.push("## Answer", "");
  out.push(report.answer.text || "_Nothing was supported well enough to answer with._", "");
  if (report.answer.written === "claims") out.push("_No prose was written for this: the checked claims are listed above as they were found._", "");
  if (report.answer.invalid.length) out.push(`_Markers the answer used with nothing behind them, removed: ${report.answer.invalid.join(", ")}. A number is only usable here if a page was read and a claim from it survived its quote check._`, "");

  const live = report.sources.filter((source) => source.state === "read");
  if (live.length) {
    out.push("## Sources", "");
    for (const source of live) out.push(`${source.n}. [${source.title}](${source.url}) — ${source.host}, ${commas(source.chars)} characters, ${source.claims} ${source.claims === 1 ? "claim" : "claims"}`);
    out.push("");
  }
  if (report.groups.length) {
    out.push("## What the pages say", "");
    for (const group of report.groups) {
      out.push(`- ${group.claim} ${cite(group.sources)}${group.voices > 1 ? ` — ${group.voices} independent sites` : ""}`);
      for (const member of group.members) out.push(`  - [${member.n}] "${member.quote}"${member.support === "loose" ? " (matched after punctuation was normalised)" : ""}`);
    }
    out.push("");
  }
  if (report.dropped.length) {
    out.push("## Dropped as unsupported", "");
    for (const one of report.dropped) out.push(`- ${one.claim} — ${one.why} (${one.url})`);
    out.push("");
  }
  if (report.dead.length) {
    out.push("## Not read, and therefore never cited", "");
    for (const one of report.dead) out.push(`- ${one.url} — ${one.reason}`);
    out.push("");
  }
  if (report.open.length) {
    out.push("## Still open", "");
    for (const one of report.open) out.push(`- ${one}`);
    out.push("");
  }
  if (report.errors.length) {
    out.push("## What went wrong on the way", "");
    for (const one of report.errors) out.push(`- ${one}`);
    out.push("");
  }
  return out.join("\n");
}

export default { runResearch, renderResearch, markdownResearch, Dossier, LIMITS, DEEP_LIMITS, ROUNDS, DEEP_ROUNDS };
