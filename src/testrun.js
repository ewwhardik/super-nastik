// Reading a test runner's output as a list of failures, and noticing when a repair loop has
// stopped getting anywhere.
//
// A model handed four hundred lines of jest output spends its next turn re-reading them and
// the turn after that guessing. Handed "test/math.test.js:5  adds numbers — expected 3, got
// 4" it opens one file at one line. That is most of what this module is for: the failures a
// runner buried in its own prose, one line each, with the file and the line that failed.
//
// The rest is the part a parser alone does not have. Every run is recorded against the
// command that produced it, so the next run can be compared with the last: which failures
// went away, which are untouched, and which are new since the edit. A loop that fixes one
// test and breaks two is not progress, and a loop that has produced the same failure three
// times running will not produce a different one on the fourth. Both are said plainly,
// because a model that cannot tell it is stuck will keep going until the user stops it.
//
// Nothing here decides whether a run passed. That is the exit code's job, read from the
// process and never inferred from an absence of matches: an output this module cannot parse
// must not be reported as a clean one.

const clean = (text) => String(text ?? "").replace(/\r\n?/g, "\n");
const rows = (text) => clean(text).split("\n");

const squash = (text, max) => {
  const one = String(text ?? "").replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

// A path with a line number in it, as every one of these runners writes one.
const FRAME = /((?:[A-Za-z]:)?[^\s(){}[\]:*"'`,]+\.[A-Za-z][\w]{0,4}):(\d+)(?::(\d+))?/;

// Frames inside the runtime or a dependency. The author cannot act on them, and the frame
// they can act on is always further down.
const NOT_OURS = /node:internal|[\\/]node_modules[\\/]|[\\/]internal[\\/]|^\s*at\s+node:/;

// The first frame that points at a file in the project.
function frameOf(text) {
  for (const row of rows(text)) {
    if (NOT_OURS.test(row)) continue;
    const found = FRAME.exec(row.replace(/file:\/{2,3}/g, ""));
    if (!found) continue;
    return { file: found[1], line: Number(found[2]) || 0, column: Number(found[3]) || 0 };
  }
  return null;
}

const failure = (fields) => ({
  suite: squash(fields.suite, 120),
  name: squash(fields.name, 140) || "a test with no name",
  file: String(fields.file || "").replace(/\\/g, "/"),
  line: Number(fields.line) || 0,
  column: Number(fields.column) || 0,
  message: squash(fields.message, 300),
  expected: squash(fields.expected, 90),
  actual: squash(fields.actual, 90),
});

// What each runner prints that no other one does. The output is asked first and the command
// second: `npm test` says nothing about what it is about to run, and a project that renamed
// its script still tells the truth in the first twenty lines of what comes back.
const SIGNS = [
  ["node", /^TAP version 13$/m, /^# (?:tests|pass|fail) \d+$/m, /^[ℹi]\s+(?:tests|pass|fail)\s+\d+$/m, /^[✖x✕]\s+failing tests:/m],
  ["vitest", /^\s*Test Files\s+\d/m, /\bvitest\b/],
  ["jest", /^Tests:\s+\d/m, /^\s*(?:PASS|FAIL)\s+\S+\.[jt]sx?\b/m],
  ["pytest", /^=+ (?:test session starts|FAILURES|short test summary info) =+/m, /^FAILED \S+::\S+/m],
  ["cargo", /^test result: (?:ok|FAILED)\./m, /^running \d+ tests?$/m],
  ["go", /^\s*--- (?:FAIL|PASS|SKIP): \S+/m, /^(?:ok|FAIL)\s+\S+\s+[\d.]+s/m],
  ["mocha", /^\s*\d+ (?:passing|failing)\b/m],
];

const COMMAND_HINTS = [
  ["vitest", /\bvitest\b/], ["jest", /\bjest\b/], ["mocha", /\bmocha\b/],
  ["pytest", /\bpytest\b|\bpy\.test\b/], ["cargo", /\bcargo\s+(?:test|nextest)\b/],
  ["go", /\bgo\s+test\b/], ["node", /(?:^|[\\/"'\s])node(?:\.exe)?(?:["'])?\b[^|;&]*--test\b|\bnode:test\b/],
];

export function detectRunner(output, command = "") {
  const text = clean(output);
  for (const [name, ...signs] of SIGNS) {
    if (signs.some((sign) => sign.test(text))) return name;
  }
  const said = String(command ?? "").toLowerCase();
  for (const [name, hint] of COMMAND_HINTS) if (hint.test(said)) return name;
  return "unknown";
}

const blank = () => ({ passed: null, failed: null, skipped: null, total: null });

const unquote = (raw) => String(raw ?? "").trim().replace(/^['"]|['"]$/g, "").trim();

// The first line of a message that carries any information. A runner will lead with a blank
// line, a rule of dashes or a code frame before it says what went wrong.
function headline(text) {
  for (const row of rows(text)) {
    const value = row.trim();
    if (!value) continue;
    if (/^[-=_*+~]{3,}$/.test(value)) continue;
    if (/^\d+\s*\|/.test(value) || /^[|^]+$/.test(value)) continue;
    if (/^at\s/.test(value) || /^[❯>]\s/.test(value)) continue;
    if (/^[+-]\s*(?:expected|actual)\b/i.test(value)) continue;
    return value;
  }
  return "";
}

// The YAML-ish diagnostic node:test writes under a failing test. Only the keys this module
// needs, and only the two shapes node actually emits: an inline scalar, and a block scalar
// introduced by a bar or an angle bracket.
function tapFields(block) {
  const found = new Map();
  for (let at = 0; at < block.length; at += 1) {
    const head = /^(\s*)([A-Za-z_]\w*):\s?(.*)$/.exec(block[at]);
    if (!head) continue;
    const [, pad, key, rest] = head;
    if (!/^[|>][-+]?\d*\s*$/.test(rest)) { found.set(key, unquote(rest)); continue; }
    const body = [];
    for (let scan = at + 1; scan < block.length; scan += 1) {
      if (block[scan].trim() && block[scan].search(/\S/) <= pad.length) break;
      body.push(block[scan].slice(pad.length + 2));
      at = scan;
    }
    found.set(key, body.join("\n").trim());
  }
  return found;
}

// node --test, supporting both TAP format (Node 18/20) and spec format (Node 22/24).
function parseNode(text) {
  const list = rows(text);
  const failures = [];
  const counts = blank();
  const subtests = new Map();
  let parents = 0;
  let inFailing = false;
  let lastTestAt = null;

  for (let at = 0; at < list.length; at += 1) {
    const row = list[at];
    const sub = /^(\s*)# Subtest: (.+)$/.exec(row);
    if (sub) { subtests.set(sub[1].length, sub[2].trim()); continue; }
    const tally = /^[#ℹi]\s+(tests|pass|fail|skipped)\s+(\d+)\s*$/i.exec(row.trim());
    if (tally) {
      const key = { tests: "total", pass: "passed", fail: "failed", skipped: "skipped" }[tally[1].toLowerCase()];
      counts[key] = Number(tally[2]);
      continue;
    }
    const bad = /^(\s*)not ok (\d+) - ?(.*)$/.exec(row);
    if (bad) {
      const indent = bad[1].length;
      const name = bad[3].replace(/\s*#\s*(?:SKIP|TODO).*$/i, "").trim();
      const block = [];
      for (let scan = at + 1; scan < list.length; scan += 1) {
        if (list[scan].trim() && list[scan].search(/\S/) <= indent) break;
        block.push(list[scan]);
      }
      const fields = tapFields(block);
      // A parent whose child failed is reported as failing too. Listing it would double every
      // nested failure and point at the describe rather than at the assertion, and it is
      // subtracted from the tally as well, which counts it as a test in its own right.
      if (fields.get("failureType") === "subtestsFailed") { parents += 1; continue; }
      const spot = frameOf(fields.get("location") || "") || frameOf(fields.get("stack") || "");
      const suite = [...subtests.entries()].filter(([pad]) => pad < indent)
        .sort((a, b) => a[0] - b[0]).map(([, label]) => label).join(" > ");
      failures.push(failure({
        suite,
        name,
        file: spot?.file,
        line: spot?.line,
        column: spot?.column,
        message: headline(fields.get("error")) || fields.get("name") || "the test failed",
        expected: fields.get("expected"),
        actual: fields.get("actual"),
      }));
      continue;
    }
    if (/^[✖✕x]\s+failing tests:$/i.test(row.trim())) {
      inFailing = true;
      continue;
    }
    if (inFailing) {
      const testAt = /^\s*test\s+at\s+(\S+)$/i.exec(row.trim());
      if (testAt) {
        lastTestAt = frameOf(testAt[1]) || null;
        continue;
      }
      const badSpec = /^\s*[✖✕x]\s+([^(\n]+?)(?:\s+\([\d.]+\w+\))?\s*$/.exec(row);
      if (badSpec) {
        const name = badSpec[1].trim();
        const block = [];
        for (let scan = at + 1; scan < list.length; scan += 1) {
          if (/^\s*(?:test\s+at|[✖✕x]|ℹ|i)\s+/i.test(list[scan].trim())) break;
          block.push(list[scan]);
        }
        const blockText = block.join("\n");
        const spot = frameOf(blockText) || lastTestAt;
        const expMatch = /^\s*expected:\s*['"]?(.+?)['"]?,?\s*$/m.exec(blockText)
          || /^\s*(?:Expected values[^\n]*\n\s*)?(\S+)\s*!==\s*(\S+)/m.exec(blockText);
        const actMatch = /^\s*actual:\s*['"]?(.+?)['"]?,?\s*$/m.exec(blockText);
        let expected = expMatch ? (expMatch[2] || expMatch[1]) : "";
        let actual = actMatch ? actMatch[1] : (expMatch && expMatch[2] ? expMatch[1] : "");
        failures.push(failure({
          name,
          file: spot?.file,
          line: spot?.line,
          column: spot?.column,
          message: headline(blockText) || "the test failed",
          expected,
          actual,
        }));
      }
    }
  }
  if (parents) {
    if (counts.failed !== null) counts.failed = Math.max(0, counts.failed - parents);
    if (counts.total !== null) counts.total = Math.max(0, counts.total - parents);
  }
  return { failures, counts };
}

const valueAfter = (block, pattern) => {
  for (const row of block) {
    const found = pattern.exec(row);
    if (found) return found[1];
  }
  return "";
};

// A summary written as a list of states: "1 failed, 2 passed, 3 total", or vitest's
// "1 failed | 2 passed (3)".
function tallyLine(text) {
  const counts = blank();
  if (!text) return counts;
  const read = (word) => {
    const found = new RegExp(`(\\d+)\\s+${word}`).exec(text);
    return found ? Number(found[1]) : null;
  };
  counts.failed = read("failed");
  counts.passed = read("passed");
  counts.skipped = read("skipped") ?? read("todo") ?? read("pending");
  const total = /(\d+)\s+total|\((\d+)\)\s*$/.exec(text);
  counts.total = total ? Number(total[1] || total[2]) : null;
  return counts;
}

// jest, whose failures are headed by a bullet and a path of names joined by a chevron.
function parseJest(text) {
  const list = rows(text);
  const failures = [];
  let file = "";
  for (let at = 0; at < list.length; at += 1) {
    const head = /^\s*(FAIL|PASS)\s+(\S+)/.exec(list[at]);
    if (head) { if (head[1] === "FAIL") file = head[2]; continue; }
    const bullet = /^\s*(?:●|✕|×|✖)\s+(.+)$/.exec(list[at]);
    if (!bullet) continue;
    const label = bullet[1].trim();
    if (/^(?:Console|Deprecation|Validation|Test suite failed)/i.test(label)) continue;
    const block = [];
    for (let scan = at + 1; scan < list.length && block.length < 80; scan += 1) {
      if (/^\s*(?:●|✕|×|✖)\s+\S/.test(list[scan])) break;
      if (/^\s*(?:FAIL|PASS)\s+\S/.test(list[scan])) break;
      if (/^(?:Tests|Test Suites|Snapshots|Time|Ran all):/.test(list[scan])) break;
      block.push(list[scan]);
    }
    const spot = frameOf(block.join("\n"));
    const parts = label.split(/\s*(?:›|>)\s*/).filter(Boolean);
    failures.push(failure({
      suite: parts.slice(0, -1).join(" > "),
      name: parts[parts.length - 1] || label,
      file: spot?.file || file,
      line: spot?.line,
      column: spot?.column,
      message: headline(block.join("\n")),
      expected: valueAfter(block, /^\s*Expected(?::|\s+value)?\s*(.+)$/),
      actual: valueAfter(block, /^\s*(?:Received|Actual)(?::|\s+value)?\s*(.+)$/),
    }));
  }
  return { failures, counts: tallyLine(/^Tests:\s+(.*)$/m.exec(text)?.[1]) };
}

// vitest, which puts the file and the whole path of names on the FAIL line itself and the
// frame on a line of its own underneath.
function parseVitest(text) {
  const list = rows(text);
  const failures = [];
  for (let at = 0; at < list.length; at += 1) {
    const head = /^\s*FAIL\s+(.+)$/.exec(list[at]);
    if (!head) continue;
    const parts = head[1].split(/\s*>\s*/).map((one) => one.trim()).filter(Boolean);
    const where = parts.shift() || "";
    // A file that failed to load at all has no test name after the path, and the reason is
    // in the lines below rather than in a failed assertion.
    const block = [];
    for (let scan = at + 1; scan < list.length && block.length < 60; scan += 1) {
      if (/^\s*FAIL\s+\S/.test(list[scan])) break;
      if (/^\s*(?:Test Files|Tests|Start at|Duration)\s+\d/.test(list[scan])) break;
      block.push(list[scan]);
    }
    const body = block.join("\n");
    const spot = frameOf(body);
    const first = headline(body);
    const compared = /expected (.+?) to (?:be|equal|deeply equal) (.+?)(?:\s*\/\/.*)?$/.exec(first);
    failures.push(failure({
      suite: parts.slice(0, -1).join(" > "),
      name: parts[parts.length - 1] || `${where} did not load`,
      file: spot?.file || where.replace(/:\d+:\d+$/, ""),
      line: spot?.line,
      column: spot?.column,
      message: first,
      expected: compared?.[2],
      actual: compared?.[1],
    }));
  }
  return { failures, counts: tallyLine(/^\s*Tests\s+(.*)$/m.exec(text)?.[1]) };
}

// mocha, which numbers its failures and writes the suite and the test name on separate
// lines, the last of them ending in a colon. It writes the numbers twice: once in the tree
// as it runs, where `1) reads a header` is a marker, and once at the end after the counts,
// where the same number heads the detail. Only the second is read, or the marker in the tree
// swallows the summary underneath it as though those lines were the test's name.
const MOCHA_TALLY = /^\s*\d+ (?:passing|failing|pending)\b/;

// The legend above mocha's diff. It is not a value, and read as one it becomes the expected.
const DIFF_LEGEND = /^\s*[+-]\s*expected\s+[+-]\s*actual\s*$/;

function parseMocha(text) {
  const list = rows(text);
  const failures = [];
  let from = 0;
  for (let at = list.length - 1; at >= 0; at -= 1) {
    if (MOCHA_TALLY.test(list[at])) { from = at + 1; break; }
  }
  for (let at = from; at < list.length; at += 1) {
    const head = /^\s*(\d+)\)\s*(.*)$/.exec(list[at]);
    if (!head) continue;
    const path = head[2].trim() ? [head[2].trim()] : [];
    let scan = at + 1;
    for (; scan < list.length; scan += 1) {
      const row = list[scan].trim();
      if (!row) break;
      if (row.endsWith(":")) { path.push(row.slice(0, -1).trim()); scan += 1; break; }
      if (/^(?:AssertionError|\w*Error\b|expected\b|at\s)/.test(row)) break;
      path.push(row);
    }
    const block = [];
    for (let more = scan; more < list.length && block.length < 60; more += 1) {
      if (/^\s*\d+\)\s/.test(list[more])) break;
      if (/^\s*\d+ (?:passing|failing|pending)\b/.test(list[more])) break;
      block.push(list[more]);
    }
    const body = block.join("\n");
    const spot = frameOf(body);
    const first = headline(body);
    // Two shapes carry the values: the +/- diff mocha prints for a deep comparison, and the
    // sentence its assertion library writes for a shallow one.
    const diff = block.filter((row) => !DIFF_LEGEND.test(row));
    const said = /expected (.+?) to (?:be|equal|deeply equal|eql) (.+?)\s*$/.exec(first);
    failures.push(failure({
      suite: path.slice(0, -1).join(" > "),
      name: path[path.length - 1] || `failure ${head[1]}`,
      file: spot?.file,
      line: spot?.line,
      column: spot?.column,
      message: first,
      expected: valueAfter(diff, /^\s*\+\s*(?:expected[:\s]\s*)?(.+)$/) || said?.[2],
      actual: valueAfter(diff, /^\s*-\s*(?:actual[:\s]\s*)?(.+)$/) || said?.[1],
    }));
  }
  const counts = blank();
  counts.passed = Number(/^\s*(\d+) passing/m.exec(text)?.[1] ?? NaN) || null;
  counts.failed = Number(/^\s*(\d+) failing/m.exec(text)?.[1] ?? NaN) || failures.length || null;
  counts.skipped = Number(/^\s*(\d+) pending/m.exec(text)?.[1] ?? NaN) || null;
  counts.total = counts.passed === null && counts.failed === null
    ? null
    : (counts.passed || 0) + (counts.failed || 0) + (counts.skipped || 0);
  return { failures, counts };
}

// pytest says the same thing twice: once at length under FAILURES, and once as a one-line
// summary at the end. The summary always names the file, the long form always has the line,
// so the two are read together and matched on the test's name.
function parsePytest(text) {
  const list = rows(text);
  const blocks = new Map();
  for (let at = 0; at < list.length; at += 1) {
    const head = /^_{3,}\s*(.+?)\s*_{3,}$/.exec(list[at].trim());
    if (!head) continue;
    const block = [];
    for (let scan = at + 1; scan < list.length; scan += 1) {
      if (/^_{3,}\s*.+?\s*_{3,}$/.test(list[scan].trim())) break;
      if (/^=+\s*\S/.test(list[scan])) break;
      block.push(list[scan]);
    }
    const raised = [...block].reverse().find((row) => /^(\S+\.py):(\d+):/.test(row.trim()));
    const shown = block.find((row) => /^E\s+\S/.test(row.trim()));
    const where = raised ? /^(\S+\.py):(\d+):\s*(.*)$/.exec(raised.trim()) : null;
    blocks.set(head[1].trim(), {
      file: where?.[1] || "",
      line: Number(where?.[2]) || 0,
      message: shown ? shown.trim().replace(/^E\s+/, "") : (where?.[3] || ""),
    });
  }

  const failures = [];
  const used = new Set();
  for (const row of list) {
    const short = /^FAILED\s+(\S+?\.py)::(\S+?)(?:\s+-\s+(.*))?$/.exec(row.trim());
    if (!short) continue;
    const id = short[2];
    const name = id.split("::").pop();
    const dotted = id.replace(/::/g, ".");
    const key = [name, dotted, id].find((one) => blocks.has(one)) || "";
    const detail = key ? blocks.get(key) : null;
    if (key) used.add(key);
    failures.push(failure({
      suite: id.includes("::") ? id.split("::").slice(0, -1).join(" > ") : "",
      name,
      file: short[1] || detail?.file,
      line: detail?.line,
      message: short[3] || detail?.message || "the test failed",
    }));
  }
  // A run cut short before its summary still has the long form, and that is all there is.
  for (const [name, detail] of blocks) {
    if (used.has(name)) continue;
    failures.push(failure({ name, file: detail.file, line: detail.line, message: detail.message }));
  }
  return { failures, counts: tallyLine(/^=+\s*(\d+ \w+[^=]*?)\s*=+$/m.exec(text)?.[1] || "") };
}

// go test, which writes the file relative to the package it was run in rather than to the
// folder the command was run from. The path is passed on as given: correcting it would mean
// guessing which package a name belongs to, and a wrong path is worse than a bare one.
function parseGo(text) {
  const list = rows(text);
  const failures = [];
  const counts = { passed: 0, failed: 0, skipped: 0, total: 0 };
  for (let at = 0; at < list.length; at += 1) {
    const head = /^\s*--- (FAIL|PASS|SKIP): (\S+)/.exec(list[at]);
    if (!head) continue;
    counts.total += 1;
    if (head[1] === "PASS") { counts.passed += 1; continue; }
    if (head[1] === "SKIP") { counts.skipped += 1; continue; }
    counts.failed += 1;
    const block = [];
    for (let scan = at + 1; scan < list.length && block.length < 40; scan += 1) {
      if (/^\s*--- (?:FAIL|PASS|SKIP): /.test(list[scan])) break;
      if (/^(?:ok|FAIL|PASS|---|===)\b/.test(list[scan])) break;
      block.push(list[scan]);
    }
    const named = block.find((row) => /\.go:\d+/.test(row));
    const spot = named ? frameOf(named) : null;
    const path = head[2].split("/");
    failures.push(failure({
      suite: path.length > 1 ? path.slice(0, -1).join(" > ") : "",
      name: head[2],
      file: spot?.file,
      line: spot?.line,
      message: named
        ? named.trim().replace(/^\S+\.go:\d+:\s*/, "") || headline(block.join("\n"))
        : headline(block.join("\n")),
    }));
  }
  return { failures, counts };
}

// cargo test, whose detail is in a per-test stdout block and whose location is in the panic
// line. In `assert_eq!(left, right)` the left value is what the code produced and the right
// is what the test asked for, so they are reported that way round.
function parseCargo(text) {
  const list = rows(text);
  const detail = new Map();
  for (let at = 0; at < list.length; at += 1) {
    const head = /^-{4}\s+(\S+)\s+stdout\s+-{4}$/.exec(list[at].trim());
    if (!head) continue;
    const block = [];
    for (let scan = at + 1; scan < list.length && block.length < 40; scan += 1) {
      if (/^-{4}\s+\S+\s+stdout\s+-{4}$/.test(list[scan].trim())) break;
      if (/^(?:failures:|test result:)/.test(list[scan].trim())) break;
      block.push(list[scan]);
    }
    detail.set(head[1], block.join("\n"));
  }

  const failures = [];
  const named = new Set();
  for (const [name, body] of detail) {
    named.add(name);
    const panic = rows(body).find((row) => /panicked at/.test(row)) || "";
    const spot = frameOf(panic);
    const quoted = /panicked at '([^']*)'/.exec(panic);
    const message = quoted?.[1] || headline(clean(body).replace(panic, "")) || "the test panicked";
    const parts = name.split("::");
    failures.push(failure({
      suite: parts.slice(0, -1).join(" > "),
      name,
      file: spot?.file,
      line: spot?.line,
      column: spot?.column,
      message,
      expected: /^\s*right:\s*(.+)$/m.exec(body)?.[1],
      actual: /^\s*left:\s*(.+)$/m.exec(body)?.[1],
    }));
  }
  // A test that failed without printing anything of its own still shows in the roll call.
  for (const row of list) {
    const called = /^test\s+(\S+)\s+\.\.\.\s+FAILED$/.exec(row.trim());
    if (!called || named.has(called[1])) continue;
    named.add(called[1]);
    failures.push(failure({ name: called[1], message: "failed with no output of its own" }));
  }
  const result = /^test result: \w+\.\s*(\d+) passed;\s*(\d+) failed;\s*(\d+) ignored/m.exec(text);
  const counts = blank();
  if (result) {
    counts.passed = Number(result[1]);
    counts.failed = Number(result[2]);
    counts.skipped = Number(result[3]);
    counts.total = counts.passed + counts.failed + counts.skipped;
  }
  return { failures, counts };
}

const PARSERS = {
  node: parseNode, jest: parseJest, vitest: parseVitest,
  mocha: parseMocha, pytest: parsePytest, go: parseGo, cargo: parseCargo,
};

export const RUNNER_LABELS = {
  node: "node --test", jest: "jest", vitest: "vitest", mocha: "mocha",
  pytest: "pytest", go: "go test", cargo: "cargo test", unknown: "an unrecognised runner",
};

// A failure's identity across runs. The name and the file make it; the line does not, because
// an edit above a test moves every line below it and none of those are new failures.
export function signatureOf(one) {
  const name = String(one?.name ?? "").toLowerCase()
    .replace(/\(\d+(?:\.\d+)?\s*m?s\)/g, "").replace(/\s+/g, " ").trim();
  const file = String(one?.file ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  return `${file}|${name}`;
}

// Everything one run of one command found. `ok` is the exit code's answer and nothing else:
// an output no parser here recognises yields no failures, and that is not the same as a pass.
export function parseFailures(output, { command = "", runner = null, ok = null, limit = 10 } = {}) {
  const text = clean(output);
  const which = runner || detectRunner(text, command);
  let read = null;
  try { read = PARSERS[which] ? PARSERS[which](text) : null; } catch { read = null; }

  const seen = new Set();
  const all = [];
  for (const one of read?.failures || []) {
    const key = signatureOf(one);
    if (seen.has(key)) continue;
    seen.add(key);
    all.push(one);
  }
  const counts = read?.counts || blank();
  if (counts.failed === null && all.length) counts.failed = all.length;
  return {
    runner: which,
    label: RUNNER_LABELS[which] || which,
    parsed: Boolean(read),
    ok: ok === null ? null : Boolean(ok),
    counts,
    failures: all.slice(0, Math.max(1, limit)),
    hidden: Math.max(0, all.length - Math.max(1, limit)),
    total: all.length,
  };
}

// The signatures of one run, from either shape this module holds: a parsed run, which carries
// whole failures, or a recorded attempt, which kept only their keys. Both are compared the
// same way, and a history that kept the objects would grow without limit for no gain.
const keysOf = (side) => {
  if (!side) return [];
  if (Array.isArray(side.keys)) return side.keys;
  return (side.failures || []).map(signatureOf);
};

// What changed between two runs of the same command.
export function compareRuns(before, after) {
  const was = new Set(keysOf(before));
  const now = new Set(keysOf(after));
  const fixed = [...was].filter((key) => !now.has(key));
  const appeared = [...now].filter((key) => !was.has(key));
  const remaining = [...now].filter((key) => was.has(key));
  return { fixed, appeared, remaining, was, now };
}

// How many attempts back a failure has been failing without interruption.
function survivedSince(history, key) {
  let since = history.length;
  for (let at = history.length - 1; at >= 0; at -= 1) {
    if (!history[at].keys.includes(key)) break;
    since = at + 1;
  }
  return since;
}

const MAX_HISTORY = 24;

// One run recorded against the command that produced it, and the verdict that follows from
// the runs before it. The verdict is the reason this module exists: a loop that cannot tell
// progress from repetition will repeat until the user interrupts it.
export function recordRun(history, run) {
  const past = Array.isArray(history) ? history : [];
  const previous = past[past.length - 1] || null;
  const change = compareRuns(previous, run);
  const entry = {
    at: Date.now(),
    ok: Boolean(run.ok),
    keys: (run.failures || []).map(signatureOf),
    counts: run.counts,
  };
  past.push(entry);
  while (past.length > MAX_HISTORY) past.shift();

  const attempt = past.length;
  const verdict = verdictFor({ run, previous, change, history: past });
  const oldest = change.remaining
    .map((key) => ({ key, since: survivedSince(past, key) }))
    .sort((a, b) => a.since - b.since)[0] || null;
  return { attempt, verdict, ...change, oldest, history: past };
}

// How many runs in a row have ended with exactly this set of failures.
function repeatsOf(history) {
  const last = history[history.length - 1];
  if (!last || !last.keys.length) return 0;
  const key = [...last.keys].sort().join("\n");
  let same = 0;
  for (let at = history.length - 1; at >= 0; at -= 1) {
    if ([...history[at].keys].sort().join("\n") !== key) break;
    same += 1;
  }
  return same;
}

function verdictFor({ run, previous, change, history }) {
  if (run.ok) return history.length > 1 ? "green" : "first-green";
  if (!previous) return "first";
  if (change.appeared.length && !change.fixed.length) return "worse";
  if (change.fixed.length) return change.appeared.length ? "mixed" : "progress";
  return repeatsOf(history) >= 3 ? "stalled" : "same";
}

// What the model should do about the verdict. Each line is an instruction it can act on
// without asking, except the last, which is the one case where asking is the right move.
const ADVICE = {
  first: "Fix the first failure above before running this again. Read the failing test itself,"
    + " not only the code it exercises: the test says what the code was meant to do.",
  progress: "That is progress. Keep going with the same approach on what is left.",
  mixed: "Some of those are new since the last run. Check what the fix broke before going"
    + " further — git_diff will show exactly what changed.",
  worse: "That edit fixed nothing and broke tests that were passing. Undo or narrow it before"
    + " trying anything else: git_diff will show what changed, and the new failures above say"
    + " what it cost.",
  same: "Nothing changed. That edit did not touch what these tests exercise, so either the"
    + " cause is somewhere else or the file you edited is not the one being run.",
  stalled: "The same failures have now survived three runs. Stop editing and read: open the"
    + " failing test in full with read_file, work out the exact value it wants, and take"
    + " seriously that the test may be right and the code wrong. If it still does not come"
    + " apart, say plainly what you have tried and ask the user, rather than trying a fourth"
    + " variation on the same guess.",
  green: "Everything passes. Say which failures you fixed, and do not claim anything the run"
    + " did not cover.",
  "first-green": "Everything passes.",
};

// What a green run does and does not prove. Printed with the result, because "all tests
// passed" is the sentence a model is most likely to hand the user as though it were more.
export const TEST_LIMITS = "A pass here covers the tests that ran, and says nothing about the"
  + " ones nobody has written.";

const countLine = (counts) => {
  const parts = [
    counts.failed ? `${counts.failed} failed` : "",
    counts.passed ? `${counts.passed} passed` : "",
    counts.skipped ? `${counts.skipped} skipped` : "",
  ].filter(Boolean);
  if (!parts.length) return "";
  return counts.total ? `${parts.join(", ")} of ${counts.total}` : parts.join(", ");
};

// One failure as the model reads it: where to look, what the test is called, and what the
// runner said, in that order, because the file and the line are what it needs first.
function failureLines(one) {
  const where = one.file ? `${one.file}${one.line ? `:${one.line}` : ""}` : "no file named";
  const title = one.suite ? `${one.suite} > ${one.name}` : one.name;
  const body = [`  ${where}  ${title}`];
  if (one.message) body.push(`    ${one.message}`);
  if (one.expected || one.actual) {
    body.push(`    wanted ${one.expected || "(not said)"}, got ${one.actual || "(not said)"}`);
  }
  return body;
}

export function formatFailures(run) {
  const head = [run.label, countLine(run.counts)].filter(Boolean).join(" — ");
  if (!run.failures.length) {
    if (run.ok) return head || "The run passed.";
    return [head, run.parsed
      ? "The command failed, and no individual test failure could be read out of its output."
        + " Read the output above: the cause is usually a crash, a missing module or a runner"
        + " that never started."
      : `The output is not in a shape this reader knows (${run.label}), so read it as text above.`,
    ].filter(Boolean).join("\n");
  }
  const shown = run.failures.flatMap(failureLines);
  const rest = run.hidden ? [`  … and ${run.hidden} more failure${run.hidden === 1 ? "" : "s"}`] : [];
  return [head, "", ...shown, ...rest].filter((line) => line !== undefined).join("\n");
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

// The loop's own account of itself: this attempt against the last one.
export function formatProgress(progress) {
  if (!progress || progress.attempt <= 1) {
    return progress?.verdict ? ADVICE[progress.verdict] || "" : "";
  }
  const moved = [
    progress.fixed.length ? `${plural(progress.fixed.length, "failure")} fixed since the last run` : "",
    progress.appeared.length ? `${plural(progress.appeared.length, "failure")} new since it` : "",
    progress.remaining.length ? `${plural(progress.remaining.length, "failure")} unchanged` : "",
  ].filter(Boolean).join(", ");
  const since = progress.oldest && progress.oldest.since < progress.attempt
    ? ` The oldest of them has been failing since attempt ${progress.oldest.since}.`
    : "";
  const line = moved ? `Attempt ${progress.attempt}: ${moved}.${since}` : `Attempt ${progress.attempt}.`;
  return [line, ADVICE[progress.verdict] || ""].filter(Boolean).join("\n");
}

export function formatRun(run, progress, { limits = true } = {}) {
  return [
    formatFailures(run),
    formatProgress(progress),
    limits && run.ok ? TEST_LIMITS : "",
  ].filter(Boolean).join("\n\n");
}

// Run histories, one per workspace and one per command inside it. Held in memory for the
// life of the session: a loop that spans two sessions is not a loop anybody is watching.
let HISTORIES = new WeakMap();

export function historyFor(ws, command) {
  if (!ws) return [];
  let byCommand = HISTORIES.get(ws);
  if (!byCommand) { byCommand = new Map(); HISTORIES.set(ws, byCommand); }
  const key = String(command ?? "").trim();
  if (!byCommand.has(key)) byCommand.set(key, []);
  return byCommand.get(key);
}

export function resetTestRuns(ws = null) {
  if (ws) HISTORIES.delete(ws);
  else HISTORIES = new WeakMap();
}

// The most recent run in this session, whichever command produced it. The self-review asks
// for it to check a claim that the tests pass against a run that actually happened; it is
// the newest attempt across every command, because a reply saying "the tests pass" is a
// claim about the last thing that ran, not about one particular command line.
export function latestRun(ws) {
  const byCommand = ws ? HISTORIES.get(ws) : null;
  if (!byCommand) return null;
  let best = null;
  for (const [command, history] of byCommand) {
    const last = history[history.length - 1];
    if (!last) continue;
    if (!best || last.at >= best.at) best = { ...last, command, attempt: history.length };
  }
  return best;
}

export default {
  detectRunner, parseFailures, signatureOf, compareRuns, recordRun,
  formatFailures, formatProgress, formatRun, historyFor, resetTestRuns,
  RUNNER_LABELS, TEST_LIMITS,
};
