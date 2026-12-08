import express from "express";
import fs from "fs";
import path from "path";
import ini from "ini";
import crypto from "crypto";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import session from "express-session";
import FileStoreFactory from "session-file-store";
import bcrypt from "bcryptjs";
import { Agent } from "undici";
import http from "http";
import https from "https";
import { fileURLToPath } from "url";
import { parseMailSection, parseServerMail } from "./mail/common.js";
import { startMailProxy, mailStatus } from "./mail/index.js";
import { createLoginLimiter, ensureFirstAdmin } from "./lib/security.js";
import { appendJsonl, tailJsonl } from "./lib/jsonl-log.js";
import { csrfGuard, resolveSessionSecret } from "./lib/web-guard.js";
import { needsTwoFactor, zxLogin, zxValidateOtp, normalizeOtpInput, PendingOtpStore } from "./lib/carbonio-auth.js";
import { parseAuthResponse, isFullLogin, zimbraVerifyCode } from "./lib/zimbra-2fa.js";
import { parseHosts, findHost, domainAllowed, hostRegistry, certInfo, PROFILE_RE, HOST_PREFIX, HOST_ID_RE, HostError, validateHostFields, checkCertKey } from "./lib/hosts.js";
import { BrandingStore, BrandingError, ASSET_KINDS, isKind, renderLoginPage, brandingPayload, DEFAULTS as BRANDING_DEFAULTS } from "./lib/branding.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const LOG_FILE = process.env.LOG_FILE || path.join(DATA_DIR, "login_attempts.jsonl");
const ADMIN_FILE = process.env.ADMIN_FILE || path.join(DATA_DIR, "admin_users.json");

// Default admin (untuk dev). Bisa dioverride via ENV.
const DEFAULT_ADMIN_USER = process.env.DEFAULT_ADMIN_USER || "admin";
const DEFAULT_ADMIN_PASS = process.env.DEFAULT_ADMIN_PASS || "";

function ensureDataFiles() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, "", "utf8");
  if (!fs.existsSync(ADMIN_FILE)) fs.writeFileSync(ADMIN_FILE, JSON.stringify({ users: [] }, null, 2), "utf8");
}
ensureDataFiles();

async function ensureDefaultAdminExists() {
  const db = readAdminDb(ADMIN_FILE);
  const created = await ensureFirstAdmin({
    db,
    username: DEFAULT_ADMIN_USER,
    password: DEFAULT_ADMIN_PASS,
    dataDir: DATA_DIR,
    hash: (p) => bcrypt.hash(p, 12),
  });
  if (created) {
    writeAdminDb(ADMIN_FILE, db);
    console.log(created.generated
      ? `Admin "${created.username}" dibuat. Password awal ada di ${created.passwordFile} (hapus setelah diganti).`
      : `Admin "${created.username}" dibuat dengan password dari DEFAULT_ADMIN_PASS.`);
    return;
  }
  // Older installs may still carry the former built-in password.
  for (const u of db.users) {
    if (await bcrypt.compare("admin", u.password_hash || "")) {
      console.warn(`⚠️  Admin "${u.username}" masih memakai password "admin". Ganti sekarang.`);
    }
  }
}

function getConfigPath() {
  return process.env.CONFIG_PATH || path.join(__dirname, "config.ini");
}

function readIniConfig() {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) throw new Error(`config.ini tidak ditemukan di ${cfgPath}. Copy config.sample.ini -> config.ini`);
  const text = fs.readFileSync(cfgPath, "utf-8");
  const obj = ini.parse(text);
  return { cfgPath, obj };
}

function writeIniConfig(cfgPath, obj) {
  // NOTE: ini.stringify tidak menjaga komentar/format. Ini trade-off demi mudah dimaintain via admin UI.
  const out = ini.stringify(obj);
  fs.writeFileSync(cfgPath, out, "utf-8");
}

function loadConfig() {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) throw new Error(`config.ini tidak ditemukan di ${cfgPath}. Copy config.sample.ini -> config.ini`);
  const cfg = ini.parse(fs.readFileSync(cfgPath, "utf-8"));

  const defaultDomain = (cfg.DEFAULT?.default_domain || "").trim();

  const web = cfg.WEB || {};
  const httpsEnabled = String(process.env.HTTPS_ENABLED || web.https_enabled || "false").toLowerCase() === "true";
  const httpPort = Number(process.env.PORT || web.http_port || 8080);
  const httpsPort = Number(process.env.HTTPS_PORT || web.https_port || 8443);
  const tlsKeyFile = process.env.TLS_KEY_FILE || web.tls_key_file || path.join(__dirname, "certs/server.key");
  const tlsCertFile = process.env.TLS_CERT_FILE || web.tls_cert_file || path.join(__dirname, "certs/server.crt");

  const bindHost = String(process.env.BIND_HOST || web.bind_host || "").trim();
  const trustProxy = String(web.trust_proxy ?? "").trim();
  const numberOr = (v, d) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
  const loginLimits = {
    perIp: numberOr(web.login_fail_per_ip, 20),
    perAccount: numberOr(web.login_fail_per_user, 5),
    windowSec: numberOr(web.login_fail_window_sec, 600),
  };

  const admin = cfg.ADMIN || {};
  const adminSessionSecret = process.env.ADMIN_SESSION_SECRET || admin.session_secret || "CHANGE_ME_SESSION_SECRET";
  const adminBasePath = (admin.base_path || "/admin").trim().replace(/\/+$/, "") || "/admin";

  const servers = Object.keys(cfg)
    .filter(k => k.startsWith("MaMKey_"))
    .map((key) => {
      const s = cfg[key] || {};
      const domains = (s.domains || "").split(",").map(d => d.trim().toLowerCase()).filter(Boolean);
      return {
        key,
        name: s.name || key,
        server: (s.server || "").replace(/\/+$/, ""),
        domains,
        preauthkey: (s.preauthkey || "").trim(),
        soapPath: (s.soap_path || "/service/soap").trim(),
        preauthPath: (s.preauth_path || "/service/preauth").trim(),
        caFile: (s.ca_file || "").trim(),
        insecureTls: String(s.insecure_tls || "false").toLowerCase() === "true",
        mail: parseServerMail(s, s.server || ""),
      };
    })
    .filter(s => s.server && s.preauthkey && s.domains.length > 0);

  const mail = parseMailSection(cfg);
  const hosts = parseHosts(cfg);

  return { hosts, bindHost, trustProxy, loginLimits, defaultDomain, servers, httpsEnabled, httpPort, httpsPort, tlsKeyFile, tlsCertFile, adminSessionSecret, adminBasePath, mail };
}

function parseDomains(domainsStr) {
  return String(domainsStr || "")
    .split(",")
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
}

function maskKey(k) {
  const s = String(k || "");
  if (!s) return "";
  if (s.length <= 6) return "******";
  return s.slice(0, 3) + "..." + s.slice(-3);
}

function normalizeEmail(username, defaultDomain) {
  const u = String(username || "").trim();
  if (!u) return "";
  if (u.includes("@")) return u;
  return defaultDomain ? `${u}@${defaultDomain}` : u;
}

function findCandidates(servers, domain) {
  const d = (domain || "").toLowerCase();
  return [
    ...servers.filter(s => s.domains.includes(d)),
    ...servers.filter(s => s.domains.includes("*"))
  ];
}

function computePreauth({ account, by="name", expires="0", timestamp }, key) {
  const authstr = `${account}|${by}|${expires}|${timestamp}`;
  return crypto.createHmac("sha1", Buffer.from(key, "utf8")).update(authstr, "utf8").digest("hex");
}

function escapeXml(s) {
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&apos;");
}

function readAdminDb(file) {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  j.users = j.users || [];
  return j;
}
function writeAdminDb(file, db) { fs.writeFileSync(file, JSON.stringify(db, null, 2), "utf8"); }

function computeStats(entries) {
  const total = entries.length;
  const ok = entries.filter(e => e.result==="ok").length;
  const fail = total - ok;

  const byServer = {};
  const byDomain = {};
  for (const e of entries) {
    byServer[e.server_key || "unknown"] = (byServer[e.server_key || "unknown"] || 0) + 1;
    byDomain[e.domain || "unknown"] = (byDomain[e.domain || "unknown"] || 0) + 1;
  }

  const now = Date.now();
  const last24 = entries.filter(e => (now - Date.parse(e.timestamp)) <= 24*3600*1000);
  const last24_total = last24.length;
  const last24_ok = last24.filter(e => e.result==="ok").length;

  return {
    total, ok, fail,
    last24_total,
    last24_ok,
    last24_fail: last24_total - last24_ok,
    byServer, byDomain
  };
}

const SOAP_TIMEOUT_MS = Number(process.env.SOAP_TIMEOUT_MS || 15_000);
const dispatchers = new Map(); // one TLS agent per CA setting, reused across requests

function makeDispatcher({ caFile, insecureTls }) {
  if (!caFile && !insecureTls) return undefined;
  const caPath = !caFile ? "" : path.isAbsolute(caFile) ? caFile : path.join(__dirname, caFile);
  const key = `${caPath}|${caPath ? fs.statSync(caPath).mtimeMs : 0}|${!!insecureTls}`;
  let agent = dispatchers.get(key);
  if (!agent) {
    const connect = {};
    if (caPath) connect.ca = fs.readFileSync(caPath);
    // Per-request (lebih aman dibanding set env global)
    if (insecureTls) connect.rejectUnauthorized = false;
    agent = new Agent({ connect });
    dispatchers.set(key, agent);
  }
  return agent;
}

async function soapAuth({ server, soapPath, account, password, caFile, insecureTls }) {
  const url = server + soapPath;
  const body = `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope">` +
    `<soap:Header><context xmlns="urn:zimbra"><format type="xml"/></context></soap:Header>` +
    `<soap:Body><AuthRequest xmlns="urn:zimbraAccount">` +
    `<account by="name">${escapeXml(account)}</account>` +
    `<password>${escapeXml(password)}</password>` +
    `</AuthRequest></soap:Body></soap:Envelope>`;

  const dispatcher = makeDispatcher({ caFile, insecureTls });

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": 'application/soap+xml; charset="utf-8"', "Accept": "application/soap+xml, text/xml" },
    body,
    dispatcher,
    signal: AbortSignal.timeout(SOAP_TIMEOUT_MS)
  });
  const text = await res.text();
  // A Zimbra 2FA account gets a token for the right password too, but only a temporary
  // one for the code step. It must never count as a login.
  const parsed = parseAuthResponse(text);
  const ok = res.ok && isFullLogin(text);
  const twoFactorToken = res.ok && parsed.twoFactorRequired && parsed.token ? parsed.token : "";
  return { ok, status: res.status, text, twoFactorToken };
}

const app = express();
app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cookieParser());
// Image uploads come as base64 in JSON, and host forms carry PEM certificates, so those
// routes need a bigger limit than the rest of the API. They parse their own body, and
// only after the admin check.
const smallJson = express.json({ limit: "100kb" });
const ownBody = (p) => p.startsWith("/api/admin/branding/assets/") || /^\/api\/admin\/hosts(\/|$)/.test(p);
app.use((req, res, next) => (ownBody(req.path) ? next() : smallJson(req, res, next)));
app.use(express.urlencoded({ extended: true }));
app.use("/api/admin", csrfGuard);

const FileStore = FileStoreFactory(session);
const cfg0 = loadConfig();
// Behind a reverse proxy every client would otherwise share the proxy's address.
// A number is a hop count; anything else is an Express "trust proxy" value such as "loopback".
if (cfg0.trustProxy && cfg0.trustProxy !== "false") {
  app.set("trust proxy", /^\d+$/.test(cfg0.trustProxy) ? Number(cfg0.trustProxy) : cfg0.trustProxy);
}
const webLimiter = createLoginLimiter(cfg0.loginLimits);
const adminLimiter = createLoginLimiter(cfg0.loginLimits);
setInterval(() => { webLimiter.sweep(); adminLimiter.sweep(); }, 60_000).unref?.();
const tooMany = (res) => res.status(429).json({ error: "Terlalu banyak percobaan login. Coba lagi nanti." });
let mailCtx = null;


const HANDOFF_TTL_MS = Number(process.env.HANDOFF_TTL_MS || 60_000);
const HANDOFF_COOKIE = "mam_handoff";
const HANDOFF_STORE = new Map(); // token -> { nonce, actionUrl, fields, expiresAt }

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of HANDOFF_STORE.entries()) {
    if (!v || v.expiresAt <= now) HANDOFF_STORE.delete(k);
  }
}, 30_000).unref?.();

const OTP_COOKIE = "mam_otp";
const OTP_PENDING = new PendingOtpStore({ ttlMs: Number(process.env.OTP_TTL_MS || 300_000) });
setInterval(() => OTP_PENDING.sweep(), 30_000).unref?.();

app.use(session({
  store: new FileStore({ path: path.join(DATA_DIR, "sessions") }),
  secret: resolveSessionSecret(cfg0.adminSessionSecret, DATA_DIR),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: cfg0.httpsEnabled ? true : "auto", maxAge: 8*60*60*1000 }
}));

const branding = new BrandingStore(DATA_DIR);
// Per-host branding profiles live in data/branding-profiles/<name>/, next to the default one.
const brandingProfiles = new Map();
function brandingStore(profile) {
  if (!profile) return branding;
  if (!PROFILE_RE.test(profile)) return null;
  if (!brandingProfiles.has(profile)) brandingProfiles.set(profile, new BrandingStore(path.join(DATA_DIR, "branding-profiles", profile)));
  return brandingProfiles.get(profile);
}
/** The host section for this request's Host header, or null. */
const requestHost = (req) => findHost(loadConfig().hosts, req.hostname);
/** Branding for the hostname the visitor used; the default when the host has no profile. */
const brandingFor = (req) => brandingStore(requestHost(req)?.branding || "") || branding;

// The login page is rendered with the white-label settings so the first paint already has them.
app.get(["/", "/index.html"], (req, res, next) => {
  try {
    const html = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
    res.set("Cache-Control", "no-cache");
    res.type("html").send(renderLoginPage(html, brandingFor(req)));
  } catch (e) {
    next(e);
  }
});

// Uploaded images. The name comes from a fixed list, never from the request, and the
// response cannot run script even if a file somehow were not an image.
app.get("/branding/:kind", (req, res) => {
  const a = isKind(req.params.kind) ? brandingFor(req).asset(req.params.kind) : null;
  if (!a) return res.status(404).end();
  let data;
  try { data = fs.readFileSync(a.file); } catch { return res.status(404).end(); }
  res.set({
    "Content-Type": a.mime,
    "Cache-Control": "public, max-age=300",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  });
  res.end(data);
});

app.use("/", express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

// Convenience: beberapa orang kebiasaan buka /login
app.get("/login", (req, res) => res.redirect("/"));

// Pastikan /admin tanpa trailing slash tetap nyambung
app.get(cfg0.adminBasePath, (req, res) => res.redirect(cfg0.adminBasePath + "/"));

app.get("/api/health", (req,res)=>res.json({status:"ok", timestamp:new Date().toISOString()}));
app.get("/api/servers", requireAdmin, (req,res)=>{
  const {servers} = loadConfig();
  res.json({ servers: servers.map(s=>({key:s.key,name:s.name,server:s.server,domains:s.domains}))});
});

app.post("/api/login", async (req,res)=>{
  const started = Date.now();
  const base = {
    timestamp: new Date().toISOString(),
    method: "password",
    ip: req.ip,
    ua: req.headers["user-agent"] || ""
  };

  const logOk = (payload) => appendJsonl(LOG_FILE, { ...base, ...payload, result: "ok", ms: Date.now() - started });
  const logFail = (payload) => appendJsonl(LOG_FILE, { ...base, ...payload, result: "fail", ms: Date.now() - started });

  let attempt = null;
  try{
    const {defaultDomain, servers} = loadConfig();
    const username = req.body.username ?? req.body.email ?? "";
    const password = req.body.password ?? "";

    const email = normalizeEmail(username, defaultDomain);
    const domain = (email.split("@")[1] || "").toLowerCase();

    if(!email || !password){
      logFail({ email, domain, server_key: "", reason: "missing_credentials" });
      return res.status(400).json({error:"username/password wajib diisi"});
    }
    if(!domain){
      logFail({ email, domain: "", server_key: "", reason: "invalid_email" });
      return res.status(400).json({error:"format email tidak valid"});
    }

    // A hostname bound to some domains only serves those (see [MaMHost_*] allowed_domains).
    const host = requestHost(req);
    if(!domainAllowed(host, domain)){
      logFail({ email, domain, server_key: "", reason: "host_domain_not_allowed", host: host.key });
      return res.status(403).json({error:"Akun dengan domain ini tidak bisa login lewat alamat ini."});
    }

    const forcedKey = (req.body.server_key || "").trim();
    let candidates = findCandidates(servers, domain);

    if(forcedKey){
      const forced = servers.find(s=>s.key===forcedKey);
      if(!forced){
        logFail({ email, domain, server_key: forcedKey, reason: "unknown_server_key" });
        return res.status(400).json({error:`server_key ${forcedKey} tidak dikenal`});
      }
      candidates = [forced];
    }

    if(!candidates.length){
      logFail({ email, domain, server_key: "", reason: "domain_unmapped" });
      return res.status(400).json({error:`Domain ${domain} belum dipetakan ke Server manapun`});
    }

    attempt = webLimiter.begin(req.ip, email);
    if(!attempt){
      logFail({ email, domain, server_key: "", reason: "rate_limited" });
      return tooMany(res);
    }

    const attempted = [];
    let rejected = false;
    let lastErr = "";

    for(const s of candidates){
      attempted.push(s.key);

      let auth;
      try{
        auth = await soapAuth({server:s.server, soapPath:s.soapPath, account:email, password, caFile:s.caFile, insecureTls:s.insecureTls});
      }catch(err){
        lastErr = String(err?.message || err || "").slice(0, 200);
        logFail({ email, domain, server_key: s.key, reason: "soap_error", error: lastErr });
        continue;
      }

      // Zimbra with 2FA: right password, but the token is only good for the code step.
      if(auth.twoFactorToken){
        const { id, nonce } = OTP_PENDING.create({ kind: "zimbra", email, domain, serverKey: s.key, tempToken: auth.twoFactorToken, otp: [] });
        res.cookie(OTP_COOKIE, nonce, { httpOnly: true, sameSite: "strict", secure: req.secure, path: "/api/login/otp", maxAge: OTP_PENDING.ttlMs });
        attempt.release();
        appendJsonl(LOG_FILE, { ...base, email, domain, server_key: s.key, attempted, result: "otp_required", ms: Date.now() - started });
        return res.json({ otpRequired: true, pendingId: id, otp: [] });
      }

      // Carbonio Enterprise with 2FA: SOAP refuses with "2FA required". Check the password
      // through Carbonio Auth instead and ask the browser for the one-time code.
      if(!auth.ok && needsTwoFactor(auth.text)){
        let zx;
        try{
          zx = await zxLogin({ server:s.server, account:email, password, dispatcher: makeDispatcher(s), timeoutMs: SOAP_TIMEOUT_MS });
        }catch(err){
          lastErr = String(err?.message || err || "").slice(0, 200);
          logFail({ email, domain, server_key: s.key, reason: "otp_login_error", error: lastErr });
          continue;
        }
        if(!zx.ok){ rejected = true; continue; }
        if(!zx.otp.length || !zx.cookie){
          // Password is right but the account has no code generator to ask for.
          attempt.release();
          logFail({ email, domain, server_key: s.key, attempted, reason: "otp_not_enrolled" });
          return res.status(403).json({error:"Akun ini wajib 2FA tetapi belum punya OTP. Hubungi administrator."});
        }
        const { id, nonce } = OTP_PENDING.create({ email, domain, serverKey: s.key, deviceId: zx.deviceId, cookie: zx.cookie, otp: zx.otp });
        res.cookie(OTP_COOKIE, nonce, { httpOnly: true, sameSite: "strict", secure: req.secure, path: "/api/login/otp", maxAge: OTP_PENDING.ttlMs });
        attempt.release(); // neither a failure nor a full login yet
        appendJsonl(LOG_FILE, { ...base, email, domain, server_key: s.key, attempted, result: "otp_required", ms: Date.now() - started });
        return res.json({ otpRequired: true, pendingId: id, otp: zx.otp.length > 1 ? zx.otp : [] });
      }

      if(!auth.ok) rejected = true;
      if(auth.ok){
        attempt.success();
        const handoffUrl = createHandoff(req, res, s, email);
        logOk({ email, domain, server_key: s.key, attempted });
        return res.json({ handoffUrl, server: s.key });
      }
    }

    // Only a backend that answered counts: an outage must not lock users out.
    if(rejected) attempt.fail();
    logFail({ email, domain, server_key: candidates[0]?.key || "unknown", attempted, reason: "auth_failed", error: lastErr });
    return res.status(401).json({error:"Login gagal (user/pass salah atau server tidak bisa diakses)"});
  }catch(e){
    const msg = String(e?.message || e || "").slice(0, 200);
    logFail({ email: req.body?.username || "", domain: "", server_key: "", reason: "internal_error", error: msg });
    console.error(e);
    return res.status(500).json({error:"Internal error"});
  } finally {
    attempt?.release();
  }
});

// Preauth is never sent to the frontend JavaScript: it is kept behind a one-time handoff token.
// When used, the browser is redirected to the backend with preauth in the query string.
function createHandoff(req, res, s, email){
  const ts = Date.now().toString();
  const expires = "0";
  const by = "name";
  const preauth = computePreauth({account:email,by,expires,timestamp:ts}, s.preauthkey);
  const token = crypto.randomBytes(24).toString("hex");
  // Only the browser that logged in may use the link.
  const nonce = crypto.randomBytes(24).toString("hex");
  res.cookie(HANDOFF_COOKIE, nonce, { httpOnly: true, sameSite: "lax", secure: req.secure, path: "/handoff", maxAge: HANDOFF_TTL_MS });
  HANDOFF_STORE.set(token, {
    nonce,
    actionUrl: `${s.server}${s.preauthPath}`,
    fields: { account: email, by, expires, timestamp: ts, preauth },
    expiresAt: Date.now() + HANDOFF_TTL_MS,
  });
  return `/handoff/${token}`;
}

// Second step of a two-factor login (Zimbra NE or Carbonio): a one-time or backup code.
app.post("/api/login/otp", async (req, res) => {
  const started = Date.now();
  const base = { timestamp: new Date().toISOString(), method: "otp", ip: req.ip, ua: req.headers["user-agent"] || "" };
  const pendingId = String(req.body?.pendingId || "");
  const entry = OTP_PENDING.get(pendingId, req.cookies?.[OTP_COOKIE]);
  if(!entry) return res.status(410).json({error:"Sesi verifikasi habis. Silakan login lagi.", restart: true});
  // A one-time code or a backup code, rewritten into the exact form the backend compares.
  const code = normalizeOtpInput(String(req.body?.code ?? ""), entry.kind);
  if(!code) return res.status(400).json({error:"Masukkan kode OTP 6 digit atau kode cadangan."});
  if(entry.busy) return res.status(409).json({error:"Kode sedang diperiksa."});

  const { email, domain, serverKey } = entry;
  const logFail = (p) => appendJsonl(LOG_FILE, { ...base, email, domain, server_key: serverKey, ...p, result: "fail", ms: Date.now() - started });
  const s = loadConfig().servers.find(x => x.key === serverKey);
  if(!s){ OTP_PENDING.delete(pendingId); return res.status(410).json({error:"Server tidak lagi tersedia. Silakan login lagi.", restart: true}); }

  const wanted = String(req.body?.otpId || "");
  const otp = entry.otp.find(o => o.id === wanted) || entry.otp[0] || {};

  const attempt = webLimiter.begin(req.ip, email);
  if(!attempt){ logFail({ reason: "rate_limited" }); return tooMany(res); }
  entry.busy = true;
  try{
    const r = entry.kind === "zimbra"
      ? { ...(await zimbraVerifyCode({ url: s.server + s.soapPath, account: email, tempToken: entry.tempToken, code, dispatcher: makeDispatcher(s), timeoutMs: SOAP_TIMEOUT_MS })), remaining: null }
      : await zxValidateOtp({ server:s.server, deviceId: entry.deviceId, cookie: entry.cookie, otpId: otp.id, code, dispatcher: makeDispatcher(s), timeoutMs: SOAP_TIMEOUT_MS });
    if(r.ok){
      OTP_PENDING.delete(pendingId);
      res.clearCookie(OTP_COOKIE, { path: "/api/login/otp" });
      attempt.success();
      const handoffUrl = createHandoff(req, res, s, email);
      appendJsonl(LOG_FILE, { ...base, email, domain, server_key: serverKey, result: "ok", ms: Date.now() - started });
      return res.json({ handoffUrl, server: s.key });
    }
    attempt.fail();
    let left = OTP_PENDING.miss(pendingId);
    if(r.remaining !== null) left = Math.min(left, r.remaining);
    if(left <= 0) OTP_PENDING.delete(pendingId);
    logFail({ reason: "otp_invalid", status: r.status });
    return res.status(401).json(left > 0
      ? {error:`Kode OTP salah. Sisa percobaan: ${left}.`, remaining: left}
      : {error:"Kode OTP salah terlalu banyak. Silakan login lagi.", restart: true});
  }catch(err){
    logFail({ reason: "otp_error", error: String(err?.message || err || "").slice(0, 200) });
    return res.status(502).json({error:"Server email tidak bisa dihubungi. Coba lagi."});
  }finally{
    entry.busy = false;
    attempt.release();
  }
});

// Handoff: redirect sekali pakai ke /service/preauth di backend. Zimbra menerima preauth
// lewat query string, jadi nilainya bisa muncul di access log backend.
app.get("/handoff/:token", (req, res) => {
  const token = String(req.params.token || "").trim();
  const entry = HANDOFF_STORE.get(token);

  if (!entry || !entry.fields || !entry.actionUrl || entry.expiresAt <= Date.now()) {
    if (token) HANDOFF_STORE.delete(token);
    return res.status(410).send("Handoff expired. Please login again.");
  }

  if (req.cookies?.[HANDOFF_COOKIE] !== entry.nonce) {
    return res.status(403).send("Handoff tidak cocok dengan browser ini. Silakan login lagi.");
  }

  HANDOFF_STORE.delete(token); // one-time use
  res.clearCookie(HANDOFF_COOKIE, { path: "/handoff" });

  const { actionUrl, fields } = entry;

  // Build GET URL for Zimbra preauth (Zimbra lu ga support POST)
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) qs.set(k, String(v));

  // prevent caching + referrer leakage from portal side
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Referrer-Policy", "no-referrer");

  return res.redirect(302, `${actionUrl}?${qs.toString()}`);
});


app.delete("/api/admin/users/:username", requireAdmin, (req,res)=>{
  const target = String(req.params.username || "").trim();
  if(!target) return res.status(400).json({error:"username wajib diisi"});

  // safety: jangan hapus user yang sedang login
  const current = req.session?.admin?.username;
  if(current && target === current) {
    return res.status(400).json({error:"Tidak bisa menghapus user yang sedang login"});
  }

  const db = readAdminDb(ADMIN_FILE);
  if(!db.users || db.users.length === 0) return res.status(404).json({error:"User tidak ditemukan"});

  // safety: jangan biarkan 0 admin
  if(db.users.length <= 1) {
    return res.status(400).json({error:"Tidak bisa menghapus admin terakhir"});
  }

  const idx = db.users.findIndex(u => u.username === target);
  if(idx === -1) return res.status(404).json({error:"User tidak ditemukan"});

  db.users.splice(idx, 1);
  writeAdminDb(ADMIN_FILE, db);
  return res.json({ok:true});
});



// A session only stays valid while its admin account still exists.
function currentAdmin(req){
  const name = req.session?.admin?.username;
  if(!name) return "";
  return readAdminDb(ADMIN_FILE).users.some(u=>u.username===name) ? name : "";
}

function requireAdmin(req,res,next){
  if(currentAdmin(req)) return next();
  return res.status(401).json({error:"Unauthorized"});
}

function maskSecret(s){
  if(!s) return "";
  const str = String(s);
  if(str.length <= 6) return "******";
  return str.slice(0,2) + "***" + str.slice(-2);
}

function toBool(v){
  return String(v||"false").toLowerCase() === "true";
}

function splitDomains(v){
  return String(v||"")
    .split(",")
    .map((d)=>d.trim().toLowerCase())
    .filter(Boolean);
}

function listZimbraServersFromIni(){
  const { cfgPath, obj } = readIniConfig();
  const keys = Object.keys(obj).filter((k)=>k.startsWith("MaMKey_"));
  const servers = keys.map((key)=>{
    const s = obj[key] || {};
    return {
      key,
      name: s.name || key,
      server: String(s.server || "").replace(/\/+$/, ""),
      domains: splitDomains(s.domains),
      preauthkey_masked: maskSecret(s.preauthkey || ""),
      soap_path: (s.soap_path || "/service/soap").trim(),
      preauth_path: (s.preauth_path || "/service/preauth").trim(),
      ca_file: (s.ca_file || "").trim() || undefined,
      insecure_tls: toBool(s.insecure_tls),
      // NOTE: preauthkey asli tidak dikirim ke frontend
    };
  });
  return { cfgPath, obj, servers };
}

function validateServerPayload(payload){
  const key = String(payload.key || "").trim();
  if(!/^MaMKey_\d+$/.test(key)) throw new Error("Key harus format MaMKey_<angka> (mis. MaMKey_1)");
  const name = String(payload.name || "").trim();
  const server = String(payload.server || "").trim().replace(/\/+$/, "");
  if(!server.startsWith("https://")) throw new Error("Server URL harus https://");
  const domains = Array.isArray(payload.domains) ? payload.domains : [];
  const domainsClean = domains.map(d=>String(d).trim().toLowerCase()).filter(Boolean);
  if(domainsClean.length === 0) throw new Error("Minimal 1 domain");
  const soap_path = String(payload.soap_path || "/service/soap").trim();
  const preauth_path = String(payload.preauth_path || "/service/preauth").trim();
  const ca_file = String(payload.ca_file || "").trim();
  const insecure_tls = !!payload.insecure_tls;
  const preauthkey = String(payload.preauthkey || "").trim();
  return { key, name, server, domains: domainsClean, soap_path, preauth_path, ca_file, insecure_tls, preauthkey };
}

async function quickSoapTest(serverCfg){
  const dispatcher = makeDispatcher({ caFile: serverCfg.caFile, insecureTls: serverCfg.insecureTls });
  const url = `${serverCfg.server}${serverCfg.soapPath}`;
  const body = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope">
  <soap:Body>
    <NoOpRequest xmlns="urn:zimbraAccount"/>
  </soap:Body>
</soap:Envelope>`;
  const resp = await fetch(url, {
    method: "POST",
    dispatcher,
    signal: AbortSignal.timeout(SOAP_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/soap+xml; charset=utf-8"
    },
    body
  });
  const text = await resp.text().catch(()=>"");
  const looksSoap = /Envelope/i.test(text) || /soap/i.test(text);
  return { status: resp.status, looksSoap };
}

app.post("/api/admin/login", async (req,res)=>{
  const {username, password} = req.body || {};
  if(!username || !password) return res.status(400).json({error:"username/password wajib diisi"});
  const attempt = adminLimiter.begin(req.ip, String(username));
  if(!attempt) return tooMany(res);
  try{
    const db = readAdminDb(ADMIN_FILE);
    const u = db.users.find(x=>x.username===username);
    const ok = !!u && await bcrypt.compare(String(password), u.password_hash);
    if(!ok){
      attempt.fail();
      return res.status(401).json({error:"Login admin gagal"});
    }
    attempt.success();
    // New session id after login, so a planted one is useless.
    await new Promise((resolve, reject) => req.session.regenerate((e) => (e ? reject(e) : resolve())));
    req.session.admin = { username };
    return res.json({ok:true});
  }catch(e){
    console.error(e);
    return res.status(500).json({error:"Internal error"});
  }finally{
    attempt.release();
  }
});

app.post("/api/admin/logout", (req,res)=>{
  req.session.destroy(()=>res.json({ok:true}));
});

app.get("/api/admin/me", (req,res)=>{
  const username = currentAdmin(req);
  if(!username) return res.json({loggedIn:false});
  return res.json({loggedIn:true, username});
});

// --- Admin: manage Zimbra servers (writes to config.ini) ---
app.get("/api/admin/zimbra-servers", requireAdmin, (req,res)=>{
  try{
    const { servers } = listZimbraServersFromIni();
    res.json({ servers });
  }catch(e){
    res.status(500).json({ error: e.message || "Failed to read config" });
  }
});

app.post("/api/admin/zimbra-servers", requireAdmin, (req,res)=>{
  try{
    const payload = validateServerPayload(req.body || {});
    const { cfgPath, obj } = readIniConfig();
    if(obj[payload.key]) return res.status(400).json({ error: "Key sudah ada" });
    obj[payload.key] = {
      name: payload.name,
      server: payload.server,
      domains: payload.domains.join(","),
      preauthkey: payload.preauthkey,
      soap_path: payload.soap_path,
      preauth_path: payload.preauth_path,
      ca_file: payload.ca_file,
      insecure_tls: payload.insecure_tls ? "true" : "false",
    };
    writeIniConfig(cfgPath, obj);
    res.json({ ok: true });
  }catch(e){
    res.status(400).json({ error: e.message || "Bad request" });
  }
});

app.put("/api/admin/zimbra-servers/:key", requireAdmin, (req,res)=>{
  try{
    const key = String(req.params.key || "").trim();
    const payload = validateServerPayload({ ...(req.body||{}), key });
    const { cfgPath, obj } = readIniConfig();
    if(!obj[key]) return res.status(404).json({ error: "Server tidak ditemukan" });
    const prev = obj[key] || {};
    obj[key] = {
      ...prev,
      name: payload.name,
      server: payload.server,
      domains: payload.domains.join(","),
      preauthkey: payload.preauthkey ? payload.preauthkey : (prev.preauthkey || ""),
      soap_path: payload.soap_path,
      preauth_path: payload.preauth_path,
      ca_file: payload.ca_file,
      insecure_tls: payload.insecure_tls ? "true" : "false",
    };
    writeIniConfig(cfgPath, obj);
    res.json({ ok: true });
  }catch(e){
    res.status(400).json({ error: e.message || "Bad request" });
  }
});

app.delete("/api/admin/zimbra-servers/:key", requireAdmin, (req,res)=>{
  try{
    const key = String(req.params.key || "").trim();
    const { cfgPath, obj } = readIniConfig();
    if(!obj[key]) return res.status(404).json({ error: "Server tidak ditemukan" });
    delete obj[key];
    writeIniConfig(cfgPath, obj);
    res.json({ ok: true });
  }catch(e){
    res.status(500).json({ error: e.message || "Failed" });
  }
});

app.post("/api/admin/zimbra-servers/:key/test", requireAdmin, async (req,res)=>{
  try{
    const key = String(req.params.key || "").trim();
    const { obj } = readIniConfig();
    const s = obj[key];
    if(!s) return res.status(404).json({ ok:false, error: "Server tidak ditemukan" });

    const serverCfg = {
      server: String(s.server || "").replace(/\/+$/, ""),
      soapPath: String(s.soap_path || "/service/soap").trim(),
      caFile: String(s.ca_file || "").trim(),
      insecureTls: toBool(s.insecure_tls),
    };
    const tlsLabel = serverCfg.insecureTls ? "INSECURE" : (serverCfg.caFile ? "CUSTOM_CA" : "DEFAULT_CA");

    const test_email = req.body?.test_email;
    const test_password = req.body?.test_password;

    if(test_email && test_password){
      const r = await soapAuth({
        server: serverCfg.server,
        soapPath: serverCfg.soapPath,
        account: String(test_email),
        password: String(test_password),
        caFile: serverCfg.caFile,
        insecureTls: serverCfg.insecureTls,
      });
      if(r.ok) return res.json({ ok: true, details: { soap: "AUTH_OK", tls: tlsLabel, status: r.status } });
      if(r.twoFactorToken) return res.json({ ok: true, details: { soap: "AUTH_OK_2FA_REQUIRED", tls: tlsLabel, status: r.status } });
      return res.json({ ok: false, error: "AuthRequest failed", details: { soap: "AUTH_FAIL", tls: tlsLabel, status: r.status } });
    }

    const t = await quickSoapTest(serverCfg);
    if(t.looksSoap) return res.json({ ok: true, details: { soap: "REACHABLE", tls: tlsLabel, status: t.status } });
    return res.json({ ok: false, error: "SOAP endpoint not reachable", details: { soap: "UNREACHABLE", tls: tlsLabel, status: t.status } });
  }catch(e){
    res.status(500).json({ ok:false, error: e.message || "Test failed" });
  }
});

// Admin branding endpoints take ?profile=<name> for a host's profile; empty means the default.
function adminBrandingStore(req, res) {
  const profile = String(req.query.profile || "").trim().toLowerCase();
  const store = brandingStore(profile);
  if (!store) { res.status(400).json({ error: "Nama profil branding tidak valid" }); return null; }
  return { store, profile };
}

const brandingState = (store, profile = "") => {
  const p = brandingPayload(store);
  const assets = {};
  for (const kind of Object.keys(ASSET_KINDS)) {
    const a = store.asset(kind);
    // A profile's images are only served on its own hostname, so the admin page previews
    // them through an admin-only route.
    const url = profile && a ? `/api/admin/branding/preview/${kind}?profile=${encodeURIComponent(profile)}&v=${a.version}` : p[`${kind}Url`];
    assets[kind] = a ? { url, size: a.size, type: a.ext } : null;
  }
  const { logoUrl, faviconUrl, backgroundUrl, ...settings } = p;
  return { profile, settings, assets, defaults: BRANDING_DEFAULTS, limits: Object.fromEntries(Object.entries(ASSET_KINDS).map(([k, v]) => [k, { max_kb: Math.floor(v.maxBytes / 1024), types: v.types }])) };
};
const brandLog = (profile) => (profile ? `[branding:${profile}]` : "[branding]");

app.get("/api/admin/branding", requireAdmin, (req, res) => {
  const b = adminBrandingStore(req, res); if (!b) return;
  res.json(brandingState(b.store, b.profile));
});

app.put("/api/admin/branding", requireAdmin, (req, res) => {
  const b = adminBrandingStore(req, res); if (!b) return;
  b.store.set(req.body);
  console.log(`${brandLog(b.profile)} settings updated by ${currentAdmin(req)}`);
  res.json(brandingState(b.store, b.profile));
});

app.post("/api/admin/branding/reset", requireAdmin, (req, res) => {
  const b = adminBrandingStore(req, res); if (!b) return;
  b.store.reset();
  console.log(`${brandLog(b.profile)} reset to defaults by ${currentAdmin(req)}`);
  res.json(brandingState(b.store, b.profile));
});

app.post("/api/admin/branding/assets/:kind", requireAdmin, express.json({ limit: "2mb" }), (req, res) => {
  if (!isKind(req.params.kind)) return res.status(404).json({ error: "Jenis gambar tidak dikenal" });
  const b = adminBrandingStore(req, res); if (!b) return;
  const raw = String(req.body?.data || "").replace(/^data:[^,]*;base64,/, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) return res.status(400).json({ error: "File tidak valid" });
  try {
    b.store.putAsset(req.params.kind, Buffer.from(raw, "base64"));
  } catch (e) {
    if (e instanceof BrandingError) return res.status(400).json({ error: e.message });
    throw e;
  }
  console.log(`${brandLog(b.profile)} ${req.params.kind} replaced by ${currentAdmin(req)}`);
  res.json(brandingState(b.store, b.profile));
});

app.delete("/api/admin/branding/assets/:kind", requireAdmin, (req, res) => {
  if (!isKind(req.params.kind)) return res.status(404).json({ error: "Jenis gambar tidak dikenal" });
  const b = adminBrandingStore(req, res); if (!b) return;
  b.store.removeAsset(req.params.kind);
  res.json(brandingState(b.store, b.profile));
});

app.get("/api/admin/branding/preview/:kind", requireAdmin, (req, res) => {
  const b = adminBrandingStore(req, res); if (!b) return;
  const a = isKind(req.params.kind) ? b.store.asset(req.params.kind) : null;
  if (!a) return res.status(404).end();
  let data;
  try { data = fs.readFileSync(a.file); } catch { return res.status(404).end(); }
  res.set({ "Content-Type": a.mime, "Cache-Control": "private, max-age=60", "Content-Security-Policy": "default-src 'none'; sandbox" });
  res.end(data);
});

// ---- Hostnames ([MaMHost_*]) ---------------------------------------------
/** Reload the per-host certificates into the live TLS listeners. */
function reloadHostCerts(cfg = loadConfig()) {
  return hostRegistry.load(cfg.hosts, { resolve: (p) => path.resolve(__dirname, p) });
}
// Certificates uploaded from the admin page live next to config.ini.
const hostCertDir = () => path.join(path.dirname(getConfigPath()), "certs", "hosts");
function writeHostCert(id, pem) {
  const dir = hostCertDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const certFile = path.join(dir, `${id}.crt`), keyFile = path.join(dir, `${id}.key`);
  fs.writeFileSync(`${certFile}.tmp`, pem.cert, { mode: 0o644 });
  fs.writeFileSync(`${keyFile}.tmp`, pem.key, { mode: 0o600 });
  fs.renameSync(`${certFile}.tmp`, certFile);
  fs.renameSync(`${keyFile}.tmp`, keyFile);
  return { certFile, keyFile };
}
/** Remove certificate files this page wrote; files set by hand elsewhere are left alone. */
function removeOwnHostCert(section) {
  for (const f of [section?.tls_cert_file, section?.tls_key_file]) {
    if (f && path.dirname(path.resolve(__dirname, f)) === hostCertDir()) { try { fs.unlinkSync(path.resolve(__dirname, f)); } catch { /* already gone */ } }
  }
}
const hostsJson = express.json({ limit: "300kb" });
const hostOthers = (key) => loadConfig().hosts.filter((h) => h.key !== key);

function saveHost(req, res, { key, id, creating }) {
  const { cfgPath, obj } = readIniConfig();
  if (creating && obj[key]) return res.status(400).json({ error: "Nama host sudah ada" });
  if (!creating && !obj[key]) return res.status(404).json({ error: "Host tidak ditemukan" });
  const body = req.body || {};
  const fields = validateHostFields(body, hostOthers(key));
  const prev = obj[key] || {};
  const section = {
    hostnames: fields.names.join(", "),
    tls_cert_file: prev.tls_cert_file || "",
    tls_key_file: prev.tls_key_file || "",
    branding: fields.branding,
    allowed_domains: fields.allowedDomains.join(", "),
  };
  const hasNewCert = String(body.cert_pem || "").trim() || String(body.key_pem || "").trim();
  if (hasNewCert) {
    const pem = checkCertKey(body.cert_pem, body.key_pem, fields.names);
    const { certFile, keyFile } = writeHostCert(id, pem);
    section.tls_cert_file = certFile;
    section.tls_key_file = keyFile;
  } else if (body.remove_cert) {
    removeOwnHostCert(prev);
    section.tls_cert_file = "";
    section.tls_key_file = "";
  } else if (section.tls_cert_file && !creating) {
    // The names changed but the certificate stays: it must still cover them.
    try {
      const cert = fs.readFileSync(path.resolve(__dirname, section.tls_cert_file), "utf8");
      const keyPem = fs.readFileSync(path.resolve(__dirname, section.tls_key_file), "utf8");
      checkCertKey(cert, keyPem, fields.names);
    } catch (e) {
      if (e instanceof HostError) throw new HostError(`${e.message}. Upload sertifikat baru atau hapus sertifikatnya.`);
      throw new HostError("Sertifikat yang tersimpan tidak bisa dibaca. Upload ulang.");
    }
  }
  obj[key] = section;
  writeIniConfig(cfgPath, obj);
  const loaded = reloadHostCerts();
  console.log(`[hosts] ${key} ${creating ? "added" : "updated"} by ${currentAdmin(req)} (${loaded} certificate(s) live)`);
  res.json({ ok: true, key });
}

const hostRoute = (fn) => (req, res) => {
  try { return fn(req, res); }
  catch (e) {
    if (e instanceof HostError) return res.status(400).json({ error: e.message });
    console.error("[hosts]", e);
    return res.status(500).json({ error: "Gagal menyimpan host" });
  }
};

app.post("/api/admin/hosts", requireAdmin, hostsJson, hostRoute((req, res) => {
  const id = String(req.body?.id || "").trim().toLowerCase();
  if (!HOST_ID_RE.test(id)) throw new HostError("Nama host hanya boleh a-z, 0-9, _ dan - (maks 32)");
  return saveHost(req, res, { key: `${HOST_PREFIX}${id}`, id, creating: true });
}));

app.put("/api/admin/hosts/:key", requireAdmin, hostsJson, hostRoute((req, res) => {
  const key = String(req.params.key || "");
  const id = key.startsWith(HOST_PREFIX) ? key.slice(HOST_PREFIX.length) : "";
  if (!HOST_ID_RE.test(id)) return res.status(404).json({ error: "Host tidak ditemukan" });
  return saveHost(req, res, { key, id, creating: false });
}));

app.delete("/api/admin/hosts/:key", requireAdmin, hostRoute((req, res) => {
  const key = String(req.params.key || "");
  const { cfgPath, obj } = readIniConfig();
  if (!key.startsWith(HOST_PREFIX) || !obj[key]) return res.status(404).json({ error: "Host tidak ditemukan" });
  removeOwnHostCert(obj[key]);
  delete obj[key];
  writeIniConfig(cfgPath, obj);
  reloadHostCerts();
  console.log(`[hosts] ${key} deleted by ${currentAdmin(req)}`);
  res.json({ ok: true });
}));

// Hostnames from [MaMHost_*]: names, certificate expiry, branding profile, allowed domains.
app.get("/api/admin/hosts", requireAdmin, (req, res) => {
  const cfg = loadConfig();
  const abs = (f) => path.resolve(__dirname, f);
  res.json({
    default: { tls_cert_file: cfg.tlsCertFile, cert: certInfo(abs(cfg.tlsCertFile)) },
    hosts: cfg.hosts.map((h) => ({
      key: h.key,
      names: h.names,
      tls_cert_file: h.tlsCertFile,
      cert: h.tlsCertFile ? certInfo(abs(h.tlsCertFile)) : null,
      branding: h.branding,
      allowed_domains: h.allowedDomains,
    })),
    profiles: [...new Set(cfg.hosts.map((h) => h.branding).filter(Boolean))],
  });
});

app.get("/api/admin/stats", requireAdmin, (req,res)=>{
  const entries = tailJsonl(LOG_FILE, 5000);
  res.json({stats: computeStats(entries)});
});

app.get("/api/admin/logs", requireAdmin, (req,res)=>{
  const limit = Math.min(Number(req.query.limit || 200), 2000);
  res.json({entries: tailJsonl(LOG_FILE, limit)});
});

app.get("/api/admin/mail/status", requireAdmin, (req,res)=>{
  res.json({
    enabled: mailStatus.enabled,
    hostname: mailStatus.hostname || "",
    started_at: mailStatus.startedAt,
    listeners: mailStatus.listeners,
    connections: typeof mailStatus.connections === "function" ? mailStatus.connections() : 0,
    limits: mailStatus.limits || {},
    cache: typeof mailStatus.cache === "function" ? mailStatus.cache() : null,
  });
});

// Drop a cached address -> server mapping, or the whole cache, after moving an account.
app.delete("/api/admin/mail/cache", requireAdmin, (req,res)=>{
  const cache = mailCtx && mailCtx.cache;
  if(!cache) return res.status(400).json({error:"cache routing mail tidak aktif"});
  const email = String(req.body?.email || req.query.email || "").trim().toLowerCase();
  if(email) return res.json({ok:true, removed: cache.delete(email) ? 1 : 0, email});
  res.json({ok:true, removed: cache.clear()});
});

app.get("/api/admin/users", requireAdmin, (req,res)=>{
  const db = readAdminDb(ADMIN_FILE);
  res.json({users: db.users.map(u=>({username:u.username, created_at:u.created_at}))});
});

app.post("/api/admin/users", requireAdmin, async (req,res)=>{
  const {username, password} = req.body || {};
  if(!username || !password) return res.status(400).json({error:"username/password wajib diisi"});
  const db = readAdminDb(ADMIN_FILE);
  if(db.users.some(u=>u.username===username)) return res.status(400).json({error:"username sudah ada"});
  db.users.push({username, password_hash: await bcrypt.hash(String(password),12), created_at:new Date().toISOString()});
  writeAdminDb(ADMIN_FILE, db);
  res.json({ok:true});
});

// SPA fallback for /admin
app.get(`${cfg0.adminBasePath}/*`, (req,res)=>{
  const adminIndex = path.join(__dirname, "public", "admin", "index.html");
  if(fs.existsSync(adminIndex)) return res.sendFile(adminIndex);
  res.status(404).send("Admin UI belum dibangun. Taruh build Lovable ke folder public/admin/");
});

async function start(){
  await ensureDefaultAdminExists();
  const cfg = loadConfig();
  reloadHostCerts(cfg);
  const host = cfg.bindHost || undefined;
  if(cfg.httpsEnabled){
    const redirectApp = express();
    redirectApp.use((req,res)=>{
      const host = (req.headers.host||"").replace(/:\d+$/,"");
      res.redirect(301, `https://${host}:${cfg.httpsPort}${req.originalUrl}`);
    });

    http.createServer(redirectApp).listen(cfg.httpPort, host, ()=>console.log(`HTTP redirect on http://localhost:${cfg.httpPort} -> HTTPS`));

    const key = fs.readFileSync(cfg.tlsKeyFile);
    const cert = fs.readFileSync(cfg.tlsCertFile);
    https.createServer({key, cert, SNICallback: hostRegistry.sniCallback}, app).listen(cfg.httpsPort, host, ()=>console.log(`MaM Portal (HTTPS) running on https://localhost:${cfg.httpsPort}`));
  } else {
    if (!["127.0.0.1", "::1", "localhost"].includes(cfg.bindHost)) {
      console.warn("⚠️  Web berjalan HTTP tanpa enkripsi dan bisa diakses dari jaringan: password lewat polos.");
      console.warn("    Aktifkan https_enabled, atau set [WEB] bind_host = 127.0.0.1 dan pakai reverse proxy TLS.");
    }
    http.createServer(app).listen(cfg.httpPort, host, ()=>console.log(`MaM Portal running on http://localhost:${cfg.httpPort}`));
  }

  try {
    mailCtx = startMailProxy({
      getConfig: loadConfig,
      findCandidates,
      normalizeEmail,
      log: (entry) => appendJsonl(LOG_FILE, entry),
      baseDir: __dirname,
    });
  } catch (e) {
    console.error("[mail] proxy not started:", e.message);
  }
}
start().catch((e)=>{
  console.error(e);
  process.exit(1);
});
