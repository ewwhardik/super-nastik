// Which tests can reach a change. A suite that takes four minutes is a suite the model
// stops running, and a model that stops running tests writes code nobody checked — so this
// module answers a narrower question: of the test files in this project, which ones can
// reach the files that were just edited, through imports the index actually resolved?
//
// The answer is a *reachability* set, not a prediction. A test in it may still pass; a test
// outside it can still fail, because a test can reach code by a path no static reader sees.
// Every function here is written so the caller can say which of those two it is holding.
import path from "node:path";
import { isIndexable, languageOf, NOT_INDEXED } from "./language.js";

// A file is a test if the project's own conventions say so. Two rules, both cheap and both
// wrong sometimes: a folder that exists to hold tests, and a name that announces itself.
// Guessing wider would pull in helpers; guessing narrower would miss a suite.
const TEST_DIRS = new Set(["test", "tests", "spec", "specs", "__tests__", "e2e"]);
const TEST_NAME = /(?:^|[.\-_])(?:test|spec)s?\.[^.]+$|^test_[^.]*\.py$|_test\.[^.]+$/i;

export function looksLikeTest(rel) {
  const parts = String(rel ?? "").split(/[\\/]/).filter(Boolean);
  if (!parts.length) return false;
  if (parts.slice(0, -1).some((part) => TEST_DIRS.has(part.toLowerCase()))) return true;
  return TEST_NAME.test(parts[parts.length - 1]);
}

// The dependency edges of one file, resolved to real paths. Both kinds count: an import
// statement, and a `require()` or `import()` whose specifier was written out. A specifier
// built at run time is counted as a blind spot instead, because a file that assembles its
// own paths can reach anything and this graph would say it reaches nothing.
//
// An `export * from` line is not a blind spot here. The index records it as an import too,
// so the edge is drawn and the file is reached; what it hides is a list of names, and this
// module is only asking about reach.
async function edgesOf(index, entry, cache) {
  const out = new Set();
  const blind = [];
  const here = path.resolve(entry.abs);
  // A bare JavaScript specifier is a package and can be dismissed without asking the disk. A
  // bare Python one cannot: `import app.store` is how a Python project refers to its own
  // modules, and treating it as third-party would leave the graph with almost no edges in it.
  const dotted = languageOf(entry.abs) === "python";
  const follow = async (spec, line, what) => {
    if (!spec) { blind.push({ rel: entry.rel, abs: here, line, why: `${what} with a specifier built at run time` }); return; }
    if (!dotted && !spec.startsWith(".") && !path.isAbsolute(spec)) return;
    const resolved = await index.resolveSpec(entry.abs, spec, cache);
    if (resolved.abs) out.add(path.resolve(resolved.abs));
  };
  for (const record of entry.out.imports) {
    await follow(record.spec, record.line, "an import");
    if (!dotted) continue;
    // `from app import helpers` loads `app/helpers.py`, which the specifier does not name, so
    // the edge is drawn from the names as well as from the path.
    for (const one of (await index.resolveImport(entry.abs, record, cache)).submodules) {
      out.add(path.resolve(one.abs));
    }
  }
  for (const call of entry.out.calls ?? []) await follow(call.spec, call.line, `a ${call.kind}() call`);
  return { out, blind };
}

// The whole forward graph, once. Inverting it afterwards is cheaper than asking "who
// imports this file" once per changed file, and the cap is a refusal rather than a quiet
// truncation: a partial graph would report a partial test set as if it were the whole one.
export async function buildGraph(index, { root = null, maxFiles = 800, signal = null } = {}) {
  const forward = new Map();
  const blind = [];
  const skipped = [];
  let scanned = 0;
  for await (const file of index.sources({ root, signal })) {
    if (signal?.aborted) return { ok: false, reason: "the scan was interrupted" };
    scanned += 1;
    if (scanned > maxFiles) {
      return { ok: false, reason: `this project has more than ${maxFiles} source files, so the import graph was not built` };
    }
    const entry = await index.entry(file.abs);
    if (!entry.out) { skipped.push({ rel: entry.rel, why: entry.skipped }); continue; }
    if (!entry.out.ok) {
      skipped.push({ rel: entry.rel, why: "does not read cleanly, so what it imports may be incomplete" });
    }
    const cache = new Map();
    const edges = await edgesOf(index, entry, cache);
    forward.set(path.resolve(entry.abs), { rel: entry.rel, abs: path.resolve(entry.abs), deps: edges.out });
    blind.push(...edges.blind);
  }
  return { ok: true, forward, blind, skipped, scanned };
}

// Everything that can reach one of these files, by any number of steps. The walk is on the
// inverted graph and every visited file keeps the distance it was found at, so a report can
// tell a test that imports the change directly from one four hops away.
function reachers(forward, seeds) {
  const inverse = new Map();
  for (const node of forward.values()) {
    for (const dep of node.deps) {
      if (!inverse.has(dep)) inverse.set(dep, new Set());
      inverse.get(dep).add(node.abs);
    }
  }
  const distance = new Map();
  let frontier = [...seeds];
  for (const seed of frontier) distance.set(seed, 0);
  let step = 0;
  while (frontier.length) {
    step += 1;
    const next = [];
    for (const node of frontier) {
      for (const from of inverse.get(node) ?? []) {
        if (distance.has(from)) continue;
        distance.set(from, step);
        next.push(from);
      }
    }
    frontier = next;
  }
  return distance;
}

// The question the tool asks. `changed` is a list of absolute paths; everything else is the
// index and the limits it was given.
export async function impactOf(index, { changed = [], root = null, maxFiles = 800, signal = null } = {}) {
  const wanted = [...new Set(changed.map((one) => path.resolve(one)))];
  if (!wanted.length) {
    return { ok: false, reason: "nothing was named as changed, so there is nothing to trace" };
  }
  const graph = await buildGraph(index, { root, maxFiles, signal });
  if (!graph.ok) return { ok: false, reason: graph.reason };

  const seeds = [];
  const opaque = [];
  for (const abs of wanted) {
    if (graph.forward.has(abs)) { seeds.push(abs); continue; }
    // A file the index does not read is a real limit, not a detail: a changed fixture, a
    // JSON config or a shell script can be the reason a test fails, and nothing here can
    // say which test reads it.
    opaque.push({ rel: index.display(abs), why: isIndexable(abs) ? "is not in the index" : `is ${NOT_INDEXED}` });
  }
  if (!seeds.length) {
    return {
      ok: false, opaque,
      reason: `nothing that changed is in the import graph (${opaque.map((one) => `${one.rel} ${one.why}`).join("; ")})`,
    };
  }

  const distance = reachers(graph.forward, seeds);
  const tests = [];
  const other = [];
  for (const [abs, hops] of distance) {
    const node = graph.forward.get(abs);
    if (!node) continue;
    const row = { rel: node.rel, abs, hops, changed: seeds.includes(abs) };
    if (looksLikeTest(node.rel)) tests.push(row); else other.push(row);
  }
  tests.sort((a, b) => a.hops - b.hops || a.rel.localeCompare(b.rel));

  const every = [...graph.forward.values()].filter((node) => looksLikeTest(node.rel));
  const chosen = new Set(tests.map((one) => one.abs));
  return {
    ok: true,
    changed: wanted.map((abs) => ({ rel: index.display(abs), abs, indexed: graph.forward.has(abs) })),
    tests,
    // Named rather than counted: "39 skipped" is a number the reader has to trust, and the
    // files themselves are what makes it checkable.
    skipped: every.filter((node) => !chosen.has(node.abs)).map((node) => node.rel),
    reached: other.length,
    opaque,
    // The blind spots that could change this answer: a file left out of the set which loads
    // code by a path this graph cannot follow might reach the change after all. A file
    // already in the set has nothing to add, and listing the whole tree's dynamic loading
    // would bury the two lines a reader needs. Test files first, for the same reason.
    blind: graph.blind.filter((one) => !distance.has(one.abs))
      .sort((a, b) => Number(looksLikeTest(b.rel)) - Number(looksLikeTest(a.rel))),
    scanned: graph.scanned,
    unreadable: graph.skipped,
  };
}

// ─── turning that set into a command ─────────────────────────────────────────────

// A runner that can be pointed at particular files, and the tokens that are part of the
// runner rather than the list of tests it was told to run. `vitest run` is a subcommand, not
// a flag, so dropping it would turn a single pass into a watcher that never exits.
const KEEPS = {
  node: new Set(["node", "npx"]),
  jest: new Set(["jest", "npx", "node"]),
  vitest: new Set(["vitest", "npx", "run"]),
  mocha: new Set(["mocha", "npx", "node"]),
  pytest: new Set(["pytest", "python", "python3", "-m"]),
};

// Flags whose value is the next token. Dropping the value would leave the flag holding a
// file path, which is worse than not narrowing at all.
const TAKES_VALUE = new Set([
  "--reporter", "--reporters", "--timeout", "--config", "-c", "--project", "-p", "--require", "-r",
  "--loader", "--import", "--experimental-loader", "--test-reporter", "--test-name-pattern",
  "-t", "--grep", "-k", "-n", "--maxWorkers", "--rootDir", "--ui", "--env", "--test-concurrency",
]);

// Subcommands that change what the runner does rather than which files it runs. After these
// five runners a bare word is a path or a filter — `node --test unit` means the `unit`
// folder, and replacing it is the whole point — but `vitest bench` runs benchmarks and
// `vitest related` takes source files rather than test files, so those are refused instead
// of quietly turned into something else. The other four runners have no subcommands.
const MODES = {
  vitest: new Set(["watch", "bench", "related", "list", "typecheck", "init", "dev"]),
};

const SHELL_META = /[|&;<>$`\n\r]|\$\(|\)/;

// The runner named by its path rather than by its name: `node_modules/.bin/jest`,
// `venv/bin/pytest`. Dropping that token as though it were a test path would leave the
// command running the tests with the wrong program.
const programOf = (token) => token.split(/[\\/]/).pop().replace(/\.(?:[cm]?js|exe|cmd|bat|ps1)$/i, "");

// Rebuild a test command so it runs these files and no others. Returns a reason instead of
// a command whenever the result would be a guess: appending paths to a command that already
// names its own would widen the run rather than narrow it, and a "fast" run that quietly
// ran everything is a lie the model would repeat to the user.
export function narrowCommand({ command, behind = "", runner, files = [] }) {
  const source = String(behind || command || "").trim();
  if (!source) return { ok: false, reason: "there is no test command to narrow" };
  if (!files.length) return { ok: false, reason: "no file was given to run" };
  if (SHELL_META.test(source)) {
    return { ok: false, reason: `"${source}" is a shell line rather than a single command, so it cannot be pointed at particular files` };
  }
  const keep = KEEPS[runner];
  if (!keep) {
    const named = runner && runner !== "unknown" ? runner : "";
    return { ok: false, reason: `the runner behind "${command}" is ${named ? `${named}, which this cannot point at particular files` : "not one this can identify"}` };
  }
  const tokens = source.split(/\s+/).filter(Boolean);
  const kept = [];
  const dropped = [];
  // A flag is not a runner. A line whose every word was a flag or a path has nothing left to
  // run the tests with, so it is refused rather than rebuilt around whatever remained.
  let named = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.startsWith("-")) {
      kept.push(token);
      if (TAKES_VALUE.has(token) && tokens[i + 1] && !tokens[i + 1].startsWith("-")) { kept.push(tokens[i + 1]); i += 1; }
      continue;
    }
    if (keep.has(token) || keep.has(programOf(token))) { kept.push(token); named = true; continue; }
    if (MODES[runner]?.has(token)) {
      return { ok: false, reason: `"${source}" runs ${runner} ${token}, which does something other than run a list of test files` };
    }
    dropped.push(token);
  }
  if (!named) return { ok: false, reason: `nothing in "${source}" names a runner` };
  const quoted = files.map((one) => (/\s/.test(one) ? `"${one}"` : one));
  return { ok: true, command: [...kept, ...quoted].join(" "), dropped, files };
}

export const IMPACT_LIMITS = "This is the set of test files that can reach the change through"
  + " imports the index resolved. It is not a prediction: a test outside it can still fail, so"
  + " run the whole suite before you call the work finished.";

// The report. The set comes first because it is what the model acts on, and everything the
// graph could not see comes with it rather than in a footnote nobody reads.
export function formatImpact(impact, { limit = 12 } = {}) {
  if (!impact.ok) return `The impacted set could not be worked out: ${impact.reason}.`;
  const rows = [];
  const counted = impact.tests.length === 1 ? "1 test file" : `${impact.tests.length} test files`;
  rows.push(`${counted} can reach this change, of ${impact.tests.length + impact.skipped.length} in ${impact.scanned} source files.`);
  for (const one of impact.tests.slice(0, limit)) {
    const how = one.changed ? "changed itself" : one.hops === 1 ? "imports it directly" : `${one.hops} imports away`;
    rows.push(`  ${one.rel}  (${how})`);
  }
  if (impact.tests.length > limit) rows.push(`  … ${impact.tests.length - limit} more`);
  if (impact.skipped.length) {
    rows.push("", `Not run, because nothing in them reaches these files: ${impact.skipped.slice(0, 8).join(", ")}${impact.skipped.length > 8 ? `, and ${impact.skipped.length - 8} more` : ""}.`);
  }
  if (impact.opaque.length) {
    rows.push("", "Changed, but not traceable from here:");
    for (const one of impact.opaque) rows.push(`  ${one.rel} ${one.why}, so a test that reads it is not in this set.`);
  }
  if (impact.blind.length) {
    rows.push("", "Left out, but loading code in a way this graph cannot follow:");
    for (const one of impact.blind.slice(0, 6)) rows.push(`  ${one.rel}${one.line ? `:${one.line}` : ""} has ${one.why}, so a path into the change could be hidden there.`);
    if (impact.blind.length > 6) rows.push(`  … ${impact.blind.length - 6} more`);
  }
  if (impact.unreadable.length) {
    rows.push("", `Not read: ${impact.unreadable.slice(0, 6).map((one) => `${one.rel} (${one.why})`).join(", ")}.`);
  }
  return rows.join("\n");
}

export default { looksLikeTest, buildGraph, impactOf, narrowCommand, formatImpact, IMPACT_LIMITS };
