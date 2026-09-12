// The agentic audit controller. Goal-driven, multi-step, adaptive.
// State flows between steps: inventory feeds scanning, scanning feeds verification.
// Each decision is logged as a visible trace entry.
import { FindingSet, createFinding } from "./findings.js";
import { PROBES, availableProbes, probeToolbox } from "./toolbox.js";
import { scanSecrets, scanPatterns, scanDeps, scanConfig } from "./scanners.js";
import { Scope, checkTls, checkHeaders, dnsEnum, discoverEndpoints } from "./recon.js";
import { planFuzz } from "./fuzz.js";
import { annotateRootCauses } from "./rootcause.js";
import { reviewFindings } from "./review.js";
import { traceProjectDataflow } from "./dataflow.js";
import { checkInvariants } from "./invariants.js";
import { annotateDependencyReachability } from "./dependency.js";
import { scanAstSecurity } from "./advanced.js";
import { scanAuthorization } from "./authorization.js";
import { scanCicd } from "./cicd.js";
import fs from "node:fs/promises";
import path from "node:path";

// A NUL byte means the file is binary. Written as an escape so no control byte
// ever lands in this source file.
const NUL = String.fromCharCode(0);
function hasNulByte(text) { return text.includes(NUL); }

export class AuditState {
  constructor() {
    this.signals = new Set();
    this.done = new Set();
    this.findings = new FindingSet();
    this.trace = [];
    this.files = [];
    this.manifests = [];
    this.routes = [];
    this.hosts = [];
    this.endpoints = [];
    this.budget = 20;
    this.errors = [];
    this.retries = 0;
    // Whether anything read the code, and what it said. Null until the review pass runs, and the
    // report treats null as "nobody read this" rather than as "nothing was wrong".
    this.review = null;
    this.deep = false;
    this.scope = new Scope();
    this.loadedFiles = new Map();
  }
  addSignal(s) { this.signals.add(s); }
  log(entry) { this.trace.push({ ts: Date.now(), ...entry }); }
}

export class AuditController {
  constructor({ workspace, config = {}, onStep, onFinding, onError, ask = null, model = "" }) {
    this.ws = workspace;
    this.config = config;
    this.onStep = onStep || (() => {});
    this.onFinding = onFinding || (() => {});
    this.onError = onError || (() => {});
    // The one way this file talks to a model: a function taking `{ system, user, signal }` and
    // returning text. Not a provider, not an agent — so `security/` stays provider-agnostic, a
    // test can hand it a stub, and a caller with no model (the tool path) simply omits it and
    // gets a report that says nothing read the code.
    this.ask = typeof ask === "function" ? ask : null;
    this.model = String(model || "");
    this.state = new AuditState();
    this.toolbox = null;
    this.aborted = false;
  }

  abort() { this.aborted = true; }

  async run({ target = null, deep = false, review = false } = {}) {
    this.toolbox = await probeToolbox();
    this.state.deep = Boolean(deep);
    if (target) {
      const host = new URL(target.startsWith("http") ? target : `https://${target}`).hostname;
      this.state.scope.authorize(host);
      this.state.scope.authorize(`*.${host}`);
      this.state.addSignal("authorized-target");
      this.state.log({ phase: "setup", action: "authorize-target", detail: host });
    }
    // Deep is not a bigger number in one place. It is a wider walk, a bigger file ceiling, every
    // candidate re-read instead of the first sixty, and a wider window shown to the model. Each of
    // those reads `state.deep` where it makes its own decision.
    if (deep) this.state.budget = 40;

    // Main loop: pick the best next action, run it, feed results forward.
    let rounds = 0;
    const MAX_ROUNDS = 30;
    while (!this.aborted && rounds < MAX_ROUNDS) {
      rounds += 1;
      const available = availableProbes(this.state, {
        hasTarget: this.state.signals.has("authorized-target"),
        budget: this.state.budget,
      });
      if (!available.length) break;

      // Dynamic selection: prioritize by what we just found.
      const next = this.selectNext(available);
      this.state.log({ phase: "decide", action: next.id, detail: `chose ${next.title} (weight ${next.weight})` });
      this.onStep({ phase: "decide", probe: next });

      let outcome = "done";
      try {
        await this.execute(next);
      } catch (err) {
        outcome = this.handleFailure(next, err);
      }

      if (outcome === "retry") {
        // handleFailure already queued a backoff and left the probe undone.
        if (this.pending) { await this.pending; this.pending = null; }
        this.state.budget -= 1;
      } else {
        this.state.done.add(next.id);
        this.state.budget -= next.weight;
      }
      if (this.state.budget <= 0) {
        this.state.log({ phase: "budget", action: "exhausted", detail: "stopping" });
        break;
      }
    }
    // The review runs after the loop, not as a probe. It has to see what every probe found, and a
    // probe that reads files would change the order of steps the report — and the tests — read as
    // the shape of an audit.
    if (review && !this.aborted) await this.doReview({ deep });
    this.state.log({ phase: "finish", action: "audit", detail: this.state.findings.headline() });
    return this.state;
  }

  // Hand every lead back to a model with the real lines around it. Nothing here throws: a review
  // that fails leaves the findings exactly as the scanners left them, and says so.
  async doReview({ deep = false } = {}) {
    const self = this;
    const summary = await reviewFindings({
      findings: this.state.findings,
      files: this.state.files,
      ask: this.ask,
      model: this.model,
      deep,
      onStep: ({ file, leads, window }) => {
        this.state.log({ phase: "review", action: "read", detail: `${window} · ${leads} lead${leads === 1 ? "" : "s"}` });
        this.onStep({ phase: "review", file, leads, window });
      },
      onFinding: (finding) => this.onFinding(finding),
      signal: { get aborted() { return self.aborted; } },
    });
    this.state.review = summary;
    for (const problem of summary.errors) this.state.log({ phase: "adapt", action: "review", detail: problem });
    this.state.log({ phase: "result", action: "review", detail: summary.note, yields: ["reviewed"], count: summary.reviewed });
    this.onStep({
      phase: "result",
      probe: { id: "review", title: "Model review", phase: "review" },
      count: summary.reviewed,
      note: summary.note,
    });
    return summary;
  }

  // Rank available probes: prefer those whose needs are freshly satisfied.
  selectNext(available) {
    const scored = available.map((probe) => {
      let score = 10 - probe.weight;
      // Boost probes unlocked by the most recent step.
      const lastYields = this.state.trace.filter((t) => t.phase === "result").slice(-1)[0]?.yields || [];
      if (probe.needs.some((n) => lastYields.includes(n))) score += 5;
      // Boost verify probes when we have unverified findings.
      if (probe.phase === "verify" && this.state.findings.list({ minSeverity: "medium" }).some((f) => f.confidence === "possible")) score += 3;
      return { probe, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0].probe;
  }

  // Record the outcome of a step and feed its yields back into state as signals.
  land(probe, { count = 0, note = "", yields = null } = {}) {
    const gained = yields || probe.yields;
    for (const signal of gained) this.state.addSignal(signal);
    this.state.log({ phase: "result", action: probe.id, detail: note, yields: gained, count });
    this.onStep({ phase: "result", probe, count, note });
  }

  // Dispatch a probe to its implementation. Every branch must either land() or throw.
  async execute(probe) {
    switch (probe.id) {
      case "inventory": return this.doInventory(probe);
      case "deps": return this.doDeps(probe);
      case "secrets": return this.doSecrets(probe);
      case "patterns": return this.doPatterns(probe);
      case "config": return this.doConfig(probe);
      case "authz": return this.doAuthz(probe);
      case "recon-tls": return this.doTls(probe);
      case "recon-headers": return this.doHeaders(probe);
      case "recon-dns": return this.doDns(probe);
      case "recon-endpoints": return this.doEndpoints(probe);
      case "nuclei-templates": return this.doNuclei(probe);
      case "verify-finding": return this.doVerify(probe);
      default: {
        this.state.log({ phase: "skip", action: probe.id, detail: "no implementation" });
        return null;
      }
    }
  }

  // Collect findings into the set and notify the caller for each new one.
  absorb(raw = []) {
    let added = 0;
    for (const item of raw) {
      const before = this.state.findings.size;
      const finding = this.state.findings.add(item);
      if (this.state.findings.size > before) { added += 1; this.onFinding(finding); }
    }
    return added;
  }

  // ─── Probe implementations ────────────────────────────────────────────────────

  static SCANNABLE = /\.(js|mjs|cjs|jsx|ts|tsx|py|rb|php|go|rs|java|cs|sh|bash|zsh|sql|yml|yaml|json|toml|ini|env|conf|html|vue|svelte)$/i;
  static CONFIGGY = /(^|\/)(dockerfile|docker-compose\.ya?ml|\.env(\.\w+)?|nginx\.conf|\.npmrc|Procfile|\.github\/workflows\/.+\.ya?ml)$/i;
  static MANIFESTS = /(^|\/)(package\.json|requirements\.txt|pyproject\.toml|go\.mod|Cargo\.toml|composer\.json|Gemfile|pom\.xml|build\.gradle)$/i;

  async doInventory(probe) {
    // A deep audit is allowed to be slow. A file over half a megabyte is usually a bundle or a
    // lockfile, which is worth skipping in a quick pass and worth reading when the point is to
    // miss nothing — minified output is exactly where a hardcoded key hides.
    const MAX_BYTES = (this.state.deep ? 2048 : 512) * 1024;
    const files = [];
    const manifests = [];
    const configs = [];
    const languages = new Map();
    for await (const entry of this.ws.walk({ maxFiles: this.state.deep ? 20_000 : 4000 })) {
      const keep = AuditController.SCANNABLE.test(entry.rel)
        || AuditController.CONFIGGY.test(entry.rel)
        || AuditController.MANIFESTS.test(entry.rel);
      if (!keep) continue;
      if (entry.size > MAX_BYTES) continue;
      const ext = path.extname(entry.rel).slice(1).toLowerCase();
      if (ext) languages.set(ext, (languages.get(ext) || 0) + 1);
      if (AuditController.MANIFESTS.test(entry.rel)) manifests.push(entry);
      if (AuditController.CONFIGGY.test(entry.rel)) configs.push(entry);
      files.push(entry);
    }
    this.state.files = files;
    this.state.manifests = manifests;
    this.state.configs = configs;
    this.state.languages = [...languages.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const yields = ["files", "languages"];
    if (manifests.length) yields.push("manifests");
    const top = this.state.languages.map(([ext, n]) => `${ext}×${n}`).join(" ");
    this.land(probe, { count: files.length, yields, note: `${files.length} files, ${manifests.length} manifests${top ? `, ${top}` : ""}` });
    return files.length;
  }

  // Read a batch of entries into {abs, rel, content}. Binary-looking files are dropped.
  async load(entries) {
    const out = [];
    for (const entry of entries) {
      if (this.aborted) break;
      const cached = this.state.loadedFiles.get(entry.abs);
      if (cached) { out.push(cached); continue; }
      const content = await fs.readFile(entry.abs, "utf8").catch(() => null);
      if (content === null || hasNulByte(content)) continue;
      const loaded = { abs: entry.abs, rel: entry.rel, content };
      this.state.loadedFiles.set(entry.abs, loaded);
      out.push(loaded);
    }
    return out;
  }

  async doSecrets(probe) {
    // gitleaks is better at this than we are; use it when the machine has it.
    if (this.toolbox?.has("gitleaks")) {
      const external = await this.runExternal("gitleaks", `gitleaks detect --no-banner --report-format json --report-path - --source .`);
      if (external.ok || external.output) {
        const added = this.absorb(parseGitleaks(external.output));
        if (added) {
          this.land(probe, { count: added, note: `gitleaks found ${added}` });
          return added;
        }
      }
      this.state.log({ phase: "adapt", action: probe.id, detail: "gitleaks returned nothing usable; using the built-in scanner" });
    }
    const loaded = await this.load(this.state.files);
    const added = this.absorb(await scanSecrets(loaded));
    this.land(probe, { count: added, note: added ? `${added} candidate secrets` : "no secrets" });
    return added;
  }

  async doPatterns(probe) {
    if (this.toolbox?.has("semgrep")) {
      const external = await this.runExternal("semgrep", "semgrep --config=auto --json --quiet --timeout 30 .", 180_000);
      if (external.output) {
        const added = this.absorb(parseSemgrep(external.output));
        if (added) {
          this.collectRoutes(this.state.files);
          this.land(probe, { count: added, note: `semgrep found ${added}` });
          return added;
        }
      }
      this.state.log({ phase: "adapt", action: probe.id, detail: "semgrep produced no parsable output; using built-in patterns" });
    }
    const loaded = await this.load(this.state.files);
    const added = this.absorb([...await scanPatterns(loaded), ...checkInvariants(loaded), ...scanAstSecurity(loaded), ...scanAuthorization(loaded)]);
    this.collectRoutes(loaded);
    this.land(probe, { count: added, note: added ? `${added} pattern hits` : "no pattern hits" });
    return added;
  }

  // Pull HTTP route declarations out of the loaded sources so the authz probe has
  // something concrete to reason about.
  collectRoutes(loaded) {
    const ROUTE = /\b(?:app|router|api|server)\.(get|post|put|patch|delete|all)\s*\(\s*["'`]([^"'`]+)/gi;
    const routes = [];
    for (const file of loaded) {
      if (!file.content) continue;
      ROUTE.lastIndex = 0;
      let m;
      while ((m = ROUTE.exec(file.content))) {
        const line = file.content.slice(0, m.index).split("\n").length;
        routes.push({ method: m[1].toUpperCase(), path: m[2], file: file.rel, line });
      }
    }
    this.state.routes = routes;
    if (routes.length) this.state.addSignal("routes");
    return routes;
  }

  async doConfig(probe) {
    const loaded = await this.load(this.state.configs?.length ? this.state.configs : this.state.files);
    const added = this.absorb([...await scanConfig(loaded), ...scanCicd(loaded)]);
    // Any host literal in config becomes a recon candidate, but only if authorized.
    const HOST = /\b([a-z0-9][a-z0-9-]*\.(?:[a-z0-9-]+\.)*[a-z]{2,})\b/gi;
    const hosts = new Set(this.state.hosts);
    for (const file of loaded) {
      HOST.lastIndex = 0;
      let m;
      while ((m = HOST.exec(file.content))) {
        const host = m[1].toLowerCase();
        if (this.state.scope.includes(host)) hosts.add(host);
      }
    }
    this.state.hosts = [...hosts];
    this.land(probe, { count: added, note: added ? `${added} config issues` : "config looks clean" });
    return added;
  }

  async doDeps(probe) {
    const root = this.ws.primary;
    const findings = await scanDeps(root, { toolbox: this.toolbox });
    const loaded = await this.load(this.state.files);
    const added = this.absorb(annotateDependencyReachability(findings, loaded));
    this.land(probe, { count: added, note: added ? `${added} dependency advisories` : "no advisories" });
    return added;
  }

  // Routes that mutate state and have no authentication guard anywhere near them.
  async doAuthz(probe) {
    const AUTH_HINT = /\b(auth|authenticate|authorize|requireUser|requireAuth|isAuthenticated|verifyToken|checkPermission|guard|session|passport|jwt|bearer)\b/i;
    const byFile = new Map();
    for (const route of this.state.routes) {
      if (!byFile.has(route.file)) byFile.set(route.file, []);
      byFile.get(route.file).push(route);
    }
    const raw = [];
    for (const [rel, routes] of byFile) {
      const entry = this.state.files.find((f) => f.rel === rel);
      if (!entry) continue;
      const text = await fs.readFile(entry.abs, "utf8").catch(() => "");
      if (!text) continue;
      const lines = text.split("\n");
      const fileGuarded = AUTH_HINT.test(text);
      for (const route of routes) {
        if (route.method === "GET") continue;
        const line = lines[route.line - 1] || "";
        if (AUTH_HINT.test(line)) continue;
        raw.push(createFinding({
          rule: "unauthenticated-write-route",
          severity: fileGuarded ? "medium" : "high",
          confidence: fileGuarded ? "possible" : "likely",
          source: "built-in:authz", category: "authz",
          file: rel, line: route.line,
          title: `${route.method} ${route.path} has no visible authorization check`,
          snippet: line.trim().slice(0, 200),
          detail: fileGuarded
            ? "The file mentions authentication elsewhere, so this route may be covered by middleware defined above it."
            : "Nothing in this file looks like an authentication or authorization check.",
          fix: "Apply an authentication middleware to this route and check that the caller owns the resource.",
        }));
      }
    }
    const added = this.absorb(raw);
    this.land(probe, { count: added, note: `${this.state.routes.length} routes, ${added} without a visible guard` });
    return added;
  }

  // ─── Live-target probes. Every one re-checks scope before touching the network. ─

  guard(host) {
    if (!this.state.scope.includes(host)) {
      throw new Error(`${host} is not in the authorized scope. Super Nastik will not probe it.`);
    }
    return host;
  }

  primaryHost() {
    const [first] = [...this.state.scope.hosts].filter((h) => !h.startsWith("*."));
    if (!first) throw new Error("No authorized host to probe.");
    return first;
  }

  async doTls(probe) {
    const host = this.guard(this.primaryHost());
    const added = this.absorb(await checkTls(host));
    const hosts = new Set([...this.state.hosts, host]);
    this.state.hosts = [...hosts];
    this.land(probe, { count: added, note: added ? `${added} TLS issues on ${host}` : `TLS on ${host} looks healthy` });
    return added;
  }

  async doHeaders(probe) {
    const host = this.guard(this.primaryHost());
    const added = this.absorb(await checkHeaders(`https://${host}/`));
    this.land(probe, { count: added, note: added ? `${added} missing or leaky headers` : "headers look correct" });
    return added;
  }

  async doDns(probe) {
    const host = this.guard(this.primaryHost());
    const subs = await dnsEnum(host);
    const hosts = new Set(this.state.hosts);
    const raw = [];
    for (const { subdomain, addresses } of subs) {
      hosts.add(subdomain);
      if (/^(staging|dev|test|beta|internal|admin)\./.test(subdomain)) {
        raw.push(createFinding({
          rule: "exposed-nonprod-host", severity: "medium", confidence: "confirmed",
          source: "recon:dns", category: "recon", target: subdomain,
          detail: `${subdomain} resolves publicly to ${addresses.join(", ")}.`,
          fix: "Put non-production hosts behind a VPN or IP allowlist.",
        }));
      }
    }
    this.state.hosts = [...hosts];
    const added = this.absorb(raw);
    this.land(probe, { count: subs.length, note: `${subs.length} subdomains resolved, ${added} of them notable` });
    return subs.length;
  }

  static SENSITIVE_PATHS = new Set(["/.env", "/.git/HEAD", "/.DS_Store", "/server-status", "/actuator/health", "/debug", "/trace"]);

  async doEndpoints(probe) {
    const host = this.guard(this.primaryHost());
    const found = await discoverEndpoints(`https://${host}`);
    this.state.endpoints = found;
    const raw = [];
    for (const hit of found) {
      if (hit.status >= 400) continue;
      if (AuditController.SENSITIVE_PATHS.has(hit.path)) {
        raw.push(createFinding({
          rule: "exposed-sensitive-path",
          severity: hit.path === "/.env" || hit.path === "/.git/HEAD" ? "critical" : "high",
          confidence: "confirmed", source: "recon:endpoints", category: "recon",
          target: `https://${host}${hit.path}`,
          detail: `${hit.path} responded ${hit.status} and should not be reachable.`,
          fix: "Block this path at the web server or remove the file from the deployed tree.",
        }));
      } else if (/swagger|openapi|graphql/.test(hit.path)) {
        raw.push(createFinding({
          rule: "exposed-api-schema", severity: "low", confidence: "confirmed",
          source: "recon:endpoints", category: "recon",
          target: `https://${host}${hit.path}`,
          detail: `${hit.path} exposes the API schema publicly (${hit.status}).`,
          fix: "Require authentication for schema and introspection endpoints in production.",
        }));
      }
    }
    const added = this.absorb(raw);
    this.land(probe, { count: found.length, note: `${found.length} paths responded, ${added} worth reporting` });
    return found.length;
  }

  async doNuclei(probe) {
    if (!this.toolbox?.has("nuclei")) {
      this.state.log({ phase: "skip", action: probe.id, detail: "nuclei is not installed" });
      this.land(probe, { count: 0, yields: [], note: "nuclei unavailable" });
      return 0;
    }
    const host = this.guard(this.primaryHost());
    const result = await this.runExternal("nuclei", `nuclei -target https://${host} -jsonl -silent -severity critical,high,medium -rate-limit 20`, 300_000);
    const added = this.absorb(parseNuclei(result.output, host));
    this.land(probe, { count: added, note: added ? `nuclei confirmed ${added}` : "nuclei found nothing" });
    return added;
  }

  // Second look at every "possible" finding. Reads the surrounding lines and either
  // promotes it to "likely" or rejects it with a written reason. This is what keeps
  // regex noise out of the final report.
  async doVerify(probe) {
    const candidates = this.state.findings.list({ minSeverity: "low" })
      .filter((f) => f.file && (f.confidence === "possible" || (f.confidence === "likely" && f.source.startsWith("built-in"))));
    // A quick pass stops at sixty so a large repository does not turn into a long wait. A deep one
    // has no cap, and reads a wider window: the regexes that decide reachability can only see what
    // they are given, and three lines is not enough to find where a value was assigned.
    const ceiling = this.state.deep ? candidates.length : 60;
    const reach = this.state.deep ? 12 : 3;
    let promoted = 0;
    let rejected = 0;
    const loadedProject = await this.load(this.state.files);
    for (const finding of candidates.slice(0, ceiling)) {
      if (this.aborted) break;
      const entry = this.state.files.find((f) => f.rel === finding.file);
      if (!entry) continue;
      const text = await fs.readFile(entry.abs, "utf8").catch(() => "");
      if (!text) continue;
      const lines = text.split("\n");
      const at = Math.max(0, finding.line - 1);
      const context = lines.slice(Math.max(0, at - reach), at + reach + 1).join("\n");
      const verdict = judge(finding, context, entry.rel, lines[at] || "");
      // A pattern says a sink might exist; the fuzz planner asks whether user input can
      // actually reach it from the surrounding lines. When it can, that reachability is
      // evidence the verdict should carry, so fold it in before recording the verdict.
      const enriched = enrichVerdict(verdict, planFuzz(finding, context));
      const flow = traceProjectDataflow(loadedProject, { file: entry.rel, sinkLine: finding.line, sinkText: finding.snippet });
      if (flow.evidence.length) {
        enriched.evidence = flow.evidence;
        enriched.dataflow = flow.graph;
        enriched.justification = `${enriched.note || "Code path reviewed"}; ${flow.reachable ? "source reaches sink" : "source path is blocked or incomplete"}.`;
      }
      this.state.findings.verify(finding.id, enriched);
      if (enriched.confidence === "rejected") rejected += 1; else promoted += 1;
      this.onFinding(this.state.findings.get(finding.id));
    }
    this.land(probe, { count: promoted, note: `${promoted} confirmed, ${rejected} rejected as false positives` });
    return promoted;
  }

  // ─── External tooling ─────────────────────────────────────────────────────────

  async runExternal(bin, command, timeoutMs = 60_000) {
    if (!this.toolbox?.has(bin)) return { ok: false, output: "", status: "not installed" };
    const { executeCommand } = await import("../tools/shell.js");
    this.state.log({ phase: "exec", action: bin, detail: command });
    const result = await executeCommand(command, { cwd: this.ws.primary, timeoutMs, maxChars: 400_000 });
    this.state.log({ phase: "exec-done", action: bin, detail: result.status });
    if (result.timedOut) this.state.log({ phase: "adapt", action: bin, detail: "timed out; falling back to the built-in scanner" });
    return result;
  }

  // ─── Adaptation ───────────────────────────────────────────────────────────────

  // A probe threw. Decide whether to retry it, route around it, or drop it, and say
  // so in the trace so the user can see the reasoning.
  handleFailure(probe, err) {
    const message = String(err?.message || err);
    this.state.errors.push({ probe: probe.id, message });
    this.onError({ probe, message });

    const rateLimited = /429|rate.?limit|too many requests/i.test(message);
    const blocked = /403|blocked|forbidden|refused|ENOTFOUND|EAI_AGAIN/i.test(message);
    const transient = /ETIMEDOUT|ECONNRESET|EPIPE|socket hang up|timed out/i.test(message);
    const scopeViolation = /authorized scope/i.test(message);

    if (scopeViolation) {
      this.state.log({ phase: "adapt", action: probe.id, detail: `${message} Skipping every probe that needs a live target.` });
      for (const other of PROBES) if (other.target) this.state.done.add(other.id);
      return "abandon";
    }
    if ((rateLimited || transient) && this.state.retries < 3) {
      this.state.retries += 1;
      const wait = 400 * (2 ** this.state.retries);
      this.state.done.delete(probe.id);
      this.state.log({ phase: "adapt", action: probe.id, detail: `${rateLimited ? "rate limited" : "transient network error"}; backing off ${wait}ms and retrying (attempt ${this.state.retries + 1})` });
      this.pending = sleep(wait);
      return "retry";
    }
    if (blocked) {
      this.state.log({ phase: "adapt", action: probe.id, detail: "the target refused the probe; switching to evidence we can gather from the code instead" });
      return "reroute";
    }
    this.state.log({ phase: "adapt", action: probe.id, detail: `giving up on this probe: ${message}` });
    return "abandon";
  }

  // ─── Reporting ────────────────────────────────────────────────────────────────

  report({ minSeverity = "info", maxFindings = 100 } = {}) {
    const findings = this.state.findings.list({ minSeverity }).slice(0, maxFindings);
    const counts = this.state.findings.counts();
    const steps = this.state.trace.filter((t) => t.phase === "result").map((t) => ({ action: t.action, detail: t.detail, count: t.count }));
    const adaptations = this.state.trace.filter((t) => t.phase === "adapt").map((t) => `${t.action}: ${t.detail}`);
    // Group the reported findings by their shared cause and stamp each grouped finding with its
    // cause, so the report can lead with "fix this once" before the symptom-by-symptom list.
    const groups = annotateRootCauses(findings);
    const rootCauses = groups
      .filter((group) => group.count >= 2)
      .map(({ findings: _members, ...rest }) => rest);
    return {
      headline: this.state.findings.headline(),
      counts,
      findings,
      groups: rootCauses,
      steps,
      adaptations,
      errors: this.state.errors,
      tools: { present: this.toolbox?.present || [], missing: this.toolbox?.missing || [] },
      scope: [...this.state.scope.hosts],
      files: this.state.files.length,
      routes: this.state.routes.length,
      hosts: this.state.hosts,
      budgetLeft: this.state.budget,
      deep: this.state.deep,
      // Null when nothing read the code. The report prints that as a sentence rather than letting
      // a list of pattern matches be read as a list of conclusions.
      review: this.state.review,
    };
  }
}

function sleep(ms) { return new Promise((resolve) => { const t = setTimeout(resolve, ms); if (t.unref) t.unref(); }); }

// ─── Output parsers for the external scanners ───────────────────────────────────

// Pull the first balanced JSON array or object out of noisy command output.
function firstJson(text) {
  const raw = String(text || "");
  const start = raw.search(/[[{]/);
  if (start < 0) return null;
  const open = raw[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) { escaped = false; continue; }
    if (ch === "\\") { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (!depth) { try { return JSON.parse(raw.slice(start, i + 1)); } catch { return null; } }
    }
  }
  return null;
}

// One JSON object per line, which is what gitleaks and nuclei emit in stream mode.
function jsonLines(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try { out.push(JSON.parse(trimmed)); } catch { /* partial line */ }
  }
  return out;
}

export function parseGitleaks(output) {
  const rows = firstJson(output) || jsonLines(output);
  const list = Array.isArray(rows) ? rows : [];
  return list.map((row) => createFinding({
    rule: `gitleaks:${row.RuleID || row.Description || "secret"}`,
    title: row.Description || row.RuleID || "Secret detected",
    severity: "critical", confidence: "confirmed",
    source: "gitleaks", category: "secrets",
    file: row.File || "", line: Number(row.StartLine) || 0,
    snippet: String(row.Match || row.Secret || "").slice(0, 120),
    detail: row.Commit ? `Committed in ${String(row.Commit).slice(0, 8)} by ${row.Author || "unknown"}.` : "Secret found in the working tree.",
    fix: "Rotate the credential, then purge it from git history.",
  }));
}

const SEMGREP_SEVERITY = { ERROR: "high", WARNING: "medium", INFO: "low" };

export function parseSemgrep(output) {
  const doc = firstJson(output);
  const results = Array.isArray(doc?.results) ? doc.results : [];
  return results.map((row) => {
    const extra = row.extra || {};
    const meta = extra.metadata || {};
    return createFinding({
      rule: `semgrep:${row.check_id || "finding"}`,
      title: extra.message ? String(extra.message).split("\n")[0].slice(0, 160) : String(row.check_id || "Semgrep finding"),
      severity: SEMGREP_SEVERITY[String(extra.severity || "").toUpperCase()] || "medium",
      confidence: "likely", source: "semgrep",
      category: Array.isArray(meta.category) ? meta.category[0] : String(meta.category || "code"),
      file: row.path || "", line: Number(row.start?.line) || 0, column: Number(row.start?.col) || 0,
      snippet: String(extra.lines || "").trim().slice(0, 200),
      detail: String(extra.message || "").trim(),
      fix: String(extra.fix || meta.fix || "").trim(),
      reference: Array.isArray(meta.references) ? meta.references[0] : String(meta.references || ""),
      cve: Array.isArray(meta.cve) ? meta.cve : meta.cve ? [meta.cve] : [],
    });
  });
}

export function parseNuclei(output, host = "") {
  return jsonLines(output).map((row) => {
    const info = row.info || {};
    return createFinding({
      rule: `nuclei:${row["template-id"] || row.templateID || "template"}`,
      title: info.name || row["template-id"] || "Nuclei match",
      severity: ["critical", "high", "medium", "low", "info"].includes(info.severity) ? info.severity : "medium",
      confidence: "confirmed", source: "nuclei", category: "recon",
      target: row["matched-at"] || row.host || host,
      detail: info.description ? String(info.description).trim() : `Template ${row["template-id"] || ""} matched.`,
      fix: info.remediation ? String(info.remediation).trim() : "Follow the remediation advice for this template.",
      reference: Array.isArray(info.reference) ? info.reference[0] : String(info.reference || ""),
      cve: (info.classification?.["cve-id"] || []).map(String),
      evidence: row["extracted-results"] ? row["extracted-results"].map(String).slice(0, 4) : [],
    });
  });
}

// ─── False-positive triage ──────────────────────────────────────────────────────

const TEST_PATH = /(^|\/)(test|tests|spec|__tests__|fixtures?|examples?|mocks?|docs?)(\/|$)|\.(test|spec)\.[a-z]+$/i;
const PLACEHOLDER = /\b(example|placeholder|dummy|sample|changeme|your[_-]?\w*|xxx+|foo|bar|test|todo|fixme|redacted|not[_-]?real)\b/i;
const COMMENT_LINE = /^\s*(\/\/|#|\*|\/\*|<!--)/;

// A written verdict on one "possible" finding, from the lines around it alone.
// No model call, so this runs on a machine with no network at all. Every branch returns a
// number as well as a word: the number is what the report sorts on and what tells a reader the
// difference between a rule that fired and a vulnerability somebody can reach.
export function judge(finding, context, rel = "", sourceLine = "") {
  const snippet = String(finding.snippet || "");
  const whole = String(sourceLine || snippet);
  const notes = [];

  if (COMMENT_LINE.test(whole) || COMMENT_LINE.test(snippet)) {
    return { confidence: "rejected", score: 4, note: "the match is inside a comment, not executable code" };
  }
  if (PLACEHOLDER.test(snippet) || (finding.category === "secrets" && PLACEHOLDER.test(whole))) {
    return { confidence: "rejected", score: 6, note: "the value looks like a placeholder rather than a real credential" };
  }
  if (TEST_PATH.test(rel || finding.file)) {
    return { confidence: "possible", score: 40, severity: downgrade(finding.severity), note: "lives in test or example code, so the blast radius is smaller" };
  }
  // A secret is either real or a placeholder. Reachability does not come into it.
  if (finding.category === "secrets") {
    if (/^\s*(?:export\s+)?[A-Za-z_$.]+\s*[:=]\s*(?:process\.env|os\.environ|getenv|Deno\.env|config\.)/.test(whole)) {
      return { confidence: "rejected", score: 5, note: "the value is read from the environment, not written into the source" };
    }
    return { confidence: "likely", score: 82, note: "a literal credential sits in the source and should be rotated and moved out" };
  }

  // Sanitizing or parameterizing calls nearby mean the sink is probably guarded.
  if (/\b(escape|sanitize|validate|parameteri[sz]e|prepared|bind|zod|joi|yup|schema\.parse|allowlist|whitelist)\b/i.test(context)) {
    notes.push("a validation or escaping call sits next to it");
    return { confidence: "possible", score: 38, severity: downgrade(finding.severity), note: `${notes.join("; ")}, so it may already be guarded` };
  }
  // Input that visibly reaches the sink is the strongest signal we have.
  if (/\b(req\.(body|query|params|headers)|request\.\w+|process\.argv|event\.\w+|ctx\.request)\b/.test(context)) {
    return { confidence: "likely", score: 84, note: "user-controlled input reaches this line in the surrounding code" };
  }
  if (finding.category === "crypto" || finding.category === "config") {
    return { confidence: "likely", score: 72, note: "the weakness is in the code itself and does not depend on reachable input" };
  }
  return { confidence: "possible", score: 45, note: "no reachable input found nearby, so this needs a human to confirm" };
}

function downgrade(severity) {
  const order = ["critical", "high", "medium", "low", "info"];
  const at = order.indexOf(severity);
  return at < 0 ? severity : order[Math.min(order.length - 1, at + 1)];
}

// Fold a fuzz plan into a judge verdict. The planner is a second, independent reader of the
// same lines: it classifies the sink and asks whether user input reaches it. A rejection stands
// — a dead or commented sink is not made live by the class it belongs to. But when the planner
// finds a path from input to a fuzzable sink, that is corroboration the plain regex verdict
// lacks, so the verdict is raised into the "likely" band and told why. When input is not
// visible, or an escaping call guards the sink, the planner's own note is appended instead, so
// the report shows the fuzzer was consulted and what it concluded.
export function enrichVerdict(verdict, plan) {
  if (!verdict || !plan || !plan.applicable) return verdict;
  if (verdict.confidence === "rejected") return verdict;
  const out = { ...verdict };
  if (plan.reachable) {
    const FLOOR = 78; // squarely inside the likely band [65,89]
    if (!(Number(out.score) >= FLOOR)) { out.score = FLOOR; out.confidence = "likely"; }
    out.note = `${verdict.note}; a fuzz plan of ${plan.cases.length} ${plan.class} payloads has a path to this sink`;
  } else {
    out.note = `${verdict.note}; ${plan.note}`;
  }
  return out;
}

export default { AuditState, AuditController, judge, enrichVerdict, parseGitleaks, parseSemgrep, parseNuclei };

