// Zimbra two-factor authentication over SOAP.
// For an account with 2FA, AuthRequest with the right password answers with
// <twoFactorAuthRequired>true</twoFactorAuthRequired> and a short-lived token that only
// works for the second AuthRequest (that token plus <twoFactorCode>). It is not a login.

const escapeXml = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]);

/** Read an AuthResponse: { token, twoFactorRequired, fault }. */
export function parseAuthResponse(text) {
  const t = String(text || "");
  const fault = /<soap:Fault\b|<Fault\b/i.test(t);
  const m = t.match(/<authToken\b[^>]*>([^<]+)<\/authToken>/i);
  return {
    token: !fault && m ? m[1] : "",
    twoFactorRequired: /<twoFactorAuthRequired>\s*true\s*<\/twoFactorAuthRequired>/i.test(t),
    fault,
  };
}

/** A full login: a token, no fault, and no second factor still pending. */
export function isFullLogin(text) {
  const p = parseAuthResponse(text);
  return !!p.token && !p.twoFactorRequired;
}

export function twoFactorAuthBody(account, tempToken, code) {
  return `<?xml version="1.0" encoding="UTF-8"?>` +
    `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope">` +
    `<soap:Header><context xmlns="urn:zimbra"><format type="xml"/></context></soap:Header>` +
    `<soap:Body><AuthRequest xmlns="urn:zimbraAccount">` +
    `<account by="name">${escapeXml(account)}</account>` +
    `<authToken>${escapeXml(tempToken)}</authToken>` +
    `<twoFactorCode>${escapeXml(code)}</twoFactorCode>` +
    `</AuthRequest></soap:Body></soap:Envelope>`;
}

/** Second step: send the temporary token and the code. Returns { ok, status, code }. */
export async function zimbraVerifyCode({ url, account, tempToken, code, dispatcher, timeoutMs = 15000, fetchImpl = fetch }) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": 'application/soap+xml; charset="utf-8"', Accept: "application/soap+xml, text/xml" },
    body: twoFactorAuthBody(account, tempToken, code),
    dispatcher,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  const errCode = (text.match(/<Code>([^<]+)<\/Code>/) || [])[1] || "";
  return { ok: res.ok && isFullLogin(text), status: res.status, code: errCode };
}
