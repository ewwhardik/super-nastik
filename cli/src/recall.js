// Recall: everything this project has already been asked, made searchable. A saved
// transcript is cut into passages, ranked with BM25, and addressed by session id and
// message range, so the index holds no copy of the conversation — a hit is answered by
// re-reading the transcript it came from. The index is built once and then only for the
// files that changed, and a search says plainly when it is looking at a stale index
// rather than quietly rebuilding one under a person waiting for an answer.
import fs from "node:fs/promises";
import path from "node:path";
import { STOP_WORDS, projectDirOf, displayOf } from "./memory.js";
import { sessionsDirOf, textOf } from "./session.js";

export const DIR_NAME = "recall";
export const INDEX_FILE = "index.json";
export const INDEX_VERSION = 1;
// A passage is about a screen of conversation: small enough that a hit points at one
// exchange, large enough that a question and its answer usually stay together.
export const DEFAULT_PASSAGE = 900;
export const MIN_PASSAGE = 200;
export const MAX_PASSAGE = 4000;
// A pasted file should not be allowed to outweigh a hundred real questions.
export const MAX_WORDS_PER_PASSAGE = 400;
export const DEFAULT_MAX_SESSIONS = 400;
export const DEFAULT_LIMIT = 8;
export const SNIPPET_WIDTH = 220;
// The usual BM25 constants: k1 decides how fast a repeated word stops helping, b how
// much a long passage is penalised for its length.
export const K1 = 1.2;
export const B = 0.75;

const collapse = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const clamp = (value, low, high, fallback) => {
  const wanted = Number(value);
  if (!Number.isFinite(wanted)) return fallback;
  return Math.min(high, Math.max(low, Math.floor(wanted)));
};

export function recallDirOf(workspace, config) {
  return path.join(projectDirOf(workspace, config), DIR_NAME);
}

export function passageSizeOf(config) {
  return clamp(config?.recallPassage, MIN_PASSAGE, MAX_PASSAGE, DEFAULT_PASSAGE);
}

export function maxSessionsOf(config) {
  return clamp(config?.recallMaxSessions, 1, 5000, DEFAULT_MAX_SESSIONS);
}

// The words a passage is ranked on. Repeats are kept, because how often a word appears
// is half of what BM25 is measuring; memory.js de-duplicates for its own purpose, so the
// tokeniser is separate while the stop list stays shared.
export function words(text) {
  const out = [];
  for (const raw of String(text ?? "").toLowerCase().match(/[a-z0-9][a-z0-9_./-]*/g) || []) {
    const word = raw.replace(/[._/-]+$/, "");
    if (word.length < 3 || word.length > 40) continue;
    if (STOP_WORDS.has(word)) continue;
    out.push(word);
  }
  return out;
}

// A transcript in passages. Only what a person said and what was said back is indexed:
// tool traffic is already in the transcript and searching it would return the same file
// listing over and over instead of the conversation that asked for it.
export function chunksOf(record, { size = DEFAULT_PASSAGE } = {}) {
  const messages = Array.isArray(record?.messages) ? record.messages : [];
  const id = String(record?.id || "");
  const out = [];
  let from = -1;
  let to = -1;
  let parts = [];
  let said = [];
  let chars = 0;
  const flush = () => {
    if (!parts.length) return;
    const text = parts.join("\n");
    // The text carries who said what, for reading; the body is only the words, because the
    // labels are in every passage and a word in every passage tells a search nothing.
    out.push({ id: `${id}#${from}`, session: id, from, to, chars: text.length, text, body: said.join("\n") });
    parts = [];
    said = [];
    chars = 0;
    from = -1;
    to = -1;
  };
  messages.forEach((message, index) => {
    const role = String(message?.role || "");
    if (role !== "user" && role !== "assistant") return;
    const body = collapse(textOf(message));
    if (!body) return;
    const line = `${role === "user" ? "you" : "nastik"}: ${body}`;
    if (from < 0) from = index;
    to = index;
    parts.push(line);
    said.push(body);
    chars += line.length;
    if (chars >= size) flush();
  });
  flush();
  return id ? out : [];
}

export function emptyIndex(size = DEFAULT_PASSAGE) {
  return { v: INDEX_VERSION, size, builtAt: "", docs: {}, postings: {}, sessions: {} };
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// An index written by an older version, or half-written by an interrupted run, is thrown
// away rather than repaired: rebuilding it costs one pass over the transcripts, and a
// half-trusted index would answer questions wrongly for as long as it survived.
export function reviveIndex(data, { size = DEFAULT_PASSAGE } = {}) {
  if (!isPlainObject(data) || data.v !== INDEX_VERSION) return emptyIndex(size);
  if (!isPlainObject(data.docs) || !isPlainObject(data.postings) || !isPlainObject(data.sessions)) return emptyIndex(size);
  const kept = clamp(data.size, MIN_PASSAGE, MAX_PASSAGE, size);
  if (kept !== size) return emptyIndex(size);
  return {
    v: INDEX_VERSION,
    size: kept,
    builtAt: typeof data.builtAt === "string" ? data.builtAt : "",
    docs: data.docs,
    postings: data.postings,
    sessions: data.sessions,
  };
}

// Everything one session contributed, removed. The postings are walked in full because a
// term does not know which session it came from; there are a few thousand terms, and this
// runs once per changed file rather than once per search.
export function removeSession(index, id) {
  const row = index?.sessions?.[id];
  if (!row) return 0;
  const gone = new Set(Array.isArray(row.docs) ? row.docs : []);
  for (const docId of gone) delete index.docs[docId];
  for (const [term, posting] of Object.entries(index.postings)) {
    let touched = false;
    for (const docId of gone) {
      if (docId in posting) {
        delete posting[docId];
        touched = true;
      }
    }
    if (touched && !Object.keys(posting).length) delete index.postings[term];
  }
  delete index.sessions[id];
  return gone.size;
}

// One session, indexed. Adding a session that is already in the index replaces it, so the
// same call serves a new file and a changed one.
export function addRecord(index, record, { size = index?.size || DEFAULT_PASSAGE } = {}) {
  const id = String(record?.id || "");
  if (!index || !id) return 0;
  removeSession(index, id);
  const docs = [];
  for (const passage of chunksOf(record, { size })) {
    const found = words(passage.body).slice(0, MAX_WORDS_PER_PASSAGE);
    if (!found.length) continue;
    const counts = new Map();
    for (const word of found) counts.set(word, (counts.get(word) || 0) + 1);
    index.docs[passage.id] = { session: id, from: passage.from, to: passage.to, len: found.length, chars: passage.chars };
    for (const [term, tf] of counts) {
      const posting = index.postings[term] || (index.postings[term] = {});
      posting[passage.id] = tf;
    }
    docs.push(passage.id);
  }
  index.sessions[id] = {
    bytes: Number(record?.bytes) || 0,
    mtime: Number(record?.mtime) || 0,
    at: typeof record?.at === "string" ? record.at : "",
    updatedAt: typeof record?.updatedAt === "string" ? record.updatedAt : "",
    title: typeof record?.title === "string" ? record.title : "",
    turns: Number(record?.turns) || 0,
    docs,
  };
  return docs.length;
}

export function buildIndex(records, { size = DEFAULT_PASSAGE } = {}) {
  const index = emptyIndex(size);
  for (const record of Array.isArray(records) ? records : []) addRecord(index, record, { size });
  index.builtAt = new Date().toISOString();
  return index;
}

export function statsOf(index) {
  const docs = Object.keys(index?.docs || {}).length;
  let length = 0;
  for (const doc of Object.values(index?.docs || {})) length += Number(doc?.len) || 0;
  return {
    sessions: Object.keys(index?.sessions || {}).length,
    docs,
    terms: Object.keys(index?.postings || {}).length,
    wordTotal: length,
    avgLen: docs ? Math.round((length / docs) * 10) / 10 : 0,
    builtAt: index?.builtAt || "",
    size: index?.size || DEFAULT_PASSAGE,
  };
}

// What is in the index against what is on disk. A search reports this instead of acting on
// it, so nobody is made to wait for a rebuild they did not ask for.
export function stalenessOf(index, entries) {
  const known = index?.sessions || {};
  const seen = new Set();
  const added = [];
  const changed = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = String(entry?.id || "");
    if (!id) continue;
    seen.add(id);
    const row = known[id];
    if (!row) {
      added.push(id);
      continue;
    }
    const bytes = Number(entry.bytes) || 0;
    const mtime = Number(entry.mtime) || 0;
    if ((Number(row.bytes) || 0) !== bytes || (Number(row.mtime) || 0) !== mtime) changed.push(id);
  }
  const removed = Object.keys(known).filter((id) => !seen.has(id));
  return { added, changed, removed, fresh: !added.length && !changed.length && !removed.length };
}

export function describeStaleness(stale) {
  const added = stale?.added?.length || 0;
  const changed = stale?.changed?.length || 0;
  const removed = stale?.removed?.length || 0;
  const parts = [];
  if (added) parts.push(`${added} new`);
  if (changed) parts.push(`${changed} changed`);
  if (removed) parts.push(`${removed} deleted`);
  if (!parts.length) return "";
  const count = added + changed + removed;
  const noun = count === 1 ? "session" : "sessions";
  return `This index does not cover ${parts.join(", ")} ${noun} yet. Run /recall refresh to include ${count === 1 ? "it" : "them"}.`;
}

// BM25 over the passages. The score of a passage is the sum, over the words of the query it
// contains, of how rare the word is across all passages times how much of this passage it
// makes up, with a long passage discounted for its length.
export function searchIndex(index, query, { limit = DEFAULT_LIMIT, k1 = K1, b = B } = {}) {
  const wanted = [...new Set(words(query))];
  const docs = index?.docs || {};
  const total = Object.keys(docs).length;
  if (!wanted.length || !total) return [];
  let length = 0;
  for (const doc of Object.values(docs)) length += Number(doc?.len) || 0;
  const average = length / total || 1;
  const scores = new Map();
  const matched = new Map();
  for (const term of wanted) {
    const posting = index.postings?.[term];
    if (!posting) continue;
    const df = Object.keys(posting).length;
    const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
    for (const [docId, raw] of Object.entries(posting)) {
      const doc = docs[docId];
      if (!doc) continue;
      const tf = Number(raw) || 0;
      const len = Number(doc.len) || 0;
      const weight = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (len / average)));
      scores.set(docId, (scores.get(docId) || 0) + idf * weight);
      matched.set(docId, [...(matched.get(docId) || []), term]);
    }
  }
  const hits = [...scores.entries()].map(([docId, score]) => {
    const doc = docs[docId];
    const session = index.sessions?.[doc.session] || {};
    return {
      id: docId,
      session: doc.session,
      from: doc.from,
      to: doc.to,
      score: Math.round(score * 1000) / 1000,
      matched: matched.get(docId) || [],
      title: session.title || "",
      at: session.at || "",
      turns: Number(session.turns) || 0,
      snippet: "",
    };
  });
  // A tie is broken by the identifier so the same query always answers in the same order.
  hits.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
  return hits.slice(0, Math.max(1, clamp(limit, 1, 200, DEFAULT_LIMIT)));
}

// A window of the passage around the first query word in it, so a hit shows why it is a hit.
export function snippetFor(text, wanted, { width = SNIPPET_WIDTH } = {}) {
  const body = collapse(text);
  const ceiling = clamp(width, 40, 2000, SNIPPET_WIDTH);
  if (body.length <= ceiling) return body;
  const haystack = body.toLowerCase();
  let at = -1;
  for (const word of wanted || []) {
    const found = haystack.indexOf(String(word).toLowerCase());
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0) return `${body.slice(0, ceiling).trimEnd()}…`;
  const start = Math.max(0, at - Math.floor(ceiling / 3));
  const end = Math.min(body.length, start + ceiling);
  const cut = body.slice(start, end).trim();
  return `${start > 0 ? "…" : ""}${cut}${end < body.length ? "…" : ""}`;
}

export function describeHit(hit) {
  const when = String(hit?.at || "").slice(0, 10) || "undated";
  const title = collapse(hit?.title) || "untitled";
  const range = hit?.from === hit?.to ? `message ${hit?.from ?? 0}` : `messages ${hit?.from ?? 0}-${hit?.to ?? 0}`;
  return `${when}  ${title}  (${hit?.session || "?"}, ${range})`;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  const text = `${JSON.stringify(data)}\n`;
  const temp = `${file}.${Date.now().toString(36)}.tmp`;
  try {
    await fs.writeFile(temp, text, "utf8");
    await fs.rename(temp, file);
  } catch {
    await fs.rm(temp, { force: true }).catch(() => {});
    await fs.writeFile(file, text, "utf8");
  }
  return Buffer.byteLength(text, "utf8");
}

// Enough of a saved session to index it. A file that is not a session, or is being written
// right now, returns null instead of throwing, and is simply not in the index this time.
export function recordFrom(data, entry = {}) {
  if (!isPlainObject(data) || typeof data.id !== "string" || !data.id) return null;
  if (!Array.isArray(data.messages)) return null;
  return {
    id: data.id,
    at: typeof data.at === "string" ? data.at : "",
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : "",
    title: typeof data.title === "string" ? data.title : "",
    turns: Number(data.turns) || 0,
    messages: data.messages.filter((message) => isPlainObject(message) && typeof message.role === "string"),
    bytes: Number(entry.bytes) || 0,
    mtime: Number(entry.mtime) || 0,
    file: entry.file || "",
  };
}

// The store keeps one index on disk beside the sessions it describes. A folder that cannot
// be made turns searching off and says why, rather than failing at the moment a person asks
// a question.
export async function createRecallStore({ workspace = null, config = {} } = {}) {
  const dir = recallDirOf(workspace, config);
  const file = path.join(dir, INDEX_FILE);
  const sessionsDir = sessionsDirOf(workspace, config);
  const size = passageSizeOf(config);
  const maxSessions = maxSessionsOf(config);
  const problems = [];
  let enabled = true;
  let index = null;
  const note = (message) => {
    if (!problems.includes(message)) problems.push(message);
  };

  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (error) {
    enabled = false;
    note(`Past sessions cannot be searched: ${dir} could not be created (${error.code || error.message}).`);
  }

  async function load() {
    if (index) return index;
    index = enabled ? reviveIndex(await readJson(file), { size }) : emptyIndex(size);
    return index;
  }

  async function save() {
    if (!enabled) return 0;
    try {
      return await writeJson(file, index || emptyIndex(size));
    } catch (error) {
      note(`The recall index could not be saved: ${error.code || error.message}.`);
      return 0;
    }
  }

  // The newest transcripts first, so a project with more history than the cap allows keeps
  // the part of it anyone is likely to ask about.
  async function scan() {
    const names = await fs.readdir(sessionsDir).catch(() => []);
    const entries = [];
    for (const name of names) {
      if (!name.endsWith(".json") || name.endsWith(".tmp.json")) continue;
      const full = path.join(sessionsDir, name);
      const stat = await fs.stat(full).catch(() => null);
      if (!stat || !stat.isFile()) continue;
      entries.push({ id: name.slice(0, -5), file: full, bytes: stat.size, mtime: Math.floor(stat.mtimeMs) });
    }
    entries.sort((left, right) => right.mtime - left.mtime || left.id.localeCompare(right.id));
    return entries.slice(0, maxSessions);
  }

  async function staleness() {
    return stalenessOf(await load(), await scan());
  }

  // Only the files that changed are read. A full pass is available for the case where the
  // passage size changed or an index is suspected of being wrong.
  async function refresh({ full = false, onProgress = null } = {}) {
    const started = Date.now();
    if (!enabled) return { ok: false, indexed: 0, skipped: 0, added: 0, changed: 0, removed: 0, ms: 0, ...statsOf(emptyIndex(size)) };
    await load();
    const entries = await scan();
    if (full) index = emptyIndex(size);
    const stale = stalenessOf(index, entries);
    const wanted = new Set(full ? entries.map((entry) => entry.id) : [...stale.added, ...stale.changed]);
    for (const id of stale.removed) removeSession(index, id);
    let indexed = 0;
    let skipped = 0;
    for (const entry of entries) {
      if (!wanted.has(entry.id)) continue;
      const record = recordFrom(await readJson(entry.file), entry);
      if (!record) {
        skipped += 1;
        note(`One file in the sessions folder is not a transcript, so it is not searchable: ${entry.id}.`);
        continue;
      }
      addRecord(index, record, { size });
      indexed += 1;
      if (onProgress) onProgress({ id: entry.id, title: record.title, done: indexed, total: wanted.size });
    }
    index.builtAt = new Date().toISOString();
    const bytes = await save();
    return {
      ok: true,
      full,
      indexed,
      skipped,
      added: stale.added.length,
      changed: stale.changed.length,
      removed: stale.removed.length,
      bytes,
      ms: Date.now() - started,
      ...statsOf(index),
    };
  }

  // The text of a hit comes from the transcript, not from the index, so there is only ever
  // one copy of a conversation on disk. Each session is read once however many hits it holds.
  async function fillSnippets(hits, wanted, { width = SNIPPET_WIDTH } = {}) {
    const bySession = new Map();
    for (const hit of hits) {
      if (!bySession.has(hit.session)) bySession.set(hit.session, []);
      bySession.get(hit.session).push(hit);
    }
    for (const [id, rows] of bySession) {
      const record = recordFrom(await readJson(path.join(sessionsDir, `${id}.json`)), {});
      if (!record) {
        for (const hit of rows) hit.snippet = "[this session's transcript could not be read]";
        continue;
      }
      const passages = new Map(chunksOf(record, { size }).map((passage) => [passage.id, passage.text]));
      for (const hit of rows) {
        const text = passages.get(hit.id);
        hit.snippet = text
          ? snippetFor(text, wanted, { width })
          : "[this passage has moved since the index was built; refresh to see it]";
      }
    }
    return hits;
  }

  // A search never rebuilds behind a person's back. It answers from the index it has and says
  // what that index is missing, unless the caller explicitly asks for a refresh first.
  async function search(query, { limit = DEFAULT_LIMIT, width = SNIPPET_WIDTH, refresh: auto = false, snippets = true } = {}) {
    const text = collapse(query);
    if (!enabled) {
      return { ok: false, query: text, hits: [], stale: null, note: problems[0] || "Past sessions cannot be searched here." };
    }
    if (!text) return { ok: false, query: "", hits: [], stale: null, note: "Say what to look for." };
    if (auto) await refresh({});
    await load();
    const stale = stalenessOf(index, await scan());
    const hits = searchIndex(index, text, { limit });
    const wanted = [...new Set(words(text))];
    if (snippets && hits.length) await fillSnippets(hits, wanted, { width });
    return {
      ok: true,
      query: text,
      words: wanted,
      hits,
      stale,
      note: stale.fresh ? "" : describeStaleness(stale),
      ...statsOf(index),
    };
  }

  async function status({ limit = 8 } = {}) {
    await load();
    const entries = await scan();
    const stale = stalenessOf(index, entries);
    const recent = Object.entries(index.sessions || {})
      .map(([id, row]) => ({
        id,
        title: row?.title || "",
        at: row?.at || "",
        turns: Number(row?.turns) || 0,
        passages: Array.isArray(row?.docs) ? row.docs.length : 0,
      }))
      .sort((left, right) => String(right.at).localeCompare(String(left.at)) || right.passages - left.passages)
      .slice(0, Math.max(1, clamp(limit, 1, 100, 8)));
    const bytes = await fs.stat(file).then((stat) => stat.size).catch(() => 0);
    return {
      dir,
      file,
      rel: displayOf(workspace, config, file),
      sessionsDir,
      enabled,
      problems: problems.slice(),
      onDisk: entries.length,
      maxSessions,
      bytes,
      stale,
      note: describeStaleness(stale),
      recent,
      ...statsOf(index),
    };
  }

  async function forget() {
    index = emptyIndex(size);
    if (!enabled) return { ok: false, removed: false, file };
    const existed = await fs.stat(file).then(() => true).catch(() => false);
    await fs.rm(file, { force: true }).catch(() => {});
    return { ok: true, removed: existed, file };
  }

  return {
    dir,
    file,
    sessionsDir,
    size,
    maxSessions,
    rel: displayOf(workspace, config, file),
    get enabled() { return enabled; },
    get problems() { return problems.slice(); },
    load,
    scan,
    staleness,
    refresh,
    search,
    status,
    forget,
  };
}

export default {
  createRecallStore, recallDirOf, passageSizeOf, maxSessionsOf, words, chunksOf, emptyIndex, reviveIndex,
  addRecord, removeSession, buildIndex, statsOf, stalenessOf, describeStaleness, searchIndex, snippetFor,
  describeHit, recordFrom,
  DIR_NAME, INDEX_FILE, INDEX_VERSION, DEFAULT_PASSAGE, MIN_PASSAGE, MAX_PASSAGE, MAX_WORDS_PER_PASSAGE,
  DEFAULT_MAX_SESSIONS, DEFAULT_LIMIT, SNIPPET_WIDTH, K1, B,
};
