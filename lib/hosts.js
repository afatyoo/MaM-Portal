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

/**
 * The live set of per-host certificates. Listeners take `sniCallback` once at start; a
 * reload swaps the contexts behind it, so new or renewed certificates apply to the next
 * handshake without a restart and without dropping open connections.
 */
export class HostRegistry {
  constructor() {
    this.hosts = [];
    this.contexts = new Map();
    this.sniCallback = (servername, cb) => {
      const h = findHost(this.hosts, servername);
      cb(null, (h && this.contexts.get(h.key)) || undefined);
    };
  }
  load(hosts, opts) {
    const contexts = loadHostContexts(hosts, opts);
    this.hosts = hosts || [];
    this.contexts = contexts;
    return contexts.size;
  }
}
export const hostRegistry = new HostRegistry();

export class HostError extends Error {}
const DOMAIN_RE = new RegExp(`^(?:${LABEL}\\.)+${LABEL}$`);
export const HOST_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_PEM = 64 * 1024;

/**
 * Check an admin's host form. `others` are the other configured hosts, so a name can't
 * be claimed twice. Returns { names, branding, allowedDomains }.
 */
export function validateHostFields(input, others = []) {
  const names = [...new Set(list(Array.isArray(input?.hostnames) ? input.hostnames.join(",") : input?.hostnames))];
  if (!names.length) throw new HostError("Isi minimal satu hostname");
  for (const n of names) if (cleanHostName(n) !== n) throw new HostError(`Hostname tidak valid: ${n}`);
  for (const o of others) {
    const clash = names.find((n) => o.names.includes(n));
    if (clash) throw new HostError(`${clash} sudah dipakai di ${o.key}`);
  }
  const branding = String(input?.branding || "").trim().toLowerCase();
  if (branding && !PROFILE_RE.test(branding)) throw new HostError("Nama profil branding hanya boleh a-z, 0-9, _ dan -");
  const allowedDomains = [...new Set(list(Array.isArray(input?.allowed_domains) ? input.allowed_domains.join(",") : input?.allowed_domains))];
  for (const d of allowedDomains) if (!DOMAIN_RE.test(d)) throw new HostError(`Domain tidak valid: ${d}`);
  return { names, branding, allowedDomains };
}

/**
 * Check an uploaded certificate and key before they are saved: both parse, the key belongs
 * to the certificate, it is valid now, and it covers every hostname of the host.
 * Returns the PEM texts, normalised.
 */
export function checkCertKey(certPem, keyPem, names, now = Date.now()) {
  const cert = String(certPem || "").trim(), key = String(keyPem || "").trim();
  if (!cert || !key) throw new HostError("Sertifikat dan private key harus diisi berdua");
  if (cert.length > MAX_PEM || key.length > MAX_PEM) throw new HostError("File sertifikat atau key terlalu besar");
  if (!/-----BEGIN CERTIFICATE-----/.test(cert)) throw new HostError("Sertifikat harus format PEM (-----BEGIN CERTIFICATE-----)");
  if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) throw new HostError("Key harus format PEM (-----BEGIN PRIVATE KEY-----)");
  let x, k;
  try { x = new crypto.X509Certificate(cert); } catch { throw new HostError("Sertifikat tidak bisa dibaca"); }
  try { k = crypto.createPrivateKey(key); } catch { throw new HostError("Private key tidak bisa dibaca (key berpassword tidak didukung)"); }
  if (!x.checkPrivateKey(k)) throw new HostError("Private key tidak cocok dengan sertifikat");
  if (new Date(x.validFrom).getTime() > now) throw new HostError("Sertifikat belum berlaku");
  if (new Date(x.validTo).getTime() <= now) throw new HostError("Sertifikat sudah expired");
  for (const n of names) {
    const probe = n.startsWith("*.") ? `wildcard-probe${n.slice(1)}` : n;
    if (!x.checkHost(probe)) throw new HostError(`Sertifikat tidak mencakup ${n}`);
  }
  try { tls.createSecureContext({ cert, key }); } catch (e) { throw new HostError(`Sertifikat ditolak TLS: ${String(e?.message || e).slice(0, 120)}`); }
  return { cert: cert + "\n", key: key + "\n" };
}
