// Shared building blocks for the IMAPS / POP3S / SMTPS / submission login-routing proxy.
// Credentials are only held in memory for the duration of a login and are never logged.
import tls from "tls";
import net from "net";
import fs from "fs";
import path from "path";
import { RouteCache } from "./route-cache.js";
import { FailLimiter } from "../lib/fail-limiter.js";
import { createLoginLimiter } from "../lib/security.js";
import { findHost, domainAllowed } from "../lib/hosts.js";


export { FailLimiter };

export class ProtoError extends Error {}

/**
 * Hard cap on commands a connection may send before it is authenticated. Without it
 * a client can keep a pre-login slot forever: every command resets the pre-login
 * timeout, and commands that fail to parse never touched the bad-command counter.
 */
export const MAX_PRELOGIN_COMMANDS = 200;

export const EMAIL_RE = /^[A-Za-z0-9._%+\-=']{1,128}@[A-Za-z0-9.-]{1,253}$/;

/** Buffered line/byte reader over a socket, used only before login. */
export class LineReader {
  constructor(sock, { maxLine = 8192 } = {}) {
    this.sock = sock;
    this.maxLine = maxLine;
    this.buf = Buffer.alloc(0);
    this.closed = false;
    this.waiter = null;
    this.maxBuffer = maxLine * 4;
    this.onData = (d) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
      // Unread data piling up (e.g. a client flooding while we wait on a backend): drop the connection.
      if (this.buf.length > this.maxBuffer) { this.closed = true; sock.destroy(); }
      this._wake();
    };
    this.onEnd = () => { this.closed = true; this._wake(); };
    sock.on("data", this.onData);
    sock.on("end", this.onEnd);
    sock.on("close", this.onEnd);
    sock.on("error", this.onEnd);
  }

  _wake() { const w = this.waiter; this.waiter = null; if (w) w(); }

  async _wait() {
    if (this.closed) throw new ProtoError("connection closed");
    await new Promise((r) => { this.waiter = r; });
  }

  async readLine() {
    for (;;) {
      const i = this.buf.indexOf(10);
      if (i >= 0) {
        if (i > this.maxLine) throw new ProtoError("line too long");
        const line = this.buf.subarray(0, i).toString("utf8").replace(/\r$/, "");
        this.buf = this.buf.subarray(i + 1);
        return line;
      }
      if (this.buf.length > this.maxLine) throw new ProtoError("line too long");
      await this._wait();
    }
  }

  async readBytes(n) {
    while (this.buf.length < n) await this._wait();
    const b = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return b;
  }

  /** Stop reading and hand back whatever was buffered but not consumed. */
  detach() {
    this.sock.off("data", this.onData);
    this.sock.off("end", this.onEnd);
    this.sock.off("close", this.onEnd);
    this.sock.off("error", this.onEnd);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

export function cleanIp(a) {
  return String(a || "").replace(/^::ffff:/i, "");
}

/** Concurrent connection limits (per IP and total). */
export class ConnLimiter {
  constructor(perIp, maxTotal) { this.perIp = perIp; this.maxTotal = maxTotal; this.m = new Map(); this.total = 0; }
  acquire(ip) {
    const n = this.m.get(ip) || 0;
    if ((this.maxTotal > 0 && this.total >= this.maxTotal) || (this.perIp > 0 && n >= this.perIp)) return false;
    this.m.set(ip, n + 1);
    this.total++;
    return true;
  }
  release(ip) {
    const n = (this.m.get(ip) || 1) - 1;
    if (n <= 0) this.m.delete(ip); else this.m.set(ip, n);
    this.total = Math.max(0, this.total - 1);
  }
}

const toBool = (v, d = false) => (v === undefined || v === null || v === "" ? d : String(v).toLowerCase() === "true");
const toNum = (v, d) => {
  if (v === undefined || v === null || v === "") return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/**
 * The hostname shows up in greetings and in EHLO to a backend, so it has to be a
 * plain protocol token: no control characters, no spaces.
 */
export function cleanHostname(v, fallback = "localhost") {
  const s = String(v ?? "").replace(/[^\x21-\x7e]/g, "").slice(0, 253);
  return s || fallback;
}

/** Parse the [MAIL] section of config.ini. */
export function parseMailSection(cfg) {
  const m = (cfg && cfg.MAIL) || {};
  return {
    enabled: toBool(m.enabled),
    bindHost: String(m.bind_host || "0.0.0.0").trim(),
    hostname: cleanHostname(m.hostname),
    imapsPort: toNum(m.imaps_port, 993),
    pop3sPort: toNum(m.pop3s_port, 995),
    smtpsPort: toNum(m.smtps_port, 465),
    // STARTTLS submission; off unless set, so an upgrade never opens a new port by itself.
    submissionPort: toNum(m.submission_port, 0),
    tlsCertFile: String(m.tls_cert_file || "certs/mail.crt").trim(),
    tlsKeyFile: String(m.tls_key_file || "certs/mail.key").trim(),
    sendOriginatingIp: toBool(m.send_originating_ip, true),
    maxConnPerIp: toNum(m.max_conn_per_ip, 20),
    maxConnTotal: toNum(m.max_conn_total, 2000),
    preloginTimeoutSec: toNum(m.prelogin_timeout_sec, 60),
    idleTimeoutSec: toNum(m.idle_timeout_sec, 35 * 60),
    backendTimeoutSec: toNum(m.backend_timeout_sec, 15),
    handshakeTimeoutSec: toNum(m.handshake_timeout_sec, 30),
    authFailPerIp: toNum(m.auth_fail_per_ip, 10),
    authFailPerUser: toNum(m.auth_fail_per_user, 5),
    authFailPerUserGlobal: toNum(m.auth_fail_per_user_global, 50),
    preloginMaxSec: toNum(m.prelogin_max_sec, 180),
    authFailWindowSec: toNum(m.auth_fail_window_sec, 600),
    failLimiterMaxKeys: toNum(m.fail_limiter_max_keys, 20000),
    routeCacheEnabled: toBool(m.route_cache_enabled, true),
    routeCacheFile: String(m.route_cache_file || "data/mail-route-cache.json").trim(),
    routeCacheTtlDays: toNum(m.route_cache_ttl_days, 90),
    routeCacheMaxEntries: toNum(m.route_cache_max_entries, 50000),
  };
}

/** Per-backend mail settings from a [MaMKey_N] section. */
export function parseServerMail(s, serverUrl) {
  let urlHost = "";
  try { urlHost = new URL(serverUrl).hostname; } catch { /* ignore */ }
  const host = String(s.mail_host || urlHost).trim();
  return {
    host,
    servername: String(s.mail_servername || host).trim(),
    imapPort: toNum(s.imap_port, 993),
    pop3Port: toNum(s.pop3_port, 995),
    smtpPort: toNum(s.smtps_port, 465),
  };
}

export function resolvePath(baseDir, p) {
  return path.isAbsolute(p) ? p : path.join(baseDir, p);
}

/** Open a verified TLS connection to a backend. */
export function connectTls({ host, port, servername, caFile, insecureTls, baseDir, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const opts = { host, port, minVersion: "TLSv1.2", rejectUnauthorized: !insecureTls };
    if (servername && !net.isIP(servername)) opts.servername = servername;
    if (servername) opts.checkServerIdentity = (_h, cert) => tls.checkServerIdentity(servername, cert);
    if (caFile) opts.ca = fs.readFileSync(resolvePath(baseDir, caFile));
    const s = tls.connect(opts);
    const t = setTimeout(() => { s.destroy(); reject(new Error("backend connect timeout")); }, timeoutMs);
    s.once("secureConnect", () => { clearTimeout(t); resolve(s); });
    s.once("error", (e) => { clearTimeout(t); reject(e); });
  });
}

/** Decode a SASL PLAIN response. Rejects proxy-authorization as someone else. */
export function decodePlain(b64) {
  const s = String(b64 || "").trim();
  if (s.length > 4096 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  const parts = Buffer.from(s, "base64").toString("utf8").split("\0");
  if (parts.length !== 3) return null;
  const [authz, user, pass] = parts;
  if (!user || !pass) return null;
  if (authz && authz !== user) return null;
  return { user, pass };
}

export function decodeB64(s) {
  const t = String(s || "").trim();
  if (t.length > 4096 || !/^[A-Za-z0-9+/]*={0,2}$/.test(t)) return null;
  return Buffer.from(t, "base64").toString("utf8");
}

/**
 * Log of failed TLS handshakes. Anyone who can reach a mail port can cause these without
 * logging in, so the log must neither grow without bound nor push real login history out
 * of the rotated file: each address gets a few lines per window, the whole proxy gets a
 * fixed budget, and what was dropped is reported once as a count.
 */
export class HandshakeLog {
  constructor({ write, perIp = 5, global = 100, windowMs = 60_000, maxKeys = 20_000 }) {
    this.write = write;
    this.perIp = perIp;
    this.global = global;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.counts = new Map();
    this.total = 0;
    this.suppressed = 0;
    this.start = 0;
  }

  get size() { return this.counts.size; }

  /** Report what was dropped and start a new window once the current one is over. */
  flush(now = Date.now()) {
    if (this.start && now - this.start < this.windowMs) return;
    if (this.suppressed > 0) {
      this.write({ timestamp: new Date(now).toISOString(), scope: "mail", result: "fail", reason: "tls_client_error_suppressed", count: this.suppressed });
    }
    this.counts.clear();
    this.total = 0;
    this.suppressed = 0;
    this.start = now;
  }

  /** Returns true when the entry was written, false when it was dropped. */
  record(proto, ip, error, now = Date.now()) {
    this.flush(now);
    const key = String(ip || "");
    const n = this.counts.get(key) || 0;
    if (this.total >= this.global || n >= this.perIp || (n === 0 && this.counts.size >= this.maxKeys)) {
      this.suppressed++;
      return false;
    }
    this.counts.set(key, n + 1);
    this.total++;
    this.write({ timestamp: new Date(now).toISOString(), scope: "mail", proto, ip: key, result: "fail", reason: "tls_client_error", error: String(error?.message || error).slice(0, 160) });
    return true;
  }
}

const randomDelay = () => new Promise((r) => setTimeout(r, 1000 + Math.floor(Math.random() * 2000)));

/**
 * Shared runtime state for all listeners.
 * deps: { getConfig, findCandidates, normalizeEmail, log, baseDir, connectBackend?, delay? }
 */
export function makeContext(deps) {
  const m = deps.getConfig().mail;
  const ctx = {
    ...deps,
    hostname: m.hostname,
    sendOriginatingIp: m.sendOriginatingIp,
    preloginMs: m.preloginTimeoutSec * 1000,
    idleMs: m.idleTimeoutSec * 1000,
    backendMs: m.backendTimeoutSec * 1000,
    maxLine: 8192,
    handshakeMs: Math.max(1, m.handshakeTimeoutSec) * 1000,
    conns: new ConnLimiter(m.maxConnPerIp, m.maxConnTotal),
    preloginMaxMs: m.preloginMaxSec * 1000,
    limiter: createLoginLimiter({
      perIp: m.authFailPerIp,
      perAccount: m.authFailPerUser,
      perAccountTotal: m.authFailPerUserGlobal,
      windowSec: m.authFailWindowSec,
      maxKeys: m.failLimiterMaxKeys,
    }),
    delay: deps.delay || randomDelay,
  };
  const tlsLog = new HandshakeLog({ write: (e) => { if (typeof deps.log === "function") deps.log(e); } });
  ctx.logTlsError = (proto, ip, err) => tlsLog.record(proto, ip, err);
  ctx.flushTlsLog = () => tlsLog.flush();
  if (m.routeCacheEnabled) {
    ctx.cache = deps.cache || new RouteCache({
      file: deps.cacheFile !== undefined ? deps.cacheFile : resolvePath(deps.baseDir || ".", m.routeCacheFile),
      ttlMs: m.routeCacheTtlDays > 0 ? m.routeCacheTtlDays * 86400000 : 0,
      maxEntries: m.routeCacheMaxEntries,
      log: deps.log,
    });
  } else {
    ctx.cache = null;
  }
  ctx.connectBackend = deps.connectBackend || ((s, proto) => connectTls({
    host: s.mail.host,
    servername: s.mail.servername,
    port: { imap: s.mail.imapPort, pop3: s.mail.pop3Port, smtp: s.mail.smtpPort }[proto],
    caFile: s.caFile,
    insecureTls: s.insecureTls,
    baseDir: deps.baseDir,
    timeoutMs: ctx.backendMs,
  }));
  return ctx;
}

/**
 * Pick backends for a user and try `login(sock, server, email)` on each in order.
 * Returns { sock, reader, server, reply } on success, or null.
 */
export async function routeLogin({ ctx, proto, ip, user, password, login, servername }) {
  const started = Date.now();
  const cfg = ctx.getConfig();
  const email = String(ctx.normalizeEmail(user, cfg.defaultDomain) || "").toLowerCase();
  const domain = email.split("@")[1] || "";
  const base = { timestamp: new Date().toISOString(), method: proto, proto, ip, email, domain };
  const record = (result, extra) => ctx.log({ ...base, ...extra, result, ms: Date.now() - started });
  let attempt = null;
  const reject = async (reason, extra = {}, count = true) => {
    if (count) attempt?.fail(); else attempt?.release();
    await ctx.delay();
    record("fail", { server_key: "", ...extra, reason });
    return null;
  };

  // Reserved before talking to any backend, so parallel attempts count too.
  attempt = ctx.limiter.begin(ip, email);
  if (!attempt) return reject("rate_limited", {}, false);
  if (!EMAIL_RE.test(email) || !password || /[\r\n\0]/.test(password)) return reject("invalid_credentials");
  // A hostname bound to some domains (allowed_domains) only serves those.
  const host = findHost(cfg.hosts, servername);
  if (!domainAllowed(host, domain)) return reject("host_domain_not_allowed", { host: host.key });

  try {
    const candidates = ctx.findCandidates(cfg.servers, domain);
    if (!candidates.length) return reject("domain_unmapped");

    // A domain on several servers is the slow case, so try the server that accepted
    // this address last first. A stale entry only costs one extra attempt, and the
    // new answer is cached right after a successful login.
    const cached = ctx.cache && candidates.length > 1 ? ctx.cache.get(email) : null;
    const ordered = cached
      ? [...candidates.filter((s) => s.key === cached), ...candidates.filter((s) => s.key !== cached)]
      : candidates;

    const attempted = [];
    let rejectedByBackend = false;
    for (const s of ordered) {
      attempted.push(s.key);
      let sock;
      try {
        sock = await ctx.connectBackend(s, proto);
      } catch (e) {
        record("fail", { server_key: s.key, reason: "backend_error", error: String(e?.message || e).slice(0, 200) });
        continue;
      }
      try {
        const r = await login(sock, s, email);
        if (r.ok) {
          attempt.success();
          if (ctx.cache && candidates.length > 1) ctx.cache.set(email, s.key);
          record("ok", { server_key: s.key, attempted, cache: cached === s.key ? "hit" : cached ? "stale" : "miss" });
          return { sock, reader: r.reader, server: s, reply: r.reply };
        }
        rejectedByBackend = true;
        sock.destroy();
      } catch (e) {
        sock.destroy();
        record("fail", { server_key: s.key, reason: "backend_error", error: String(e?.message || e).slice(0, 200) });
      }
    }
    if (!rejectedByBackend) return reject("backend_unavailable", { attempted }, false);
    return reject("auth_failed", { server_key: attempted.at(-1), attempted });
  } finally {
    attempt.release();
  }
}

/** After login: hand both sockets over to a raw bidirectional pipe. */
export function splice(ctx, client, clientReader, backend, backendReader) {
  const cRest = clientReader.detach();
  const bRest = backendReader.detach();
  clearTimeout(client.preloginDeadline);
  backend.setTimeout(0);
  client.setTimeout(ctx.idleMs, () => client.destroy());
  if (bRest.length) client.write(bRest);
  if (cRest.length) backend.write(cRest);
  const kill = () => { client.destroy(); backend.destroy(); };
  client.on("close", kill);
  backend.on("close", kill);
  client.on("error", kill);
  backend.on("error", kill);
  client.pipe(backend);
  backend.pipe(client);
}

/** Accept a client connection: apply connection limits and pre-login timeout, run the protocol handler. */
export function handleConnection(sock, handler, ctx) {
  const ip = cleanIp(sock.remoteAddress);
  sock.on("error", () => {});
  if (!ctx.conns.acquire(ip)) { sock.destroy(); return; }
  let released = false;
  sock.on("close", () => { if (!released) { released = true; ctx.conns.release(ip); } });
  sock.setTimeout(ctx.preloginMs, () => sock.destroy());
  // The socket timeout only measures silence; this one bounds the whole pre-login phase.
  if (ctx.preloginMaxMs > 0) {
    sock.preloginDeadline = setTimeout(() => sock.destroy(), ctx.preloginMaxMs);
    sock.once("close", () => clearTimeout(sock.preloginDeadline));
  }
  Promise.resolve()
    .then(() => handler(sock, ip, ctx))
    .catch(() => sock.destroy());
}
