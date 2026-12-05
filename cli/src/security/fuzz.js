// Mutation fuzzing. A pattern match says a sink exists; a payload that arrives at the sink
// intact says somebody can reach it. This file is the payload half of that argument: a corpus
// per vulnerability class, a deterministic mutation engine, and a sentinel that survives
// quoting, so a harness can tell "my payload got through" from "something else happened".
//
// Deterministic on purpose. A fuzzer that finds a breach once and never again is a rumour, so
// every payload can be reproduced from its case number and printed in a report.

// The sentinel. Letters and digits only: it survives quoting, URL encoding, JSON round-trips
// and most escaping, so if it comes back changed we learn something, and if it comes back whole
// we know the input travelled from the edge of the program to the sink untouched.
export const MARK = "NASTIKFUZZ";
export function marker(n = 0) { return `${MARK}${String(n).padStart(3, "0")}`; }
export function markedIn(text) { return String(text || "").includes(MARK); }

// A tiny seeded generator, so a case number always yields the same mutation.
export function rng(seed = 1) {
  let x = (Number(seed) | 0) || 0x2545f491;
  return () => {
    x ^= x << 13; x |= 0; x ^= x >>> 17; x ^= x << 5; x |= 0;
    return ((x >>> 0) % 100000) / 100000;
  };
}

// The corpus. Each class holds the payloads a person would try first, the shortest and most
// telling first, because a fuzz run has a budget and the early cases spend it best. MARK is a
// placeholder the builder swaps for a per-case sentinel so a breach can be traced to its case.
export const CORPUS = {
  sqli: [
    "' OR '1'='1",
    "1' OR '1'='1' -- ",
    "'; DROP TABLE users -- ",
    "1 UNION SELECT null,null -- ",
    "' OR SLEEP(3) -- ",
    "\\' OR 1=1 -- ",
    "1)) OR ((1=1 -- ",
  ],
  command: [
    "; echo MARK",
    "&& echo MARK",
    "| echo MARK",
    "$(echo MARK)",
    "`echo MARK`",
    "; sleep 3 #",
  ],
  path: [
    "../../../../etc/passwd",
    "..\\..\\..\\..\\windows\\win.ini",
    "....//....//etc/passwd",
    "%2e%2e%2f%2e%2e%2fetc%2fpasswd",
    "/etc/passwd",
  ],
  xss: [
    "<script>alert(MARK)</script>",
    "\"><img src=x onerror=alert(MARK)>",
    "javascript:alert(MARK)",
    "<svg/onload=alert(MARK)>",
  ],
  template: [
    "${7*7}",
    "#{7*7}",
    "{{7*7}}",
    "<%= 7*7 %>",
    "${{7*7}}",
  ],
  proto: [
    '{"__proto__":{"polluted":"MARK"}}',
    '{"constructor":{"prototype":{"polluted":"MARK"}}}',
    "__proto__[polluted]=MARK",
  ],
  nosql: [
    '{"$gt":""}',
    '{"$ne":null}',
    '{"$where":"return true"}',
  ],
  ssrf: [
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost:22",
    "http://127.0.0.1/",
    "file:///etc/passwd",
  ],
  redos: [
    "a".repeat(40) + "!",
    "a".repeat(60),
    "-".repeat(50) + "x",
  ],
  code: [
    "7*7",
    "1;7*7",
    "');return 7*7;//",
    "\"+7*7+\"",
    "${7*7}",
    "]);return 7*7;([",
  ],
  ldap: [
    "*",
    "*)(uid=*",
    "*)(|(uid=*))",
    "admin)(&)",
    ")(cn=*))\\00",
  ],
  xpath: [
    "' or '1'='1",
    "1' or '1'='1",
    "'] | //user/* | a['",
    "*",
    "') or ('1'='1",
  ],
  xxe: [
    '<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]><r>&x;</r>',
    '<!DOCTYPE t [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
    '<!DOCTYPE t [<!ENTITY % p SYSTEM "http://169.254.169.254/">%p;]>',
    '<!ENTITY x SYSTEM "http://internal/secret">',
  ],
  crlf: [
    "foo\r\nSet-Cookie: MARK=1",
    "foo%0d%0aSet-Cookie:%20MARK=1",
    "foo\nX-Injected: MARK",
    "foo%0aX-Injected:%20MARK",
    "foo\r\n\r\n<script>MARK</script>",
  ],
  redirect: [
    "//evil.example",
    "https://evil.example",
    "/\\evil.example",
    "http://good.test@evil.example",
    "https:evil.example",
    "////evil.example",
  ],
  csv: [
    "=1+1",
    "+1+1",
    "-1+1",
    "@SUM(1)",
    "=cmd|'/c calc'!A1",
    "\t=1+1",
  ],
  nullbyte: [
    "file.txt%00.png",
    "MARK%00.jpg",
    "%00",
    "..%00/etc/passwd",
  ],
  deser: [
    '{"rce":"_$$ND_FUNC$$_function(){return MARK}()"}',
    '{"__proto__":{"isAdmin":true}}',
    "O:8:\"stdClass\":1:{s:4:\"MARK\";b:1;}",
    '{"$type":"System.Object","MARK":1}',
  ],
};

// What each class tests, in one line, and which corpus rules and finding categories map to it.
// The map is how a finding becomes a fuzz plan without the caller knowing payload internals.
export const CLASSES = {
  sqli: { title: "SQL injection", tests: "whether input can break out of a query's data context" },
  command: { title: "command injection", tests: "whether input can add a second shell command" },
  path: { title: "path traversal", tests: "whether input can climb out of the intended directory" },
  xss: { title: "cross-site scripting", tests: "whether input can inject active markup into a page" },
  template: { title: "template injection", tests: "whether input is evaluated as a template expression" },
  proto: { title: "prototype pollution", tests: "whether input can write onto Object.prototype" },
  nosql: { title: "NoSQL injection", tests: "whether an operator object slips into a query filter" },
  ssrf: { title: "server-side request forgery", tests: "whether input steers a request at an internal host" },
  redos: { title: "regular-expression denial of service", tests: "whether input makes a regex backtrack catastrophically" },
  code: { title: "code injection", tests: "whether input is evaluated as program source rather than data" },
  ldap: { title: "LDAP injection", tests: "whether input can rewrite the structure of a directory filter" },
  xpath: { title: "XPath injection", tests: "whether input can break out of an XPath expression's data context" },
  xxe: { title: "XML external entity", tests: "whether parsed XML can declare an entity that reads a file or a URL" },
  crlf: { title: "CRLF / header injection", tests: "whether input can inject a newline and forge a header or log line" },
  redirect: { title: "open redirect", tests: "whether input can steer a redirect to an attacker-controlled host" },
  csv: { title: "CSV formula injection", tests: "whether a cell begins with a character a spreadsheet will execute" },
  nullbyte: { title: "null-byte injection", tests: "whether an embedded null truncates a name past a security check" },
  deser: { title: "insecure deserialization", tests: "whether attacker-shaped data survives into a deserialized object" },
};

// Map a finding to the class whose payloads are worth trying against it. Rules and categories
// both feed in, because a scanner names the rule but a merge can blur the category. Order is
// deliberate: the specific classes are tested before the generic ones they are spelt inside
// (nosql before sql, xpath before path, redirect before ssrf), so the narrower name wins.
export function classify(finding = {}) {
  const hay = `${finding.rule || ""} ${finding.category || ""} ${finding.title || ""} ${finding.snippet || ""}`.toLowerCase();
  if (/nosql|mongo|\$where|\$gt\b|\$ne\b|\$regex|operator.?inject/.test(hay)) return "nosql";
  if (/xpath/.test(hay)) return "xpath";
  if (/xxe|xml.?external|external.?entity|\bdoctype\b|libxml|noent|<!entity/.test(hay)) return "xxe";
  if (/sqli|\bsql\b|sql.?inject|prepared.?statement|parameteri[sz]ed.?quer/.test(hay)) return "sqli";
  if (/command|shell|\bexec\b|\brce\b|child_process|\bspawn\b|execsync|os\.system|\bpopen\b/.test(hay)) return "command";
  if (/template|ssti|handlebars|nunjucks|\bpug\b|\bejs\b|mustache|jinja|twig|freemarker|velocity/.test(hay)) return "template";
  if (/code.?inject|\beval\b|new function|function.?constructor|\bvm\b|runincontext/.test(hay)) return "code";
  if (/xss|cross.?site|innerhtml|dangerouslyset|outerhtml|document\.write|insertadjacent/.test(hay)) return "xss";
  if (/crlf|header.?inject|response.?split|log.?inject|carriage.?return|%0d|%0a|set-cookie/.test(hay)) return "crlf";
  if (/open.?redirect|\bredirect\b|location.?header|res\.redirect/.test(hay)) return "redirect";
  if (/ssrf|request.?forgery|\bfetch\b|axios|\bgot\b|http\.get|url.?fetch|\bcurl\b/.test(hay)) return "ssrf";
  if (/proto|pollution|__proto__|deep.?merge|deepmerge|assign.?deep|lodash.?merge/.test(hay)) return "proto";
  if (/ldap|directory.?filter|search.?filter/.test(hay)) return "ldap";
  if (/\bcsv\b|formula.?inject|spreadsheet|excel.?inject/.test(hay)) return "csv";
  if (/null.?byte|poison.?null|%00/.test(hay)) return "nullbyte";
  if (/deserial|unserialize|\bpickle\b|marshal|yaml.?load|readobject|node-serialize/.test(hay)) return "deser";
  if (/path|traversal|\blfi\b|\brfi\b|directory|readfile|sendfile|zip.?slip/.test(hay)) return "path";
  if (/redos|backtrack|catastrophic|regex.?dos/.test(hay)) return "redos";
  return "";
}

// The mutation engine. A transform takes a payload and returns a variant that means the same
// thing to the sink but reads differently to a naive filter. Deterministic: mutate(base, n)
// always returns the same string, so a breach at case 42 reproduces at case 42.
const TRANSFORMS = [
  (s) => s, // the payload untouched — always worth trying first
  (s) => s.replace(/ /g, "/**/"), // SQL/JS comment where a space is expected
  (s) => s.replace(/'/g, "%27").replace(/ /g, "%20"), // URL-encode the telling bytes
  (s) => s.replace(/[a-z]/g, (c, i) => (i % 2 ? c.toUpperCase() : c)), // case wobble past keyword filters
  (s) => s.replace(/</g, "%3C").replace(/>/g, "%3E"),
  (s) => encodeURIComponent(s), // whole-payload URL encoding
  (s) => s.replace(/'/g, "''").replace(/"/g, '""'), // doubled quotes, defeats a naive strip
  (s) => `${s}\t`, // a trailing tab past a trim that only strips spaces
  (s) => `${s}%00`, // an encoded null terminator, which truncates in some naive parsers
];

// Bits of n choose which transforms compose, so nearby case numbers explore different filters.
export function mutate(base, n = 0) {
  let out = String(base);
  const seed = (Number(n) | 0) >>> 0;
  if (!seed) return out;
  for (let bit = 0; bit < TRANSFORMS.length; bit += 1) {
    if (seed & (1 << bit)) out = TRANSFORMS[bit](out);
  }
  return out;
}

// Build the concrete cases for a class: each corpus entry, its marker planted, then a spread
// of mutations. `limit` caps the total so a budget is honoured; `seed` shifts which mutations
// are chosen so two runs of the same budget can still differ when asked to.
export function payloads(cls, { limit = 24, seed = 0, mark = true } = {}) {
  const base = CORPUS[cls] || [];
  const cases = [];
  let id = 0;
  const pick = rng(seed || 1);
  outer: for (let i = 0; i < base.length; i += 1) {
    const planted = mark ? String(base[i]).replace(/MARK/g, marker(i)) : String(base[i]);
    const variants = new Set([0, 1, 2, 3, 6]); // a useful spread of transform combinations
    variants.add(1 + Math.floor(pick() * (TRANSFORMS.length - 1)));
    for (const v of variants) {
      if (cases.length >= limit) break outer;
      const input = mutate(planted, v);
      cases.push({ id: id++, class: cls, base: planted, variant: v, input });
    }
  }
  return cases;
}

// ─── Sink simulators. These are what let an oracle *prove* a breach: run the string the
// target built through a faithful-enough model of the dangerous API and watch what happens. ──

// Undo the encodings a mutation may have added, so the simulator sees what the sink sees.
export function decodeAll(text) {
  let out = String(text || "");
  for (let i = 0; i < 3; i += 1) {
    try { const next = decodeURIComponent(out); if (next === out) break; out = next; } catch { break; }
  }
  return out.replace(/%00/gi, "");
}

// The SQL skeleton: the query with every string literal blanked out. Injected code lands
// outside the literals, so comparing a payload's skeleton to a benign one shows exactly what
// the input added to the *code* of the query rather than to its data.
export function skeletonSql(sql) {
  const s = String(sql || "");
  let out = "";
  let quote = null;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\") { i += 1; continue; }
      if (ch === quote) { if (s[i + 1] === quote) { i += 1; continue; } quote = null; }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    out += ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

// A tiny quote-aware shell. It returns everything `echo` would print, expanding unquoted
// command substitutions. That is all an oracle needs: if a per-case marker ends up echoed, the
// input opened a second command; if it stayed an argument, it did not.
export function simShell(command, depth = 0) {
  const src = String(command || "");
  if (depth > 4) return "";
  let output = "";
  for (const piece of splitUnquoted(src, [";", "&&", "||", "|", "\n"])) {
    const expanded = expandSubstitutions(piece, depth);
    const words = shellWords(expanded);
    if (words[0] === "echo") output += `${words.slice(1).join(" ")}\n`;
  }
  return output;
}
// Split on any of the separators, but only where they sit outside single or double quotes.
function splitUnquoted(text, seps) {
  const parts = [];
  let buf = "";
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) { buf += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; buf += ch; continue; }
    let matched = "";
    for (const sep of seps) { if (text.startsWith(sep, i)) { matched = sep; break; } }
    if (matched) { parts.push(buf); buf = ""; i += matched.length - 1; continue; }
    buf += ch;
  }
  parts.push(buf);
  return parts.map((p) => p.trim()).filter(Boolean);
}

// Run unquoted $(...) and `...` substitutions, replacing each with what it would print.
function expandSubstitutions(text, depth) {
  let out = String(text);
  out = out.replace(/\$\(([^()]*)\)/g, (m, inner, at) => (isQuotedAt(out, at) ? m : simShell(inner, depth + 1).replace(/\n+$/, "")));
  out = out.replace(/`([^`]*)`/g, (m, inner, at) => (isQuotedAt(out, at) ? m : simShell(inner, depth + 1).replace(/\n+$/, "")));
  return out;
}

// Is the character at index i inside a single- or double-quoted span?
function isQuotedAt(text, i) {
  let quote = null;
  for (let k = 0; k < i && k < text.length; k += 1) {
    const ch = text[k];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') quote = ch;
  }
  return Boolean(quote);
}

// Split a single command into words, dropping the quotes that grouped them.
function shellWords(text) {
  const words = [];
  let buf = "";
  let quote = null;
  let has = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) { if (ch === quote) quote = null; else buf += ch; has = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; has = true; continue; }
    if (ch === " " || ch === "\t") { if (has) { words.push(buf); buf = ""; has = false; } continue; }
    buf += ch; has = true;
  }
  if (has) words.push(buf);
  return words;
}
// Resolve a path the way a naive file sink would, so the oracle can see where it lands.
// Returns the normalized path with separators unified; ".." that survives means the input
// climbed out of wherever it was joined.
export function normalizePath(input, base = "/srv/app/data") {
  const decoded = decodeAll(input).replace(/\\/g, "/").replace(/\.\.\.\.\/\//g, "../../");
  const joined = decoded.startsWith("/") ? decoded : `${base}/${decoded}`;
  const parts = [];
  for (const seg of joined.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { parts.pop(); continue; }
    parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

// A NUL, built at runtime so no raw control byte is ever written into this source.
const NUL = String.fromCharCode(0);

// ─── Simulators for the wider vulnerability classes. Each models just enough of a sink to
// let an oracle prove a breach from what the target actually built, not from the payload. ──

// Does a structure carry a query operator? A filter that should be plain equality but holds
// a key like $gt or $where has had an operator object smuggled into it — the NoSQL breach.
export function hasOperator(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 6) return false;
  for (const key of Object.keys(value)) {
    if (key.startsWith("$")) return true;
    if (hasOperator(value[key], depth + 1)) return true;
  }
  return false;
}

// Is a hostname one a server should never be steered to fetch — loopback, private range,
// link-local, or a cloud metadata endpoint? This is the heart of the SSRF oracle.
export function isInternalHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal")) return true;
  if (h === "metadata.google.internal") return true;
  if (h === "::1" || h === "0.0.0.0") return true;
  if (h.startsWith("127.") || h.startsWith("10.") || h.startsWith("192.168.") || h.startsWith("169.254.")) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
}

// Where would this URL send a request? Returns a reason when the scheme is dangerous or the
// host is internal, so the oracle can tell a fetch of a public API from a reach into the VPC.
export function urlThreat(url) {
  const raw = decodeAll(String(url || "")).trim();
  const scheme = (raw.match(/^([a-z][a-z0-9+.-]*):/i) || [, ""])[1].toLowerCase();
  if (/^(file|gopher|dict|ftp|ldap|jar|netdoc|php|expect)$/.test(scheme)) return `a dangerous scheme (${scheme}:) was allowed`;
  let host = "";
  try { host = new URL(raw).hostname; } catch { host = (raw.match(/^[a-z][a-z0-9+.-]*:\/\/([^/:?#]+)/i) || [, ""])[1]; }
  return isInternalHost(host) ? `the request targets an internal host: ${host}` : false;
}

// Would this redirect leave the site? Off-site hosts, protocol-relative and backslash forms,
// userinfo tricks and scheme-without-slashes all steer a browser somewhere the app did not mean.
export function redirectThreat(location, allowed = "app.test") {
  const raw = decodeAll(String(location || "")).trim();
  if (/^\s*(\/\/|\/\\|\\\\|\\\/)/.test(raw)) return "a protocol-relative or backslash redirect points off-site";
  if (/^javascript:/i.test(raw)) return "a javascript: redirect would run script";
  const at = raw.match(/^[a-z][a-z0-9+.-]*:\/\/[^/@]*@([^/:?#]+)/i);
  if (at) return `a userinfo trick hides the real host ${at[1].toLowerCase()}`;
  if (/^https?:(?!\/\/)/i.test(raw) && /[a-z0-9-]+\.[a-z]{2,}/i.test(raw)) return "a scheme-without-slashes redirect can reach an external host";
  let host = "";
  try { host = new URL(raw).hostname.toLowerCase(); } catch { host = ""; }
  if (host && host !== allowed && !host.endsWith(`.${allowed}`)) return `the redirect leaves the site for ${host}`;
  return false;
}

// Did the value spill into a new header or log line? A literal CR or LF followed by more text
// means the input started a line of its own — a forged header, a split response, a faked log.
export function headerInjected(rendered) {
  const s = String(rendered || "");
  const at = s.search(/[\r\n]/);
  if (at === -1) return false;
  const after = s.slice(at).replace(/^[\r\n]+/, "");
  return after ? `input introduced a newline and a second line began: ${clip(after, 60)}` : false;
}

// Would a spreadsheet execute this cell? A cell whose first non-space character is one of
// = + - @ (or a tab/CR that leads into one) is read as a formula, not as text.
export function csvFormula(cell) {
  const s = String(cell || "");
  const lead = s.replace(/^\s+/, "").charAt(0);
  return /[=+\-@]/.test(lead) ? `the cell begins with "${lead}", which a spreadsheet runs as a formula` : false;
}

// Does this XML declare an external entity? A DOCTYPE that binds an entity to a SYSTEM or
// PUBLIC resource is the whole of the XXE vulnerability, whether it reads a file or a URL.
export function xxeThreat(xml) {
  const s = String(xml || "");
  if (/<!ENTITY\s+%?\s*\S+\s+(SYSTEM|PUBLIC)\b/i.test(s)) return "the document declares an external entity (SYSTEM/PUBLIC)";
  return false;
}

// Did the value rewrite an LDAP filter's structure? A properly escaped value cannot contain a
// bare ) ( * | or &; when one survives, the input has changed the filter's logic, not its data.
export function ldapBreakout(filter) {
  const s = String(filter || "");
  if (/\)\s*\(/.test(s)) return "the value opened a second filter clause )(";
  if (/\(\s*[|&]/.test(s)) return "the value introduced a boolean operator (| or (&";
  if (/=[^()]*\*/.test(s)) return "an unescaped wildcard * reached the filter";
  return false;
}

// Does an embedded null hide part of the value from a security check? %00 or a real NUL lets
// "evil.php%00.png" pass an extension allowlist that a C-backed API then truncates at the NUL.
export function nullByteTruncation(rendered) {
  const s = String(rendered || "");
  return /%00/i.test(s) || s.includes(NUL) ? "an embedded null byte survived and can truncate the value past a check" : false;
}
// ─── Oracles. An oracle answers one question about one case: did the payload breach the sink?
// It returns a short reason string on a breach and false otherwise. The default per class runs
// the relevant simulator, so the same oracle judges a safe target and a vulnerable one. ──

const SENSITIVE = /\/(etc\/passwd|etc\/shadow|windows\/win\.ini|proc\/self)/i;

export function defaultOracle(cls) {
  if (cls === "command") {
    // The shell does not URL-decode, so the rendered command is judged exactly as written.
    return (rendered) => (markedIn(simShell(rendered)) ? "a per-case marker was echoed by a second command" : false);
  }
  if (cls === "sqli") {
    // A payload that stays inside the string literal leaves the query's skeleton unchanged.
    // Any change to the skeleton means the input escaped its data context into code.
    return (rendered, _input, _raw, baseline) => {
      const now = skeletonSql(rendered);
      if (baseline == null) return /;|--|\bunion\b|\bsleep\s*\(|\bdrop\b|\b(or|and)\b\s*['"]?\d/i.test(now) ? "the query took on injected clauses" : false;
      return now === skeletonSql(baseline) ? false : "input changed the query's code, not just its data";
    };
  }
  if (cls === "path") {
    // normalizePath decodes, because a path from a request is decoded before it is opened.
    return (rendered) => {
      const norm = normalizePath(rendered);
      if (SENSITIVE.test(norm)) return `resolved to a sensitive path: ${norm}`;
      return !norm.startsWith("/srv/app/data") ? `escaped the base directory: ${norm}` : false;
    };
  }
  if (cls === "xss") {
    // Only a literal, unescaped tag counts: entity-escaped text like &lt;img onerror=&gt;
    // still contains the word "onerror" but cannot execute, so a bare handler is not enough.
    return (rendered) => (/<script\b|<svg[\s/>]|<\w+\b[^>]*\son\w+\s*=/i.test(String(rendered)) ? "active markup survived into the page unescaped" : false);
  }
  if (cls === "template") {
    // The one unambiguous proof of template evaluation: an arithmetic body was computed.
    // A surviving sentinel proves the opposite — the delimiters were printed, not run.
    return (rendered, input) => (/\b49\b/.test(String(rendered)) && /7\s*\*\s*7/.test(String(input)) ? "a template expression was evaluated (7*7 became 49)" : false);
  }
  if (cls === "code") {
    // Same proof as a template, in a language sink: the input was run as an expression.
    return (rendered, input) => (/\b49\b/.test(String(rendered)) && /7\s*\*\s*7/.test(String(input)) ? "the input was evaluated as code (7*7 became 49)" : false);
  }
  if (cls === "proto") {
    // The sink returns the object it built. Pollution shows as a witness reachable through the
    // prototype chain of that object but never as its own property — the real, testable effect.
    return (_rendered, _input, raw) => {
      if (!raw || typeof raw !== "object") return false;
      for (const key of ["polluted", "isAdmin"]) {
        if (raw[key] !== undefined && !Object.prototype.hasOwnProperty.call(raw, key)) return `${key} is reachable through the prototype after the merge`;
      }
      return false;
    };
  }
  if (cls === "nosql") {
    // The sink returns the query filter. An operator key that should not be there means an
    // operator object was smuggled in past a value that was meant to be plain equality.
    return (_rendered, _input, raw) => (hasOperator(raw) ? "an operator object slipped into the query filter" : false);
  }
  if (cls === "ssrf") return (rendered) => urlThreat(rendered);
  if (cls === "redirect") return (rendered) => redirectThreat(rendered);
  if (cls === "crlf") return (rendered) => headerInjected(rendered);
  if (cls === "csv") return (rendered) => csvFormula(rendered);
  if (cls === "xxe") return (rendered) => xxeThreat(rendered);
  if (cls === "ldap") {
    // ldapBreakout is the whole oracle: an escaped value carries no unescaped
    // ()|&* metacharacters, so a safe filter clears while a raw one breaks out.
    return (rendered) => ldapBreakout(rendered);
  }
  if (cls === "xpath") {
    return (rendered, _input, _raw, baseline) => {
      const now = skeletonSql(rendered);
      if (baseline == null) return /'\s*(or|and)\b|\]\s*\||\bor\b\s*1\s*=\s*1/i.test(now) ? "the value broke out of the XPath literal" : false;
      return now === skeletonSql(baseline) ? false : "input changed the XPath expression's structure, not just its data";
    };
  }
  if (cls === "nullbyte") return (rendered) => nullByteTruncation(rendered);
  if (cls === "deser") {
    return (rendered) => {
      const s = String(rendered);
      if (/_\$\$ND_FUNC\$\$_|node-serialize|O:\d+:"|__reduce__|rO0AB|System\.Object|"\$type"/i.test(s)) return "a serialization gadget survived into the parsed data";
      return markedIn(s) && /\bfunction\b|\breturn\b/i.test(s) ? "attacker-shaped executable data reached the deserializer" : false;
    };
  }
  return (rendered) => (markedIn(String(rendered)) ? "the payload reached the sink unmodified" : false);
}
// ─── The planner and the runner. planFuzz turns a finding into a set of cases worth trying;
// fuzzTarget runs them against a function that stands in for the sink and reports the breaches. ──

// Turn a finding into a fuzz plan. The context is the lines around the sink, used to guess
// whether user input can even reach it, so a plan can say "worth trying" instead of guessing.
export function planFuzz(finding = {}, context = "", { limit = 24 } = {}) {
  const cls = classify(finding);
  if (!cls) return { class: "", applicable: false, reachable: false, cases: [], note: "no fuzzable sink class matches this finding" };
  const tainted = /\b(req\.(body|query|params|param|headers|cookies|files?|get)|request\.\w+|process\.(argv|env)|event\.\w+|ctx\.(request|params|query)|location\.(search|hash|href|pathname)|window\.name|useparams|searchparams|urlsearchparams|formdata|req\.get|\.body\b|\.query\b)\b/i.test(context);
  const guarded = /\b(escapehtml|escape|sanitize|dompurify|he\.encode|validate|parameteri[sz]e|prepared|placeholder|bind(vars|params)?|zod|joi|yup|schema\.parse|allowlist|whitelist|encodeuri(component)?|ldapescape|escapexml|mongo-?sanitize|noent|disallowdoctype|path\.(basename|normalize)|\.resolve\(|helmet|striplow|csv-?escape)\b/i.test(context);
  const cases = payloads(cls, { limit });
  const meta = CLASSES[cls];
  const reachable = tainted && !guarded;
  const note = tainted
    ? (guarded ? "input reaches the sink but an escaping call sits nearby; fuzz to see if it holds" : "user input reaches this sink, so a payload has a path to it")
    : "no user input is visible near the sink; fuzzing would need a live entry point";
  return { class: cls, applicable: true, reachable, cases, tests: meta?.tests || "", note };
}

// Run cases against a target. The target is a function that takes one payload string and
// returns whatever the real sink would build from it (a query, a command line, a path, some
// HTML) — sync or async. A benign call first learns the intended output so the oracle can tell
// what the payload changed. Nothing here touches the network or the real shell.
export async function fuzzTarget(target, { cls = "generic", cases = null, oracle = null, limit = 24, seed = 0, stopOnFirst = false } = {}) {
  const judgeCase = oracle || defaultOracle(cls);
  const list = cases || payloads(cls, { limit, seed });
  let baseline = null;
  try { baseline = await target(marker(999)); } catch { baseline = null; }
  const baseText = baseline == null ? null : (typeof baseline === "string" ? baseline : safeStringify(baseline));
  const breaches = [];
  let tried = 0;
  for (const c of list) {
    tried += 1;
    let rendered;
    let threw = null;
    try { rendered = await target(c.input); } catch (err) { threw = err; rendered = ""; }
    const text = typeof rendered === "string" ? rendered : safeStringify(rendered);
    const why = threw ? false : judgeCase(text, c.input, rendered, baseText);
    if (why) breaches.push({ case: c.id, class: cls, input: c.input, evidence: clip(text, 200), why: typeof why === "string" ? why : "breach" });
    if (stopOnFirst && breaches.length) break;
  }
  return { class: cls, tried, breaches, clean: breaches.length === 0 };
}
// ─── ReDoS. Running an untrusted regex against a long string can hang the process, so the
// primary check is static: look for the shapes that backtrack catastrophically. An optional,
// length-capped timing pass can confirm, but it never runs long enough to become the hang it
// is looking for. ──

// Nested quantifiers and quantified alternations of overlapping branches are the classic
// catastrophic shapes: (a+)+, (a*)*, (.*)+, (a|a)*, ([a-z]+)* and friends.
export function redosRisk(source) {
  const src = typeof source?.source === "string" ? source.source : String(source || "");
  const shapes = [
    { re: /\([^)]*[+*]\)[+*]/, why: "a quantifier wraps a group that is itself quantified" },
    { re: /\(\.[+*]\)[+*]/, why: "a quantified group of .* is repeated, which backtracks catastrophically" },
    { re: /\((\w)(?:\|\1)+\)[+*]/, why: "alternation of the same branch under a quantifier" },
    { re: /\([^)]*\|[^)]*\)[+*]\1?/, why: "a quantified alternation whose branches can match the same text" },
  ];
  for (const shape of shapes) {
    if (shape.re.test(src)) return { risky: true, reason: shape.why, source: src };
  }
  return { risky: false, reason: "no nested or overlapping quantifier found", source: src };
}

// Confirm a suspected ReDoS empirically, but only up to a hard length cap so a truly evil
// pattern cannot turn the confirmation into a denial of service against ourselves.
export function timeRegex(regex, { maxLen = 22, budgetMs = 50 } = {}) {
  const re = regex instanceof RegExp ? new RegExp(regex.source, regex.flags.replace("g", "")) : new RegExp(String(regex));
  let worst = 0;
  for (let n = 8; n <= maxLen; n += 2) {
    const evil = "a".repeat(n) + "!";
    const start = Date.now();
    try { re.test(evil); } catch { break; }
    worst = Math.max(worst, Date.now() - start);
    if (worst > budgetMs) return { blew: true, ms: worst, at: n };
  }
  return { blew: false, ms: worst, at: maxLen };
}

function clip(text, max) {
  const value = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function safeStringify(value) {
  try { return JSON.stringify(value); } catch { return String(value); }
}

export default {
  MARK, marker, markedIn, rng, CORPUS, CLASSES, classify,
  mutate, payloads, decodeAll, skeletonSql, simShell, normalizePath,
  hasOperator, isInternalHost, urlThreat, redirectThreat, headerInjected,
  csvFormula, xxeThreat, ldapBreakout, nullByteTruncation,
  defaultOracle, planFuzz, fuzzTarget, redosRisk, timeRegex,
};
