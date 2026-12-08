// Carbonio Enterprise two-factor login (Carbonio Auth JSON API).
// SOAP AuthRequest refuses 2FA accounts with "2FA required", so for those the password
// is checked with /zx/auth/v2/login and the one-time code with /zx/auth/v2/otp/validate.
import crypto from "crypto";

export const TWO_FA_FAULT = /2FA required/i;

/** True when a SOAP AuthRequest answer says the account needs a second factor. */
export function needsTwoFactor(soapText) {
  return TWO_FA_FAULT.test(String(soapText || ""));
}

/** Pull one cookie value out of a fetch Response's Set-Cookie headers. */
export function cookieFrom(res, name) {
  const list = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie()
    : [res.headers.get("set-cookie") || ""];
  for (const line of list) {
    const m = String(line).match(new RegExp(`(?:^|,\\s*)${name}=([^;]+)`));
    if (m) return m[1];
  }
  return "";
}

function headers(deviceId, extra = {}) {
  return {
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-Service": "WebUI",
    "X-Device-Id": deviceId,
    "X-Device-Model": "MaM-Portal",
    ...extra,
  };
}

/**
 * Step 1: check the password. Returns
 *   { ok: false, status }                       wrong password or other refusal
 *   { ok: true, otp: [], cookie }               no second factor asked
 *   { ok: true, otp: [{id,label}], cookie, deviceId }  a code is needed
 */
export async function zxLogin({ server, account, password, dispatcher, timeoutMs = 15000, fetchImpl = fetch }) {
  const deviceId = crypto.randomUUID();
  const res = await fetchImpl(`${server}/zx/auth/v2/login`, {
    method: "POST",
    headers: headers(deviceId),
    body: JSON.stringify({ auth_method: "password", user: account, password }),
    dispatcher,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "manual",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status !== 200) return { ok: false, status: res.status };
  const otp = (Array.isArray(data?.otp) ? data.otp : [])
    .filter((o) => o && o.enabled !== false && typeof o.id === "string" && o.id)
    .map((o) => ({ id: o.id, label: String(o.label || "").slice(0, 60) }));
  return { ok: true, otp, cookie: cookieFrom(res, "ZX_AUTH_TOKEN"), deviceId };
}

/**
 * Step 2: check the code. Returns { ok: true } or { ok: false, status, remaining }.
 * `remaining` is Carbonio's remainingTokensAttempts when it sends one.
 */
export async function zxValidateOtp({ server, deviceId, cookie, otpId, code, dispatcher, timeoutMs = 15000, fetchImpl = fetch }) {
  const res = await fetchImpl(`${server}/zx/auth/v2/otp/validate`, {
    method: "POST",
    headers: headers(deviceId, { version: "2", Cookie: `ZX_AUTH_TOKEN=${cookie}` }),
    body: JSON.stringify({ id: otpId, code, unsecure_device: true }),
    dispatcher,
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "manual",
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 200 && cookieFrom(res, "ZM_AUTH_TOKEN")) return { ok: true };
  const remaining = Number.isFinite(Number(data?.remainingTokensAttempts)) ? Number(data.remainingTokensAttempts) : null;
  return { ok: false, status: res.status, remaining };
}

export const isOtpCode = (c) => typeof c === "string" && /^\d{6,8}$/.test(c);

/**
 * Turn what the user typed into the code the backend expects, or "" if it is neither a
 * one-time code nor a backup code. Both backends compare backup codes case-sensitively:
 *   - Zimbra NE scratch codes: letters and digits, upper case (length is set by
 *     zimbraTwoFactorScratchCodeLength, 8 by default).
 *   - Carbonio static codes: 16 lower-case letters and digits as xxxx-xxxx-xxxx-xxxx.
 * Spaces and dashes are dropped first, so "abcd efgh ..." and "ABCD-EFGH-..." both work.
 */
export function normalizeOtpInput(raw, kind) {
  if (typeof raw !== "string" || raw.length > 64) return "";
  const s = raw.replace(/[\s-]+/g, "");
  if (isOtpCode(s)) return s;
  if (kind === "zimbra") return /^[A-Za-z0-9]{6,16}$/.test(s) ? s.toUpperCase() : "";
  if (/^[A-Za-z0-9]{16}$/.test(s)) return s.toLowerCase().match(/.{4}/g).join("-");
  return "";
}

/**
 * Pending second-factor logins, kept only in memory. The browser gets an opaque id and a
 * nonce cookie; the Carbonio cookie never leaves the server.
 */
export class PendingOtpStore {
  constructor({ ttlMs = 5 * 60_000, maxTries = 5, maxEntries = 5000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxTries = maxTries;
    this.maxEntries = maxEntries;
    this.m = new Map();
  }
  create(data, now = Date.now()) {
    this.sweep(now);
    while (this.m.size >= this.maxEntries) this.m.delete(this.m.keys().next().value);
    const id = crypto.randomBytes(24).toString("hex");
    const nonce = crypto.randomBytes(24).toString("hex");
    this.m.set(id, { ...data, nonce, tries: 0, busy: false, expiresAt: now + this.ttlMs });
    return { id, nonce };
  }
  /** The entry if it exists, is alive and belongs to this browser; otherwise null. */
  get(id, nonce, now = Date.now()) {
    const e = this.m.get(String(id || ""));
    if (!e) return null;
    if (e.expiresAt <= now) { this.m.delete(id); return null; }
    if (!nonce || typeof nonce !== "string" || nonce.length !== e.nonce.length
      || !crypto.timingSafeEqual(Buffer.from(nonce), Buffer.from(e.nonce))) return null;
    return e;
  }
  /** Count a wrong code; drops the entry once it is used up. Returns tries left. */
  miss(id) {
    const e = this.m.get(id);
    if (!e) return 0;
    e.tries += 1;
    const left = this.maxTries - e.tries;
    if (left <= 0) this.m.delete(id);
    return Math.max(0, left);
  }
  delete(id) { this.m.delete(id); }
  sweep(now = Date.now()) { for (const [k, v] of this.m) if (v.expiresAt <= now) this.m.delete(k); }
  get size() { return this.m.size; }
}
