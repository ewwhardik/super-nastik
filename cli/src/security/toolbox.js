// The toolbox: what security tooling this machine actually has, and what to do when
// it has none of it.
//
// Every probe is declared, not hard-coded into the controller. The controller reads
// this catalogue and picks the next action from it, which is what makes the action
// selection dynamic rather than a fixed script.

import { findOnPath } from "../window.js";

export const EXTERNAL = [
  { bin: "semgrep", why: "deep static analysis with community rulesets", covers: "code", fallback: "patterns" },
  { bin: "gitleaks", why: "secret detection across git history", covers: "secrets", fallback: "secrets" },
  { bin: "trivy", why: "dependency, container and IaC scanning", covers: "deps", fallback: "deps" },
  { bin: "osv-scanner", why: "authoritative OSV vulnerability matching", covers: "deps", fallback: "deps" },
  { bin: "nuclei", why: "templated checks against a live target", covers: "recon", fallback: "recon" },
  { bin: "pip-audit", why: "Python dependency advisories", covers: "deps", fallback: "deps" },
  { bin: "npm", why: "npm audit for the Node dependency tree", covers: "deps", fallback: "deps" },
  { bin: "git", why: "history, blame and secret archaeology", covers: "meta", fallback: null },
];

let cache = null;

export async function probeToolbox({ env = process.env, platform = process.platform, force = false } = {}) {
  if (cache && !force) return cache;
  const found = new Map();
  await Promise.all(EXTERNAL.map(async (entry) => {
    const at = await findOnPath(entry.bin, { env, platform }).catch(() => null);
    if (at) found.set(entry.bin, at);
  }));
  cache = {
    have: found,
    has: (bin) => found.has(bin),
    pathTo: (bin) => found.get(bin) || null,
    missing: EXTERNAL.filter((e) => !found.has(e.bin)).map((e) => e.bin),
    present: EXTERNAL.filter((e) => found.has(e.bin)).map((e) => e.bin),
  };
  return cache;
}

export function resetToolbox() { cache = null; }

export const PROBES = [
  { id: "inventory", title: "Map the codebase", phase: "inventory", needs: [], yields: ["files", "languages", "manifests", "entrypoints"], network: false, target: false, weight: 1 },
  { id: "deps", title: "Dependency advisories", phase: "scan", needs: ["manifests"], yields: ["vulnerable-deps", "abandoned-deps"], network: true, target: false, weight: 3 },
  { id: "secrets", title: "Secret scan", phase: "scan", needs: ["files"], yields: ["secrets", "credentials"], network: false, target: false, weight: 2 },
  { id: "patterns", title: "Static exploit patterns", phase: "scan", needs: ["files"], yields: ["injection", "sinks", "weak-crypto", "authz-gaps", "routes", "auth-surface"], network: false, target: false, weight: 3 },
  { id: "config", title: "Configuration review", phase: "scan", needs: ["files"], yields: ["config-risk", "cors", "cookies", "debug-on", "hosts"], network: false, target: false, weight: 2 },
  { id: "authz", title: "Authorization review", phase: "scan", needs: ["routes"], yields: ["authz-gaps"], network: false, target: false, weight: 2 },
  { id: "recon-tls", title: "TLS check", phase: "recon", needs: ["authorized-target"], yields: ["tls", "hosts"], network: true, target: true, weight: 2 },
  { id: "recon-headers", title: "Security headers", phase: "recon", needs: ["authorized-target"], yields: ["headers", "cookies", "auth-surface"], network: true, target: true, weight: 1 },
  { id: "recon-dns", title: "DNS enumeration", phase: "recon", needs: ["authorized-target"], yields: ["hosts", "subdomains"], network: true, target: true, weight: 3 },
  { id: "recon-endpoints", title: "Endpoint discovery", phase: "recon", needs: ["authorized-target"], yields: ["endpoints", "auth-surface"], network: true, target: true, weight: 2 },
  { id: "nuclei-templates", title: "Nuclei templates", phase: "verify", needs: ["authorized-target", "endpoints"], yields: ["verified-vulns"], network: true, target: true, weight: 4 },
  { id: "verify-finding", title: "Verify a finding", phase: "verify", needs: ["injection"], yields: ["verified-vulns"], network: false, target: false, weight: 2 },
];

// Which probes are ready to run given current state signals and options.
export function availableProbes(state, { hasTarget = false, budget = Infinity } = {}) {
  return PROBES.filter((probe) => {
    if (probe.weight > budget) return false;
    if (probe.target && !hasTarget) return false;
    if (state.done.has(probe.id)) return false;
    return probe.needs.every((need) => state.signals.has(need));
  });
}

export default { EXTERNAL, probeToolbox, resetToolbox, PROBES, availableProbes };
