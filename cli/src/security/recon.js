// Live-target recon. Gated behind explicit authorization.
import tls from "node:tls";
import dns from "node:dns/promises";
import https from "node:https";
import { URL } from "node:url";
import { createFinding } from "./findings.js";

export class Scope {
  constructor(hosts = []) { this.hosts = new Set(hosts.map((h) => h.toLowerCase())); }
  includes(hostname) {
    const h = String(hostname).toLowerCase();
    if (this.hosts.has(h)) return true;
    for (const pattern of this.hosts) {
      if (pattern.startsWith("*.") && h.endsWith(pattern.slice(1))) return true;
    }
    return false;
  }
  authorize(hostname) { this.hosts.add(String(hostname).toLowerCase()); }
  get size() { return this.hosts.size; }
}

function httpsGet(url, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: timeoutMs, rejectUnauthorized: false }, (res) => {
      let body = "";
      res.on("data", (c) => { if (body.length < 8192) body += c; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
  });
}

export async function checkTls(hostname, port = 443, timeoutMs = 5000) {
  const findings = [];
  return new Promise((resolve) => {
    const socket = tls.connect({ host: hostname, port, servername: hostname, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate();
      const proto = socket.getProtocol?.() || "";
      socket.end();
      if (cert?.valid_to) {
        const expires = new Date(cert.valid_to);
        const days = Math.floor((expires - Date.now()) / 86400000);
        if (days < 0) findings.push(createFinding({ rule: "tls-cert-expired", severity: "critical", confidence: "confirmed", source: "recon:tls", category: "tls", target: hostname, detail: `Certificate expired ${-days} days ago.`, fix: "Renew the certificate." }));
        else if (days < 7) findings.push(createFinding({ rule: "tls-cert-expiring", severity: "critical", confidence: "confirmed", source: "recon:tls", category: "tls", target: hostname, detail: `Certificate expires in ${days} days.`, fix: "Renew immediately." }));
        else if (days < 30) findings.push(createFinding({ rule: "tls-cert-expiring", severity: "high", confidence: "confirmed", source: "recon:tls", category: "tls", target: hostname, detail: `Certificate expires in ${days} days.`, fix: "Renew soon." }));
      }
      if (cert?.issuer && cert.issuer.CN === cert.subject?.CN) {
        findings.push(createFinding({ rule: "tls-self-signed", severity: "medium", confidence: "confirmed", source: "recon:tls", category: "tls", target: hostname, detail: "Self-signed certificate.", fix: "Use a CA-signed certificate." }));
      }
      if (proto && /TLSv1(?:\.0)?$|SSLv/.test(proto)) {
        findings.push(createFinding({ rule: "tls-weak-protocol", severity: "high", confidence: "confirmed", source: "recon:tls", category: "tls", target: hostname, detail: `Protocol ${proto} is deprecated.`, fix: "Disable TLS 1.0/1.1; require TLS 1.2+." }));
      }
      resolve(findings);
    });
    socket.on("error", () => resolve(findings));
    socket.on("timeout", () => { socket.destroy(); resolve(findings); });
  });
}

const HEADER_CHECKS = [
  { header: "strict-transport-security", rule: "missing-hsts", severity: "medium", detail: "No HSTS header", fix: "Add Strict-Transport-Security with a long max-age." },
  { header: "content-security-policy", rule: "missing-csp", severity: "medium", detail: "No Content-Security-Policy header", fix: "Add a restrictive CSP." },
  { header: "x-content-type-options", rule: "missing-xcto", severity: "low", detail: "No X-Content-Type-Options header", fix: "Add X-Content-Type-Options: nosniff." },
  { header: "x-frame-options", rule: "missing-xfo", severity: "low", detail: "No X-Frame-Options header", fix: "Add X-Frame-Options: DENY or SAMEORIGIN." },
];

export async function checkHeaders(url) {
  const findings = [];
  const res = await httpsGet(url);
  if (!res) return findings;
  for (const check of HEADER_CHECKS) {
    if (!res.headers[check.header]) {
      findings.push(createFinding({ rule: check.rule, severity: check.severity, confidence: "confirmed", source: "recon:headers", category: "headers", target: url, detail: check.detail, fix: check.fix }));
    }
  }
  const server = res.headers.server || "";
  if (/\d+\.\d+/.test(server)) {
    findings.push(createFinding({ rule: "server-version-leak", severity: "low", confidence: "confirmed", source: "recon:headers", category: "headers", target: url, detail: `Server header leaks version: ${server}`, fix: "Remove or genericize the Server header." }));
  }
  return findings;
}

const SUBDOMAIN_PREFIXES = ["www", "api", "app", "staging", "dev", "admin", "mail", "cdn", "test", "beta", "internal", "dashboard", "auth", "sso"];

export async function dnsEnum(domain) {
  const results = [];
  await Promise.all(SUBDOMAIN_PREFIXES.map(async (prefix) => {
    const sub = `${prefix}.${domain}`;
    try {
      const addrs = await dns.resolve4(sub);
      if (addrs.length) results.push({ subdomain: sub, addresses: addrs });
    } catch { /* NXDOMAIN or timeout */ }
  }));
  return results;
}

const INTERESTING_PATHS = [
  "/robots.txt", "/.well-known/security.txt", "/sitemap.xml",
  "/api", "/graphql", "/swagger.json", "/openapi.json",
  "/.env", "/.git/HEAD", "/wp-admin", "/actuator/health",
  "/server-status", "/.DS_Store", "/debug", "/trace",
];

export async function discoverEndpoints(baseUrl) {
  const results = [];
  const base = baseUrl.replace(/\/+$/, "");
  await Promise.all(INTERESTING_PATHS.map(async (p) => {
    const res = await httpsGet(`${base}${p}`);
    if (!res) return;
    const interesting = res.status < 400 || (res.status === 403 && (p === "/.env" || p === "/.git/HEAD"));
    if (interesting || res.status < 400) {
      results.push({ path: p, status: res.status, interesting });
    }
  }));
  return results;
}

export default { Scope, checkTls, checkHeaders, dnsEnum, discoverEndpoints };
