// @vitest-environment node
import { describe, it, expect } from "vitest";
import { parseAuthResponse, isFullLogin, twoFactorAuthBody, zimbraVerifyCode } from "./zimbra-2fa.js";

const env = (body) => `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>${body}</soap:Body></soap:Envelope>`;
const FULL = env(`<AuthResponse xmlns="urn:zimbraAccount"><authToken>0_full</authToken><lifetime>1</lifetime></AuthResponse>`);
const TEMP = env(`<AuthResponse xmlns="urn:zimbraAccount"><twoFactorAuthRequired>true</twoFactorAuthRequired><lifetime>1</lifetime><authToken>0_temp</authToken></AuthResponse>`);
const FAIL = env(`<soap:Fault><soap:Reason><soap:Text>two-factor auth failed</soap:Text></soap:Reason><soap:Detail><Error xmlns="urn:zimbra"><Code>account.TWO_FACTOR_AUTH_FAILED</Code></Error></soap:Detail></soap:Fault>`);

describe("parseAuthResponse / isFullLogin", () => {
  it("accepts a normal login", () => {
    expect(isFullLogin(FULL)).toBe(true);
    expect(parseAuthResponse(FULL)).toMatchObject({ token: "0_full", twoFactorRequired: false });
  });
  it("never treats the 2FA temporary token as a login (regression: password-only bypass)", () => {
    expect(isFullLogin(TEMP)).toBe(false);
    expect(parseAuthResponse(TEMP)).toMatchObject({ token: "0_temp", twoFactorRequired: true });
  });
  it("reads a token with attributes and rejects faults", () => {
    expect(parseAuthResponse(env('<AuthResponse><authToken verifyAccount="0">x</authToken></AuthResponse>')).token).toBe("x");
    expect(isFullLogin(FAIL)).toBe(false);
    expect(isFullLogin("")).toBe(false);
  });
});

describe("twoFactorAuthBody", () => {
  it("escapes every value", () => {
    const b = twoFactorAuthBody('a"<b>@d', "t&<", "1<2");
    expect(b).toContain("a&quot;&lt;b&gt;@d");
    expect(b).toContain("<authToken>t&amp;&lt;</authToken>");
    expect(b).toContain("<twoFactorCode>1&lt;2</twoFactorCode>");
  });
});

describe("zimbraVerifyCode", () => {
  const fake = (status, text) => { const calls = []; return { calls, f: async (url, init) => { calls.push({ url, init }); return new Response(text, { status }); } }; };
  it("succeeds on a full token and sends the temporary token and code", async () => {
    const { f, calls } = fake(200, FULL);
    expect(await zimbraVerifyCode({ url: "https://z/service/soap", account: "u@d", tempToken: "0_temp", code: "123456", fetchImpl: f })).toMatchObject({ ok: true });
    expect(calls[0].init.body).toContain("<authToken>0_temp</authToken>");
    expect(calls[0].init.body).toContain("<twoFactorCode>123456</twoFactorCode>");
  });
  it("fails on a wrong code and reports the Zimbra error", async () => {
    const { f } = fake(500, FAIL);
    expect(await zimbraVerifyCode({ url: "u", account: "u@d", tempToken: "t", code: "000000", fetchImpl: f })).toEqual({ ok: false, status: 500, code: "account.TWO_FACTOR_AUTH_FAILED" });
  });
  it("fails if the answer still asks for a second factor", async () => {
    const { f } = fake(200, TEMP);
    expect((await zimbraVerifyCode({ url: "u", account: "u@d", tempToken: "t", code: "1", fetchImpl: f })).ok).toBe(false);
  });
});
