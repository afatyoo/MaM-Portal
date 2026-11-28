// SMTP pre-login front end for SMTPS (465) and submission with STARTTLS (587):
// EHLO + AUTH PLAIN/LOGIN, then backend AUTH over implicit TLS (with XCLIENT for the
// real client IP when the backend allows it) and splice.
import net from "net";
import tls from "tls";
import { LineReader, decodeB64, decodePlain, routeLogin, splice, MAX_PRELOGIN_COMMANDS } from "./common.js";

const MAX_LOGIN_FAILS = 3;
const MAX_BAD = 10;

export async function readReply(br) {
  const lines = [];
  for (;;) {
    const line = await br.readLine();
    const m = line.match(/^(\d{3})([ -])(.*)$/);
    if (!m) throw new Error("invalid SMTP reply");
    lines.push(m[3]);
    if (lines.length > 100) throw new Error("SMTP reply too long");
    if (m[2] === " ") return { code: Number(m[1]), lines, text: line };
  }
}

function xclientAddr(ip) {
  return net.isIPv6(ip) ? `IPV6:${ip}` : ip;
}

/** Log in to an SMTP submission backend. Returns { ok, reader, reply }. */
export async function smtpBackendLogin(sock, email, pass, ip, ctx) {
  const br = new LineReader(sock, { maxLine: 65536 });
  sock.setTimeout(ctx.backendMs, () => sock.destroy());
  let rep = await readReply(br);
  if (rep.code !== 220) throw new Error("unexpected SMTP greeting");
  const ehlo = async () => {
    sock.write(`EHLO ${ctx.hostname}\r\n`);
    const e = await readReply(br);
    if (e.code !== 250) throw new Error("EHLO rejected");
    return e.lines.map((l) => l.toUpperCase());
  };
  const caps = await ehlo();
  if (ctx.sendOriginatingIp && net.isIP(ip) && caps.some((c) => c.startsWith("XCLIENT"))) {
    sock.write(`XCLIENT ADDR=${xclientAddr(ip)}\r\n`);
    rep = await readReply(br);
    if (rep.code === 220) await ehlo();
  }
  const ir = Buffer.from(`\0${email}\0${pass}`, "utf8").toString("base64");
  sock.write(`AUTH PLAIN ${ir}\r\n`);
  rep = await readReply(br);
  return { ok: rep.code === 235, reader: br, reply: rep };
}

/** Wrap an accepted plain socket in TLS and carry the pre-login limits over to it. */
function upgradeToTls(raw, ctx) {
  return new Promise((resolve, reject) => {
    const sock = new tls.TLSSocket(raw, { isServer: true, secureContext: ctx.secureContext });
    // From here the TLS socket owns the timeouts; the absolute deadline keeps running.
    raw.setTimeout(0);
    sock.preloginDeadline = raw.preloginDeadline;
    const t = setTimeout(() => sock.destroy(new Error("TLS handshake timeout")), ctx.handshakeMs);
    const fail = (e) => { clearTimeout(t); raw.destroy(); reject(e || new Error("closed during TLS handshake")); };
    sock.on("error", fail);
    sock.once("close", () => fail());
    sock.once("secure", () => {
      clearTimeout(t);
      sock.setTimeout(ctx.preloginMs, () => sock.destroy());
      resolve(sock);
    });
  });
}

/** Submission (587): clear text only until STARTTLS, then the same session as 465. */
export async function submissionSession(raw, ip, ctx) {
  const r = new LineReader(raw, { maxLine: ctx.maxLine });
  const w = (s) => raw.write(s + "\r\n");
  w(`220 ${ctx.hostname} ESMTP ready`);
  let greeted = false;
  let bad = 0;
  for (let cmds = 1; cmds <= MAX_PRELOGIN_COMMANDS; cmds++) {
    const line = await r.readLine();
    const cmd = line.split(" ")[0].toUpperCase();
    if (cmd === "EHLO" || cmd === "HELO") {
      greeted = true;
      // No AUTH here: a password must never be invited over clear text.
      if (cmd === "EHLO") { w(`250-${ctx.hostname}`); w("250 STARTTLS"); } else w(`250 ${ctx.hostname}`);
    } else if (cmd === "NOOP" || cmd === "RSET") {
      w("250 2.0.0 OK");
    } else if (cmd === "QUIT") {
      w("221 2.0.0 Bye");
      return raw.end();
    } else if (cmd === "STARTTLS" && greeted && line.trim().length === cmd.length) {
      // Anything already queued behind STARTTLS was sent in clear text and could have
      // been injected: never carry it into the encrypted session.
      if (r.detach().length) return raw.destroy();
      w("220 2.0.0 Ready to start TLS");
      let secure;
      try {
        secure = await upgradeToTls(raw, ctx);
      } catch (e) {
        ctx.log({ scope: "mail", proto: "submission", ip, result: "fail", reason: "tls_client_error", error: String(e?.message || e).slice(0, 160) });
        return;
      }
      // Nothing learned in clear text survives: the client has to EHLO again.
      return smtpSession(secure, ip, ctx, { greet: false }).catch(() => secure.destroy());
    } else {
      w("530 5.7.0 Must issue a STARTTLS command first");
      if (++bad > MAX_BAD) return raw.end();
    }
  }
  return raw.end();
}

export async function smtpSession(client, ip, ctx, { greet = true } = {}) {
  const r = new LineReader(client, { maxLine: ctx.maxLine });
  const w = (s) => client.write(s + "\r\n");
  if (greet) w(`220 ${ctx.hostname} ESMTP ready`);
  let greeted = false;
  let bad = 0;
  let fails = 0;
  let cmds = 0;

  for (;;) {
    if (++cmds > MAX_PRELOGIN_COMMANDS) return client.end();
    const line = await r.readLine();
    const sp = line.indexOf(" ");
    const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
    const arg = sp < 0 ? "" : line.slice(sp + 1).trim();
    let creds = null;
    switch (cmd) {
      case "EHLO":
        if (!arg) { w("501 5.5.4 Syntax: EHLO hostname"); if (++bad > MAX_BAD) return client.end(); break; }
        greeted = true;
        w(`250-${ctx.hostname}`);
        w("250-AUTH PLAIN LOGIN");
        w("250-8BITMIME");
        w("250 ENHANCEDSTATUSCODES");
        break;
      case "HELO":
        if (!arg) { w("501 5.5.4 Syntax: HELO hostname"); if (++bad > MAX_BAD) return client.end(); break; }
        greeted = true;
        w(`250 ${ctx.hostname}`);
        break;
      case "NOOP":
      case "RSET":
        w("250 2.0.0 OK");
        break;
      case "QUIT":
        w("221 2.0.0 Bye");
        return client.end();
      case "STARTTLS":
        w("454 4.7.0 Already using TLS");
        break;
      case "MAIL":
      case "RCPT":
      case "DATA":
      case "BDAT":
        w("530 5.7.0 Authentication required");
        break;
      case "AUTH": {
        if (!greeted) { w("503 5.5.1 EHLO first"); if (++bad > MAX_BAD) return client.end(); break; }
        const [mechRaw = "", ir] = arg.split(" ");
        const mech = mechRaw.toUpperCase();
        if (mech === "PLAIN") {
          let resp = ir;
          if (resp === undefined) { w("334 "); resp = await r.readLine(); }
          if (resp === "*") { w("501 5.7.0 Authentication cancelled"); if (++bad > MAX_BAD) return client.end(); break; }
          creds = decodePlain(resp === "=" ? "" : resp);
          if (!creds) { w("501 5.5.2 Invalid SASL response"); if (++bad > MAX_BAD) return client.end(); }
        } else if (mech === "LOGIN") {
          let u = ir;
          if (u === undefined) { w("334 VXNlcm5hbWU6"); u = await r.readLine(); }
          if (u === "*") { w("501 5.7.0 Authentication cancelled"); if (++bad > MAX_BAD) return client.end(); break; }
          w("334 UGFzc3dvcmQ6");
          const p = await r.readLine();
          if (p === "*") { w("501 5.7.0 Authentication cancelled"); if (++bad > MAX_BAD) return client.end(); break; }
          const user = decodeB64(u);
          const pass = decodeB64(p);
          if (!user || !pass) { w("501 5.5.2 Invalid SASL response"); if (++bad > MAX_BAD) return client.end(); break; }
          creds = { user, pass };
        } else {
          w("504 5.5.4 Unsupported mechanism");
          if (++bad > MAX_BAD) return client.end();
        }
        break;
      }
      default:
        w("502 5.5.2 Command not allowed before authentication");
        if (++bad > MAX_BAD) return client.end();
    }
    if (creds) {
      const pass = creds.pass;
      const res = await routeLogin({
        ctx, proto: "smtp", ip, user: creds.user, password: pass,
        login: (sock, _s, email) => smtpBackendLogin(sock, email, pass, ip, ctx),
      });
      if (res) {
        w("235 2.7.0 Authentication successful");
        splice(ctx, client, r, res.sock, res.reader);
        return;
      }
      w("535 5.7.8 Authentication credentials invalid");
      if (++fails >= MAX_LOGIN_FAILS) return client.end();
    }
  }
}
