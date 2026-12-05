// Sessions: the transcript of a conversation on disk, so a run can be picked up tomorrow
// where it stopped. One JSON file per session, named after its id.
//
// The transcript is written while the session runs rather than at the end, because the end
// is exactly the moment a crash or a closed terminal takes it away. That makes record() a
// hot path, so it does two cheap things: it skips a write when nothing changed, and it
// coalesces a burst of calls into one trailing write.
import fs from "node:fs/promises";
import path from "node:path";
import { costOf } from "./pricing.js";

export const DIR_NAME = "sessions";
export const DEFAULT_MAX = 50;
export const DEFAULT_COALESCE_MS = 400;
export const TITLE_LIMIT = 60;
export const RECORD_VERSION = 1;
export const UNTITLED = "Untitled session";

const isRecordName = (name) => name.endsWith(".json") && !name.endsWith(".tmp.json");
const collapse = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

export function sessionsDirOf(workspace, config) {
  if (config?.paths?.sessions) return path.resolve(config.paths.sessions);
  const projectDir = config?.paths?.projectDir || workspace?.stateDir || path.join(workspace?.primary || process.cwd(), ".super-nastik");
  return path.join(path.resolve(projectDir), DIR_NAME);
}

export function maxOf(config) {
  const wanted = Number(config?.maxSessions);
  return Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : DEFAULT_MAX;
}

// Ids are the time in base 36 plus a couple of random characters, which keeps them short,
// sortable, and safe to use as a file name on every platform.
export function newSessionId(at = Date.now()) {
  const stamp = Math.floor(at).toString(36);
  const salt = Math.floor(Math.random() * 1296).toString(36).padStart(2, "0");
  return `${stamp}${salt}`;
}

// The text of one message, whether the content is a plain string or the array of parts some
// providers use. Anything else is ignored rather than stringified into noise.
export function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join(" ");
  return "";
}

// A title is the first thing the user asked for, on one line and short enough to sit in a
// list. A session with nothing asked yet still needs a name a person can point at.
export function titleFrom(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const first = list.find((message) => message?.role === "user" && collapse(textOf(message)));
  const text = collapse(textOf(first));
  if (!text) return UNTITLED;
  if (text.length <= TITLE_LIMIT) return text;
  // Cut on a word boundary when there is one nearby, so the title does not end mid-word.
  const cut = text.slice(0, TITLE_LIMIT);
  const space = cut.lastIndexOf(" ");
  const head = space > TITLE_LIMIT - 20 ? cut.slice(0, space) : cut;
  return `${head.trimEnd()}...`;
}

export function turnsOf(messages, usage) {
  const recorded = Number(usage?.turns);
  if (Number.isFinite(recorded) && recorded > 0) return Math.floor(recorded);
  return (Array.isArray(messages) ? messages : []).filter((message) => message?.role === "user").length;
}

async function writeJson(file, data) {
  const temp = `${file.slice(0, -5)}.tmp.json`;
  const text = `${JSON.stringify(data, null, 2)}\n`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(temp, text, "utf8");
  try {
    await fs.rename(temp, file);
  } catch {
    await fs.writeFile(file, text, "utf8");
    await fs.rm(temp, { force: true });
  }
  return Buffer.byteLength(text, "utf8");
}

function shapeRecord(data, { file, bytes }) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (typeof data.id !== "string" || !data.id || !Array.isArray(data.messages)) return null;
  const messages = data.messages.filter((message) => message && typeof message === "object" && typeof message.role === "string");
  const usage = data.usage && typeof data.usage === "object" ? data.usage : null;
  return {
    id: data.id,
    at: typeof data.at === "string" ? data.at : "",
    updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : typeof data.at === "string" ? data.at : "",
    title: typeof data.title === "string" && data.title ? data.title : titleFrom(messages),
    messages,
    usage,
    mode: typeof data.mode === "string" ? data.mode : "",
    model: typeof data.model === "string" ? data.model : "",
    provider: typeof data.provider === "string" ? data.provider : "",
    turns: Number(data.turns) || turnsOf(messages, usage),
    bytes,
    file,
  };
}

export async function createSessionStore({ workspace, config, coalesceMs = DEFAULT_COALESCE_MS } = {}) {
  const dir = sessionsDirOf(workspace, config);
  const problems = [];
  const max = maxOf(config);
  const wait = Number.isFinite(Number(coalesceMs)) && Number(coalesceMs) >= 0 ? Number(coalesceMs) : DEFAULT_COALESCE_MS;
  let enabled = true;
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (error) {
    enabled = false;
    problems.push(`Session history is turned off: ${dir} is not writable (${error.message}).`);
  }

  let current = null;
  let lastBody = "";
  let lastWriteAt = 0;
  let timer = null;
  let pending = null;
  let inFlight = null;

  const fileFor = (id) => path.join(dir, `${id}.json`);

  async function readAll() {
    if (!enabled) return [];
    let names = [];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      problems.push(`The session folder could not be read: ${error.message}`);
      return [];
    }
    const records = [];
    for (const name of names.filter(isRecordName).sort()) {
      const file = path.join(dir, name);
      let record = null;
      try {
        const raw = await fs.readFile(file, "utf8");
        record = shapeRecord(JSON.parse(raw), { file, bytes: Buffer.byteLength(raw, "utf8") });
      } catch (error) {
        problems.push(`Session ${name} could not be read, so it was skipped: ${error.message}`);
        continue;
      }
      if (!record) {
        problems.push(`Session ${name} is not a valid transcript, so it was skipped.`);
        continue;
      }
      records.push(record);
    }
    // Newest first by the time of the last write, falling back to the id, which also starts
    // with a timestamp. A resumed session therefore rises back to the top of the list.
    return records.sort((a, b) => (b.updatedAt || b.id).localeCompare(a.updatedAt || a.id));
  }

  async function find(id) {
    const wanted = String(id ?? "").trim();
    if (!wanted) return { error: "Which session? Give an id from the session list." };
    const records = await readAll();
    const exact = records.find((record) => record.id === wanted);
    if (exact) return { record: exact };
    const hits = records.filter((record) => record.id.startsWith(wanted));
    if (!hits.length) return { error: `No session starts with "${wanted}". Run the session list to see the ids.` };
    if (hits.length > 1) return { error: `"${wanted}" matches ${hits.length} sessions (${hits.map((hit) => hit.id).join(", ")}). Use more of the id.` };
    return { record: hits[0] };
  }

  // The parts of a transcript that decide whether a write is worth doing. The timestamps are
  // left out on purpose: they change every call and would defeat the whole check.
  const bodyOf = (payload) => JSON.stringify({
    title: payload.title,
    messages: payload.messages,
    usage: payload.usage,
    mode: payload.mode,
    model: payload.model,
    provider: payload.provider,
  });

  async function writeNow(payload) {
    pending = null;
    try {
      const bytes = await writeJson(fileFor(payload.id), payload);
      lastWriteAt = Date.now();
      return { ok: true, written: true, id: payload.id, title: payload.title, turns: payload.turns, bytes, file: fileFor(payload.id) };
    } catch (error) {
      // The next call must try again, so forget the signature that said "already saved".
      lastBody = "";
      problems.push(`Session ${payload.id} could not be saved: ${error.message}`);
      return { ok: false, written: false, id: payload.id, error: error.message };
    }
  }

  async function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!pending) return { ok: true, written: false, reason: "nothing was waiting to be written" };
    return writeNow(pending);
  }

  const store = {
    dir,
    problems,
    max,
    coalesceMs: wait,
    get enabled() { return enabled; },
    get current() { return current ? { ...current } : null; },
    get id() { return current?.id || ""; },
    titleFrom,
    flush,

    begin({ id, title } = {}) {
      if (timer) { clearTimeout(timer); timer = null; }
      pending = null;
      lastBody = "";
      lastWriteAt = 0;
      current = { id: String(id || "").trim() || newSessionId(), at: new Date().toISOString(), title: collapse(title) };
      return { ...current };
    },

    async record({ messages = [], usage = null, mode = "", model = "", provider = "" } = {}) {
      if (!enabled) return { ok: false, written: false, error: "Session history is turned off because the project folder is not writable." };
      if (!current) store.begin({});
      const list = Array.isArray(messages) ? messages : [];
      const title = current.title || titleFrom(list);
      // A session earns its title from the first prompt, then keeps it, so the name in the
      // list does not shift under the user as the conversation goes on.
      if (!current.title && title !== UNTITLED) current.title = title;
      const payload = {
        v: RECORD_VERSION,
        id: current.id,
        at: current.at,
        updatedAt: new Date().toISOString(),
        title,
        turns: turnsOf(list, usage),
        mode: String(mode || ""),
        model: String(model || ""),
        provider: String(provider || ""),
        usage: usage && typeof usage === "object" ? { ...usage } : null,
        messages: list,
      };
      const body = bodyOf(payload);
      if (body === lastBody) return { ok: true, written: false, reason: "unchanged", id: payload.id };
      lastBody = body;
      const since = Date.now() - lastWriteAt;
      if (wait > 0 && lastWriteAt && since < wait) {
        // A burst of turns becomes one write on a trailing timer. The timer is unreferenced
        // so a finished process is never held open by a transcript it already has in hand.
        pending = payload;
        if (!timer) {
          timer = setTimeout(() => { timer = null; void flush(); }, Math.max(1, wait - since));
          timer.unref?.();
        }
        return { ok: true, written: false, coalesced: true, id: payload.id };
      }
      return writeNow(payload);
    },

    async list({ limit = 20 } = {}) {
      const records = await readAll();
      const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : records.length;
      return records.slice(0, cap).map((record) => {
        const tokens = (Number(record.usage?.promptTokens) || 0) + (Number(record.usage?.completionTokens) || 0);
        const price = costOf(record.usage || {}, { model: record.model, provider: record.provider, pricing: config?.pricing || null });
        return {
          id: record.id,
          at: record.at,
          updatedAt: record.updatedAt,
          title: record.title,
          turns: record.turns,
          model: record.model,
          provider: record.provider,
          tokens,
          cost: price.usd,
          costKnown: price.known,
          messages: record.messages.length,
          bytes: record.bytes,
          file: record.file,
        };
      });
    },

    async load(id) {
      const { record } = await find(id);
      if (!record) return null;
      return {
        id: record.id,
        at: record.at,
        updatedAt: record.updatedAt,
        title: record.title,
        messages: record.messages,
        usage: record.usage,
        mode: record.mode,
        model: record.model,
        provider: record.provider,
        turns: record.turns,
        file: record.file,
      };
    },

    async loadLast() {
      const records = await readAll();
      return records.length ? store.load(records[0].id) : null;
    },

    // Carry on writing into an existing transcript. This is what a resume needs: load the
    // messages, then adopt the same id so the next record() lands in the same file.
    async resume(id) {
      const loaded = await store.load(id);
      if (!loaded) {
        const { error } = await find(id);
        return { ok: false, error: error || "That session could not be read.", session: null };
      }
      store.begin({ id: loaded.id, title: loaded.title });
      current.at = loaded.at || current.at;
      return { ok: true, error: "", session: loaded };
    },

    async remove(id) {
      if (!enabled) return { ok: false, error: "Session history is turned off because the project folder is not writable." };
      const { record, error } = await find(id);
      if (error) return { ok: false, error };
      try {
        await fs.rm(record.file, { force: true });
      } catch (removeError) {
        problems.push(`Session ${record.id} could not be removed: ${removeError.message}`);
        return { ok: false, error: removeError.message, id: record.id };
      }
      if (current?.id === record.id) { current = null; lastBody = ""; }
      return { ok: true, error: "", id: record.id, title: record.title };
    },

    async prune(limit = max) {
      if (!enabled) return { removed: 0, ids: [] };
      const keep = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : max;
      const records = await readAll();
      const ids = [];
      for (const record of records.slice(keep)) {
        try {
          await fs.rm(record.file, { force: true });
          ids.push(record.id);
        } catch (error) {
          problems.push(`Session ${record.id} could not be removed: ${error.message}`);
        }
      }
      return { removed: ids.length, ids };
    },
  };

  return store;
}

export default { createSessionStore, sessionsDirOf, titleFrom, turnsOf, textOf, newSessionId, maxOf, DIR_NAME, DEFAULT_MAX, UNTITLED };

