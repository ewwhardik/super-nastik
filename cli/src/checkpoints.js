// Checkpoints: the contents of every file a change is about to touch, saved just before
// the change lands. A rewind puts those bytes back and shortens the conversation to the
// same moment, so the transcript and the working tree never disagree about what happened.
//
// A record is one small JSON file. File bodies live inside the record as UTF-8 text, which
// keeps a checkpoint self-contained and readable, and is why an oversized or binary file is
// recorded as skipped rather than stored: half a file restored is worse than none.
import fs from "node:fs/promises";
import path from "node:path";

export const DIR_NAME = "checkpoints";
// Fifty rewind points is more history than a session ever needs and still a trivial amount
// of disk, so the cap is applied on every snapshot instead of waiting to be asked.
export const DEFAULT_MAX = 50;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const RECORD_VERSION = 1;

const toPosix = (value) => String(value ?? "").split(path.sep).join("/");
const isRecordName = (name) => name.endsWith(".json") && !name.endsWith(".tmp.json");

// Where the records live. The configuration wins so a test can point a store at a
// temporary folder; the workspace state directory is the fallback for a plain run.
export function checkpointsDirOf(workspace, config) {
  const projectDir = config?.paths?.projectDir || workspace?.stateDir || path.join(workspace?.primary || process.cwd(), ".super-nastik");
  return path.join(path.resolve(projectDir), DIR_NAME);
}

// How many records to keep. A user can raise or lower it through the configuration.
export function maxOf(config) {
  const wanted = Number(config?.maxCheckpoints);
  return Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : DEFAULT_MAX;
}

// Short, sortable, and unique even when two snapshots land in the same millisecond: the
// time in base 36 sorts lexicographically, and the counter breaks a tie in order.
function makeIds() {
  let last = 0;
  let seq = 0;
  return () => {
    const now = Date.now();
    if (now > last) { last = now; seq = 0; } else { seq += 1; }
    return `${last.toString(36)}${seq.toString(36).padStart(2, "0")}`;
  };
}

// A record is written to a temporary name and renamed into place, so a reader never sees
// half a file. That is the other half of the promise that a corrupt record is skipped.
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

// Anything that is not a well formed record is a problem to report, never a throw: a
// half-written or hand-edited file must not be able to take the rewind list down with it.
function shapeRecord(data, { file, bytes }) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  if (typeof data.id !== "string" || !data.id || !Array.isArray(data.files)) return null;
  const files = data.files
    .filter((entry) => entry && typeof entry === "object" && typeof entry.rel === "string")
    .map((entry) => ({
      rel: entry.rel,
      abs: typeof entry.abs === "string" ? entry.abs : "",
      before: typeof entry.before === "string" ? entry.before : null,
      existed: Boolean(entry.existed),
      bytes: Number(entry.bytes) || 0,
      skipped: Boolean(entry.skipped),
      reason: typeof entry.reason === "string" ? entry.reason : "",
    }));
  return {
    id: data.id,
    at: typeof data.at === "string" ? data.at : "",
    label: typeof data.label === "string" ? data.label : "",
    tool: typeof data.tool === "string" ? data.tool : "",
    messages: Number(data.messages) || 0,
    usage: data.usage && typeof data.usage === "object" ? data.usage : null,
    files,
    bytes,
    file,
  };
}

// One plain line for a list panel. It reads the same whether it is handed a full record or
// a row from list(), because both carry the counting fields.
export function describeRecord(record) {
  if (!record) return "";
  const files = Array.isArray(record.files) ? record.files.length : Number(record.files) || 0;
  const time = record.at ? String(record.at).slice(11, 19) : "unknown time";
  const parts = [record.id, time, record.label || "checkpoint"];
  parts.push(`${files} ${files === 1 ? "file" : "files"}`);
  if (record.tool) parts.push(record.tool);
  const messages = Number(record.messages) || 0;
  if (messages) parts.push(`${messages} ${messages === 1 ? "message" : "messages"}`);
  return parts.join("  ");
}

export async function createCheckpointStore({ workspace, config } = {}) {
  const dir = checkpointsDirOf(workspace, config);
  const nextId = makeIds();
  const problems = [];
  const max = maxOf(config);
  let enabled = true;
  // A store that cannot write is not an error the caller has to handle everywhere; it is a
  // store where every method quietly does nothing, so a read-only checkout still runs.
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (error) {
    enabled = false;
    problems.push(`Checkpoints are turned off: ${dir} is not writable (${error.message}).`);
  }

  const off = (extra = {}) => ({ ok: false, error: "Checkpoints are turned off because the project folder is not writable.", ...extra });

  async function readAll() {
    if (!enabled) return [];
    let names = [];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      problems.push(`The checkpoint folder could not be read: ${error.message}`);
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
        problems.push(`Checkpoint ${name} could not be read, so it was skipped: ${error.message}`);
        continue;
      }
      if (!record) {
        problems.push(`Checkpoint ${name} is not a valid record, so it was skipped.`);
        continue;
      }
      records.push(record);
    }
    // Newest first, by id: the id starts with the time it was made, so this is also
    // chronological, and it stays correct when two records share a timestamp.
    return records.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  }

  // An id, or the start of one. A prefix that matches two records is refused rather than
  // guessed, because restoring the wrong checkpoint is the one mistake with no undo.
  async function find(id) {
    const wanted = String(id ?? "").trim();
    if (!wanted) return { error: "Which checkpoint? Give an id from the checkpoint list." };
    const records = await readAll();
    const exact = records.find((record) => record.id === wanted);
    if (exact) return { record: exact };
    const hits = records.filter((record) => record.id.startsWith(wanted));
    if (!hits.length) return { error: `No checkpoint starts with "${wanted}". Run the checkpoint list to see the ids.` };
    if (hits.length > 1) return { error: `"${wanted}" matches ${hits.length} checkpoints (${hits.map((hit) => hit.id).join(", ")}). Use more of the id.` };
    return { record: hits[0] };
  }

  // Read one path as it stands now. A path that resolves outside the attached folders, a
  // folder, a binary name, or a body over the limit is reported instead of captured.
  async function capture(input) {
    const resolved = workspace?.resolve ? workspace.resolve(input) : { ok: true, abs: path.resolve(String(input)), rel: toPosix(String(input)) };
    if (!resolved.ok) return { rel: toPosix(String(input)), abs: "", skipped: true, reason: resolved.error, before: null, existed: false, bytes: 0 };
    const rel = workspace?.display ? workspace.display(resolved.abs) : resolved.rel;
    const base = { rel, abs: resolved.abs, before: null, existed: false, bytes: 0, skipped: false, reason: "" };
    const stat = await (workspace?.stat ? workspace.stat(resolved.abs) : fs.stat(resolved.abs).catch(() => null));
    if (!stat) return base; // Recorded as absent, so a restore deletes it again.
    if (!stat.isFile()) return { ...base, skipped: true, reason: "It is a folder, not a file." };
    if (stat.size > MAX_FILE_BYTES) {
      return { ...base, skipped: true, reason: `It is ${stat.size} bytes, over the ${MAX_FILE_BYTES} byte checkpoint limit, so it was left out rather than stored in part.` };
    }
    if (workspace?.isBinaryName?.(resolved.abs)) {
      return { ...base, skipped: true, reason: "It looks like a binary file, which cannot be stored as text without changing it." };
    }
    try {
      const before = await (workspace?.readFile ? workspace.readFile(resolved.abs) : fs.readFile(resolved.abs, "utf8"));
      return { ...base, before, existed: true, bytes: Buffer.byteLength(before, "utf8") };
    } catch (error) {
      return { ...base, skipped: true, reason: `It could not be read: ${error.message}` };
    }
  }

  const store = {
    dir,
    problems,
    max,
    get enabled() { return enabled; },

    // Only the message count is stored, not the transcript: a rewind is handed the live
    // message list and cuts it back to this length, which is cheap and cannot go stale.
    async snapshot({ label = "", files = [], messages = [], usage = null, tool = "" } = {}) {
      if (!enabled) return { id: null, at: new Date().toISOString(), label: String(label || ""), files: [], skipped: [], ok: false };
      const seen = new Set();
      const entries = [];
      for (const input of Array.isArray(files) ? files : [files]) {
        if (input === null || input === undefined || String(input).trim() === "") continue;
        const entry = await capture(input);
        const key = entry.abs || entry.rel;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(entry);
      }
      const id = nextId();
      const at = new Date().toISOString();
      const record = {
        v: RECORD_VERSION,
        id,
        at,
        label: String(label || "").trim(),
        tool: String(tool || "").trim(),
        messages: Array.isArray(messages) ? messages.length : Number(messages) || 0,
        usage: usage && typeof usage === "object" ? { ...usage } : null,
        files: entries,
      };
      try {
        await writeJson(path.join(dir, `${id}.json`), record);
      } catch (error) {
        problems.push(`Checkpoint ${id} could not be saved: ${error.message}`);
        return { id: null, at, label: record.label, files: [], skipped: [], ok: false, error: error.message };
      }
      await store.prune(max);
      return {
        ok: true,
        id,
        at,
        label: record.label,
        tool: record.tool,
        messages: record.messages,
        files: entries.filter((entry) => !entry.skipped).map((entry) => entry.rel),
        skipped: entries.filter((entry) => entry.skipped).map((entry) => ({ rel: entry.rel, reason: entry.reason })),
      };
    },

    // A list row counts rather than carries: `files` and `messages` are numbers, and `paths`
    // holds the names, so a panel can be drawn without loading every stored file body twice.
    async list() {
      const records = await readAll();
      return records.map((record) => ({
        id: record.id,
        at: record.at,
        label: record.label,
        tool: record.tool,
        files: record.files.length,
        paths: record.files.map((entry) => entry.rel),
        messages: record.messages,
        bytes: record.bytes,
      }));
    },

    async get(id) {
      const { record } = await find(id);
      return record || null;
    },

    async restore(id, { messages } = {}) {
      const blank = { restored: [], deleted: [], messages: null, skipped: [] };
      if (!enabled) return off(blank);
      const { record, error } = await find(id);
      if (error) return { ok: false, error, ...blank };
      const restored = [];
      const deleted = [];
      const skipped = [];
      for (const entry of record.files) {
        if (entry.skipped) {
          skipped.push({ rel: entry.rel, reason: entry.reason || "It was not captured, so it was left alone." });
          continue;
        }
        const abs = entry.abs;
        if (!abs || (workspace?.contains && !workspace.contains(abs))) {
          skipped.push({ rel: entry.rel, reason: "It is no longer inside the attached folders." });
          continue;
        }
        try {
          if (entry.before === null) {
            // The file did not exist when the checkpoint was taken, so putting the project
            // back means removing it again. A file already gone is still the right state.
            await fs.rm(abs, { force: true });
            deleted.push(entry.rel);
          } else {
            await (workspace?.writeFile ? workspace.writeFile(abs, entry.before) : fs.writeFile(abs, entry.before, "utf8"));
            restored.push(entry.rel);
          }
        } catch (writeError) {
          skipped.push({ rel: entry.rel, reason: writeError.message });
        }
      }
      const rewound = Array.isArray(messages) ? messages.slice(0, record.messages) : null;
      return { ok: true, error: "", id: record.id, at: record.at, label: record.label, restored, deleted, skipped, messages: rewound };
    },

    // What a rewind would change, so the user can look before they leap. `after` is null when
    // the file is gone now, and `before` is null when the checkpoint predates the file.
    async diff(id) {
      if (!enabled) return [];
      const { record } = await find(id);
      if (!record) return [];
      const rows = [];
      for (const entry of record.files) {
        if (entry.skipped) continue;
        let after = null;
        if (entry.abs) {
          after = await (workspace?.readFile ? workspace.readFile(entry.abs) : fs.readFile(entry.abs, "utf8")).catch(() => null);
        }
        rows.push({ rel: entry.rel, before: entry.before, after, changed: after !== entry.before });
      }
      return rows;
    },

    async prune(limit = max) {
      if (!enabled) return { removed: 0, ids: [] };
      const keep = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : max;
      const records = await readAll();
      const extra = records.slice(keep);
      const ids = [];
      for (const record of extra) {
        try {
          await fs.rm(record.file, { force: true });
          ids.push(record.id);
        } catch (error) {
          problems.push(`Checkpoint ${record.id} could not be removed: ${error.message}`);
        }
      }
      return { removed: ids.length, ids };
    },

    describe: describeRecord,
  };

  return store;
}

export default { createCheckpointStore, checkpointsDirOf, describeRecord, maxOf, DIR_NAME, DEFAULT_MAX, MAX_FILE_BYTES };
