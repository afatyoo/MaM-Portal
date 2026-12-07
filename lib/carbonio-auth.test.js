// @vitest-environment node
import { describe, it, expect } from "vitest";
import { needsTwoFactor, cookieFrom, zxLogin, zxValidateOtp, isOtpCode, normalizeOtpInput, PendingOtpStore } from "./carbonio-auth.js";

const reply = (status, body, cookies = []) => {
  const h = new Headers({ "content-type": "application/json" });
  cookies.forEach((c) => h.append("set-cookie", c));
  return new Response(JSON.stringify(body), { status, headers: h });
};
const recorder = (res) => {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, init }); return res; };
  return { f, calls };
};

describe("needsTwoFactor", () => {
  it("spots the Carbonio fault and nothing else", () => {
    expect(needsTwoFactor("<Reason><Text>service.PERM_DENIED: 2FA required for account a@b</Text>")).toBe(true);
    expect(needsTwoFactor("account.AUTH_FAILED")).toBe(false);
    expect(needsTwoFactor(undefined)).toBe(false);
  });
});

describe("cookieFrom", () => {
  it("reads one cookie among several", () => {
    const r = reply(200, {}, ["A=1; Path=/", "ZX_AUTH_TOKEN=abc.def; HttpOnly"]);
    expect(cookieFrom(r, "ZX_AUTH_TOKEN")).toBe("abc.def");
    expect(cookieFrom(r, "NOPE")).toBe("");
  });
});

describe("zxLogin", () => {
  it("returns the enabled OTP entries and the auth cookie", async () => {
    const { f, calls } = recorder(reply(200, { otp: [{ id: "o1", label: "phone", enabled: true }, { id: "o2", enabled: false }] }, ["ZX_AUTH_TOKEN=t1; Path=/"]));
    const r = await zxLogin({ server: "https://m", account: "u@d", password: "p", fetchImpl: f });
    expect(r).toMatchObject({ ok: true, otp: [{ id: "o1", label: "phone" }], cookie: "t1" });
    expect(calls[0].url).toBe("https://m/zx/auth/v2/login");
    expect(calls[0].init.headers["X-Service"]).toBe("WebUI");
    expect(JSON.parse(calls[0].init.body)).toEqual({ auth_method: "password", user: "u@d", password: "p" });
  });
  it("reports a wrong password", async () => {
    const { f } = recorder(reply(401, {}));
    expect(await zxLogin({ server: "https://m", account: "u@d", password: "x", fetchImpl: f })).toEqual({ ok: false, status: 401 });
  });
});

describe("zxValidateOtp", () => {
  it("accepts when Carbonio hands out ZM_AUTH_TOKEN and sends the pending cookie", async () => {
    const { f, calls } = recorder(reply(200, {}, ["ZM_AUTH_TOKEN=z; Path=/"]));
    const r = await zxValidateOtp({ server: "https://m", deviceId: "d", cookie: "t1", otpId: "o1", code: "123456", fetchImpl: f });
    expect(r).toEqual({ ok: true });
    expect(calls[0].init.headers.Cookie).toBe("ZX_AUTH_TOKEN=t1");
    expect(calls[0].init.headers.version).toBe("2");
    expect(JSON.parse(calls[0].init.body)).toEqual({ id: "o1", code: "123456", unsecure_device: true });
  });
  it("passes on the remaining attempts for a wrong code", async () => {
    const { f } = recorder(reply(400, { remainingTokensAttempts: 2 }));
    expect(await zxValidateOtp({ server: "https://m", deviceId: "d", cookie: "t", otpId: "o", code: "000000", fetchImpl: f }))
      .toEqual({ ok: false, status: 400, remaining: 2 });
  });
  it("does not trust a 200 without a session cookie", async () => {
    const { f } = recorder(reply(200, {}));
    expect((await zxValidateOtp({ server: "https://m", deviceId: "d", cookie: "t", otpId: "o", code: "000000", fetchImpl: f })).ok).toBe(false);
  });
});

describe("normalizeOtpInput", () => {
  it("keeps 6 to 8 digit one-time codes as typed", () => {
    expect(normalizeOtpInput("123456", "carbonio")).toBe("123456");
    expect(normalizeOtpInput(" 123 456 ", "zimbra")).toBe("123456");
    expect(normalizeOtpInput("12345678", "zimbra")).toBe("12345678");
  });
  it("upper-cases Zimbra scratch codes", () => {
    expect(normalizeOtpInput("ab12cd34", "zimbra")).toBe("AB12CD34");
    expect(normalizeOtpInput("AB12-CD34", "zimbra")).toBe("AB12CD34");
  });
  it("rebuilds Carbonio static codes as lower-case xxxx-xxxx-xxxx-xxxx", () => {
    expect(normalizeOtpInput("abcd-ef12-g345-h678", "carbonio")).toBe("abcd-ef12-g345-h678");
    expect(normalizeOtpInput("ABCDEF12G345H678", "carbonio")).toBe("abcd-ef12-g345-h678");
    expect(normalizeOtpInput("abcd ef12 g345 h678", "carbonio")).toBe("abcd-ef12-g345-h678");
  });
  it("rejects anything else", () => {
    const bad = ["", "12345", "abc", "ab12<cd>", "abcd-ef12-g345", "abcd-ef12-g345-h678-x", "ab12cd34&", "x".repeat(65), null, 123456];
    for (const b of bad) {
      expect(normalizeOtpInput(b, "zimbra")).toBe(b === "abcd-ef12-g345" ? "ABCDEF12G345" : "");
      expect(normalizeOtpInput(b, "carbonio")).toBe("");
    }
    expect(normalizeOtpInput("ab12cd34", "carbonio")).toBe("");
    expect(normalizeOtpInput("abcdefghijklmnopq", "zimbra")).toBe("");
  });
});

describe("isOtpCode", () => {
  it("takes 6 to 8 digits only", () => {
    expect(isOtpCode("123456")).toBe(true);
    for (const bad of ["12345", "123456789", "12a456", "", null]) expect(isOtpCode(bad)).toBe(false);
  });
});

describe("PendingOtpStore", () => {
  it("only gives the entry to the browser holding the nonce", () => {
    const st = new PendingOtpStore();
    const { id, nonce } = st.create({ email: "u@d" });
    expect(st.get(id, nonce).email).toBe("u@d");
    expect(st.get(id, "x".repeat(nonce.length))).toBeNull();
    expect(st.get(id, undefined)).toBeNull();
    expect(st.get("nope", nonce)).toBeNull();
  });
  it("expires entries", () => {
    const st = new PendingOtpStore({ ttlMs: 1000 });
    const { id, nonce } = st.create({}, 0);
    expect(st.get(id, nonce, 999)).not.toBeNull();
    expect(st.get(id, nonce, 1000)).toBeNull();
  });
  it("drops an entry after too many wrong codes", () => {
    const st = new PendingOtpStore({ maxTries: 2 });
    const { id, nonce } = st.create({});
    expect(st.miss(id)).toBe(1);
    expect(st.miss(id)).toBe(0);
    expect(st.get(id, nonce)).toBeNull();
  });
  it("stays bounded", () => {
    const st = new PendingOtpStore({ maxEntries: 3 });
    for (let i = 0; i < 10; i++) st.create({});
    expect(st.size).toBe(3);
  });
});
