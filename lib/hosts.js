// Several hostnames on one MaM: each [MaMHost_*] section can bring its own TLS certificate
// (picked by SNI on the web and mail listeners), its own login-page branding, and an
// optional list of email domains allowed to log in through it.
//
//   [MaMHost_a]
//   hostnames       = mail.a.com, webmail.a.com    ; "*.a.com" matches one label
//   tls_cert_file   = /etc/mam-portal/certs/a.crt
//   tls_key_file    = /etc/mam-portal/certs/a.key
//   branding        = a                            ; branding profile name
//   allowed_domains = a.com                        ; empty = any domain
//
// Section names avoid dots on purpose: the ini parser reads "[host.a.com]" as nested keys.
import fs from "fs";
import tls from "tls";
import crypto from "crypto";

export const HOST_PREFIX = "MaMHost_";
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const NAME_RE = new RegExp(`^(?:\\*\\.)?(?:${LABEL}\\.)*${LABEL}$`);
export const PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const list = (v) => String(v || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

/** Lower case, no port, no trailing dot. Returns "" for anything that is not a host name. */
export function cleanHostName(v) {
  let s = String(v || "").trim().toLowerCase();
  if (s.startsWith("[")) return ""; // IPv6 literal: never a configured name
  s = s.replace(/:\d+$/, "").replace(/\.$/, "");
  return s.length <= 253 && NAME_RE.test(s) ? s : "";
}

/** The [MaMHost_*] sections of a parsed config.ini. Bad names are dropped; a host needs at least one. */
export function parseHosts(cfg) {
  return Object.keys(cfg || {})
    .filter((k) => k.startsWith(HOST_PREFIX))
    .map((key) => {
      const s = cfg[key] || {};
      const branding = String(s.branding || "").trim().toLowerCase();
      return {
        key,
        names: [...new Set(list(s.hostnames || s.hostname).map(cleanHostName).filter(Boolean))],
        tlsCertFile: String(s.tls_cert_file || "").trim(),
        tlsKeyFile: String(s.tls_key_file || "").trim(),
        branding: PROFILE_RE.test(branding) ? branding : "",
        allowedDomains: list(s.allowed_domains),
      };
    })
    .filter((h) => h.names.length > 0);
}

/** The host whose names match `name`: an exact name first, then a "*.domain" wildcard (one label). */
export function findHost(hosts, name) {
  const n = cleanHostName(name);
  if (!n || !hosts?.length) return null;
  const exact = hosts.find((h) => h.names.includes(n));
  if (exact) return exact;
  const dot = n.indexOf(".");
  if (dot < 0) return null;
  const wild = `*${n.slice(dot)}`;
  return hosts.find((h) => h.names.includes(wild)) || null;
}

/** May an address in `domain` log in through `host`? No host, or no list, means yes. */
export function domainAllowed(host, domain) {
  if (!host || !host.allowedDomains.length) return true;
  return host.allowedDomains.includes(String(domain || "").toLowerCase());
}

/**
 * Build one TLS context per host that has a certificate. A host whose files cannot be read
 * is reported and skipped, so its names get the default certificate instead of breaking
 * the listener. Returns Map<hostKey, SecureContext>.
 */
export function loadHostContexts(hosts, { resolve = (p) => p, minVersion = "TLSv1.2", log = console.error } = {}) {
  const out = new Map();
  for (const h of hosts || []) {
    if (!h.tlsCertFile && !h.tlsKeyFile) continue;
    try {
      const cert = fs.readFileSync(resolve(h.tlsCertFile));
      const key = fs.readFileSync(resolve(h.tlsKeyFile));
      out.set(h.key, tls.createSecureContext({ cert, key, minVersion }));
    } catch (e) {
      log(`[hosts] ${h.key}: certificate not loaded, using the default one (${String(e?.message || e).slice(0, 160)})`);
    }
  }
  return out;
}

/** An SNICallback for tls servers: the host's context, or the server's default one. */
export function makeSniCallback(hosts, contexts) {
  return (servername, cb) => {
    const h = findHost(hosts, servername);
    cb(null, (h && contexts.get(h.key)) || undefined);
  };
}

/** Subject, names and expiry of a PEM certificate file, for the admin page. */
export function certInfo(file, now = Date.now()) {
  try {
    const x = new crypto.X509Certificate(fs.readFileSync(file));
    const validTo = new Date(x.validTo);
    return {
      subject: (x.subject.match(/CN=([^\n,]+)/) || [])[1] || "",
      names: String(x.subjectAltName || "").split(",").map((s) => s.trim().replace(/^DNS:/, "")).filter(Boolean),
      validTo: validTo.toISOString(),
      daysLeft: Math.floor((validTo.getTime() - now) / 86400000),
      error: "",
    };
  } catch (e) {
    return { subject: "", names: [], validTo: "", daysLeft: null, error: String(e?.code || e?.message || e).slice(0, 120) };
  }
}
