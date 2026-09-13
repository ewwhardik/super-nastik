// The proof half of the fuzzer. A pattern match says a sink might exist; these tests hold the
// promise that a payload can tell a vulnerable sink from a safe one. For each class we hand
// fuzzTarget two stand-in sinks — one that interpolates the input raw, one that escapes or
// parameterises it — and insist the raw one breaches while the safe one stays clean. The sinks
// are deliberately small: they are the model of the dangerous API, not the API itself, so no
// test here touches the network, the real shell, or a real database.
import {
  fuzzTarget, classify, planFuzz, redosRisk, timeRegex,
  marker, markedIn, mutate, simShell, skeletonSql, normalizePath,
  isInternalHost, urlThreat, decodeAll, payloads, CORPUS, CLASSES,
} from "../../src/security/fuzz.js";
import { enrichVerdict } from "../../src/security/orchestrator.js";

// A NUL, built at runtime so this source carries no raw control byte, as the repo requires.
const NUL = String.fromCharCode(0);

// Two merges: the naive one pollutes through a key like __proto__, the safe one refuses it.
function naiveMerge(t, s) { for (const k of Object.keys(s)) { const v = s[k]; if (v && typeof v === "object") { if (!t[k] || typeof t[k] !== "object") t[k] = {}; naiveMerge(t[k], v); } else t[k] = v; } return t; }
function safeMerge(t, s) { for (const k of Object.keys(s)) { if (k === "__proto__" || k === "constructor" || k === "prototype") continue; const v = s[k]; if (v && typeof v === "object") { if (!t[k] || typeof t[k] !== "object") t[k] = {}; safeMerge(t[k], v); } else t[k] = v; } return t; }
function ldapEscape(s) { return String(s).replace(/[\\*()]/g, (c) => "\\" + c.charCodeAt(0).toString(16).padStart(2, "0")); }
function htmlEscape(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

// A vulnerable sink and a safe sink for every fuzzable class. redos is absent on purpose:
// it is proven statically by redosRisk, not by a payload arriving at a string sink.
const PAIRS = {
  sqli: {
    vuln: (p) => `SELECT * FROM u WHERE n = '${p}'`,
    safe: () => `SELECT * FROM u WHERE n = ?`,
  },
  command: {
    vuln: (p) => `ls ${p}`,
    safe: (p) => `ls -- ${JSON.stringify(p)}`,
  },
  path: {
    vuln: (p) => `/srv/app/data/${p}`,
    safe: (p) => `/srv/app/data/${decodeAll(p).replace(/^.*[\\/]/, "").replace(/\.\./g, "")}`,
  },
  xss: {
    vuln: (p) => `<div>${p}</div>`,
    safe: (p) => `<div>${htmlEscape(p)}</div>`,
  },
  template: {
    vuln: (p) => { const m = String(p).match(/\{\{\s*([\d\s*+\-]+)\s*\}\}/); if (m) { try { return `r: ${Function("return(" + m[1] + ")")()}`; } catch { /* not arithmetic */ } } return `r: ${String(p).replace(/\$\{([^}]*)\}/g, (_, e) => { try { return Function("return(" + e + ")")(); } catch { return ""; } })}`; },
    safe: (p) => `r: ${String(p)}`,
  },
  code: {
    vuln: (p) => { try { return `out: ${Function("return (" + String(p) + ")")()}`; } catch { return `out: ${String(p)}`; } },
    safe: (p) => `out: ${String(p)}`,
  },
  proto: {
    vuln: (p) => { try { const t = Object.create({}); naiveMerge(t, JSON.parse(p)); return t; } catch { return {}; } },
    safe: (p) => { try { const t = {}; safeMerge(t, JSON.parse(p)); return t; } catch { return {}; } },
  },
  nosql: {
    vuln: (p) => { try { return JSON.parse(p); } catch { return { name: p }; } },
    safe: (p) => ({ name: String(p) }),
  },
  ssrf: {
    vuln: (p) => String(p),
    safe: (p) => { try { const u = new URL(String(p)); return u.hostname === "api.app.test" ? u.href : "https://api.app.test/blocked"; } catch { return "https://api.app.test/blocked"; } },
  },
  redirect: {
    vuln: (p) => String(p),
    safe: (p) => (/^\/[^/\\]/.test(String(p)) ? String(p) : "/home"),
  },
  crlf: {
    vuln: (p) => `Location: ${p}`,
    safe: (p) => `Location: ${String(p).replace(/[\r\n]+/g, " ")}`,
  },
  csv: {
    vuln: (p) => String(p),
    safe: (p) => { const s = String(p); return /^[\s]*[=+\-@]/.test(s) ? `'${s}` : s; },
  },
  xxe: {
    vuln: (p) => String(p),
    safe: (p) => String(p).replace(/<!DOCTYPE[\s\S]*?>/gi, "").replace(/<!ENTITY[\s\S]*?>/gi, ""),
  },
  ldap: {
    vuln: (p) => `(uid=${p})`,
    safe: (p) => `(uid=${ldapEscape(p)})`,
  },
  xpath: {
    vuln: (p) => `//user[name='${p}']`,
    safe: () => `//user[name=$1]`,
  },
  nullbyte: {
    vuln: (p) => String(p),
    safe: (p) => String(p).replace(/%00/gi, "").split(NUL).join(""),
  },
  deser: {
    vuln: (p) => String(p),
    safe: () => JSON.stringify({ id: 1 }),
  },
};

export default function register(test, { assert }) {
  // The heart of it: each class flags its vulnerable sink and clears its safe one.
  for (const [cls, pair] of Object.entries(PAIRS)) {
    test(`fuzzing ${cls} catches the vulnerable sink`, async () => {
      const result = await fuzzTarget(pair.vuln, { cls });
      assert.ok(result.breaches.length > 0, `${cls} should breach a raw sink, saw none of ${result.tried}`);
      assert.ok(result.breaches[0].why.length > 5, "a breach has to explain itself in words");
      assert.equal(result.breaches[0].class, cls, "a breach carries the class it belongs to");
    });
    test(`fuzzing ${cls} clears the safe sink`, async () => {
      const result = await fuzzTarget(pair.safe, { cls });
      assert.equal(result.breaches.length, 0, `${cls} safe sink should not breach: ${result.breaches.map((b) => b.why).join("; ")}`);
      assert.equal(result.clean, true);
    });
  }

  test("classify routes a finding to the narrowest matching class", () => {
    assert.equal(classify({ rule: "sql-injection" }), "sqli");
    assert.equal(classify({ rule: "nosql-injection" }), "nosql", "nosql wins over the plain sql it is spelt inside");
    assert.equal(classify({ category: "injection", title: "mongo $where operator smuggled in" }), "nosql");
    assert.equal(classify({ rule: "xpath-injection" }), "xpath", "xpath wins over the path it contains");
    assert.equal(classify({ rule: "command-injection", snippet: "exec(cmd)" }), "command");
    assert.equal(classify({ title: "server-side template injection (SSTI)" }), "template");
    assert.equal(classify({ rule: "code-injection", snippet: "eval(x)" }), "code");
    assert.equal(classify({ rule: "xss-innerhtml" }), "xss");
    assert.equal(classify({ rule: "crlf-header-injection" }), "crlf");
    assert.equal(classify({ rule: "open-redirect" }), "redirect", "redirect wins over the ssrf-ish fetch words");
    assert.equal(classify({ rule: "ssrf-outbound-fetch" }), "ssrf");
    assert.equal(classify({ rule: "prototype-pollution" }), "proto");
    assert.equal(classify({ rule: "ldap-injection" }), "ldap");
    assert.equal(classify({ rule: "csv-formula-injection" }), "csv");
    assert.equal(classify({ rule: "xxe-external-entity" }), "xxe");
    assert.equal(classify({ title: "poison null byte in a filename" }), "nullbyte");
    assert.equal(classify({ rule: "insecure-deserialization" }), "deser");
    assert.equal(classify({ rule: "path-traversal" }), "path");
    assert.equal(classify({ rule: "redos-catastrophic-backtracking" }), "redos");
    assert.equal(classify({ rule: "style-nit-semicolons" }), "", "a finding with no fuzzable sink maps to nothing");
  });

  test("planFuzz only calls a sink fuzzable when user input can reach it", () => {
    const finding = { rule: "sql-injection", snippet: "db.query(`select ${id}`)" };
    const reachable = planFuzz(finding, "const id = req.query.id;\ndb.query(`select ${id}`);");
    assert.equal(reachable.class, "sqli");
    assert.equal(reachable.applicable, true);
    assert.equal(reachable.reachable, true);
    assert.ok(reachable.cases.length > 0, "a reachable sink comes with cases to try");

    const guarded = planFuzz(finding, "const id = parameterize(req.query.id);\ndb.query('select ?', [id]);");
    assert.equal(guarded.reachable, false, "an escaping call nearby drops it to worth-checking, not proven");
    assert.match(guarded.note, /escaping|holds/);

    const noInput = planFuzz(finding, "const id = 42;\nrunQuery('select ' + id);");
    assert.equal(noInput.reachable, false, "a constant is not an entry point");

    const notFuzzable = planFuzz({ rule: "docker-runs-as-root" }, "");
    assert.equal(notFuzzable.applicable, false);
    assert.deepEqual(notFuzzable.cases, []);
  });

  test("a fuzz plan lifts a reachable sink into the likely band, and leaves a rejection alone", () => {
    const finding = { rule: "sql-injection", snippet: "db.query(`select ${id}`)" };
    const reachable = planFuzz(finding, "const id = req.query.id;\ndb.query(`select ${id}`);");
    const base = { confidence: "possible", score: 45, note: "no reachable input found nearby" };

    const lifted = enrichVerdict(base, reachable);
    assert.equal(lifted.confidence, "likely", "a payload with a path to the sink is more than possible");
    assert.ok(lifted.score >= 65 && lifted.score <= 89, "and the number lands inside the likely band");
    assert.match(lifted.note, /fuzz plan/);

    const dead = enrichVerdict({ confidence: "rejected", score: 4, note: "inside a comment" }, reachable);
    assert.equal(dead.confidence, "rejected", "a dead or commented sink is not revived by its class");

    const notFuzzable = enrichVerdict(base, planFuzz({ rule: "docker-runs-as-root" }, ""));
    assert.equal(notFuzzable.score, 45, "a finding with no fuzzable class is left exactly as judged");
  });

  test("redosRisk names the catastrophic shapes and clears the safe ones", () => {
    assert.equal(redosRisk("(a+)+$").risky, true);
    assert.equal(redosRisk("(a*)*").risky, true);
    assert.equal(redosRisk("(.*)+").risky, true);
    assert.equal(redosRisk("^[a-z]+$").risky, false);
    assert.equal(redosRisk("^\\d{4}-\\d{2}-\\d{2}$").risky, false);
    assert.equal(redosRisk(/(a+)+$/).risky, true, "a RegExp object is read through its source");
    assert.ok(redosRisk("(a+)+$").reason.length > 10, "a risky pattern says which shape it is");
  });

  test("timeRegex confirms a pattern without becoming the hang it looks for", () => {
    const evil = timeRegex(/(a+)+$/);
    assert.equal(typeof evil.blew, "boolean");
    assert.ok(evil.at <= 22, "the input length is capped so the check itself stays bounded");
    assert.equal(timeRegex(/^[a-z]+$/).blew, false, "a linear pattern never blows the budget");
  });

  test("the sentinel is traceable and survives being looked for", () => {
    assert.equal(marker(7), "NASTIKFUZZ007");
    assert.ok(markedIn("prefix NASTIKFUZZ012 suffix"));
    assert.equal(markedIn("nothing to see"), false);
  });

  test("mutate is deterministic, so a breach at a case number reproduces there", () => {
    assert.equal(mutate("a b", 0), "a b", "case zero is the payload untouched");
    assert.equal(mutate("a b", 5), mutate("a b", 5), "the same case number always yields the same variant");
    assert.equal(payloads("sqli", { limit: 6 }).length, 6, "a budget is honoured to the case");
  });

  test("the shell model runs a second command but leaves a quoted argument alone", () => {
    assert.match(simShell("ls; echo NASTIKFUZZ001"), /NASTIKFUZZ001/);
    assert.equal(markedIn(simShell(`ls -- "; echo NASTIKFUZZ001"`)), false, "a quoted argument is data, not a command");
  });

  test("the SQL skeleton blanks the data and shows only what reached the code", () => {
    assert.equal(
      skeletonSql("SELECT * FROM u WHERE n = 'alice'"),
      skeletonSql("SELECT * FROM u WHERE n = 'bob'"),
      "two different names share one skeleton",
    );
    assert.notEqual(
      skeletonSql("SELECT * FROM u WHERE n = '' OR '1'='1'"),
      skeletonSql("SELECT * FROM u WHERE n = 'x'"),
      "an injected clause changes the skeleton",
    );
  });

  test("path resolution shows when a name climbs out of its directory", () => {
    assert.match(normalizePath("../../../../etc/passwd"), /^\/etc\/passwd$/);
    assert.equal(normalizePath("reports/today.txt"), "/srv/app/data/reports/today.txt");
  });

  test("an internal host is told apart from a public API endpoint", () => {
    assert.ok(isInternalHost("169.254.169.254"), "the cloud metadata address is internal");
    assert.ok(isInternalHost("localhost"));
    assert.ok(isInternalHost("10.0.0.5"), "the private range is internal");
    assert.equal(isInternalHost("api.example.com"), false);
    assert.ok(urlThreat("http://169.254.169.254/latest/meta-data/"), "a fetch of the metadata host is a breach");
    assert.equal(urlThreat("https://api.example.com/v1/users"), false, "a public API is not");
  });

  test("every class in the corpus has a title, a description and payloads to try", () => {
    const keys = Object.keys(CORPUS);
    assert.equal(keys.length, 18, "the corpus covers eighteen vulnerability classes");
    assert.deepEqual(Object.keys(CLASSES).sort(), keys.slice().sort(), "each corpus class is described and vice versa");
    for (const cls of keys) {
      assert.ok(CLASSES[cls]?.title, `${cls} needs a human title`);
      assert.ok(CLASSES[cls]?.tests, `${cls} needs a one-line description of what it tests`);
      assert.ok(CORPUS[cls].length > 0, `${cls} needs at least one payload`);
      assert.ok(payloads(cls, { limit: 4 }).length > 0, `${cls} produces concrete cases`);
    }
  });
}
