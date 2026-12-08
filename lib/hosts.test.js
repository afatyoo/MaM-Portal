import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import tls from "tls";
import { execFileSync } from "child_process";
import { cleanHostName, parseHosts, findHost, domainAllowed, loadHostContexts, makeSniCallback, certInfo, HostRegistry, HostError, validateHostFields, checkCertKey } from "./hosts.js";

describe("cleanHostName", () => {
  it("lower-cases and drops the port and trailing dot", () => {
    expect(cleanHostName("Mail.A.com:443")).toBe("mail.a.com");
    expect(cleanHostName("mail.a.com.")).toBe("mail.a.com");
    expect(cleanHostName("*.a.com")).toBe("*.a.com");
  });
  it("rejects what is not a host name", () => {
    for (const bad of ["", "[::1]:443", "a b.com", "mail.a.com/x", "-a.com", "a..com", "*.*.a.com", "x".repeat(254), null]) {
      expect(cleanHostName(bad)).toBe("");
    }
  });
});

describe("parseHosts", () => {
  it("reads [MaMHost_*] sections and ignores the rest", () => {
    const hosts = parseHosts({
      WEB: {},
      MaMKey_1: { server: "x" },
      MaMHost_a: { hostnames: "Mail.A.com, webmail.a.com, bad name", tls_cert_file: "a.crt", tls_key_file: "a.key", branding: "A", allowed_domains: "A.com, a2.com" },
      MaMHost_b: { hostname: "*.b.com", branding: "../evil" },
      MaMHost_empty: { hostnames: "bad name" },
    });
    expect(hosts).toEqual([
      { key: "MaMHost_a", names: ["mail.a.com", "webmail.a.com"], tlsCertFile: "a.crt", tlsKeyFile: "a.key", branding: "a", allowedDomains: ["a.com", "a2.com"] },
      { key: "MaMHost_b", names: ["*.b.com"], tlsCertFile: "", tlsKeyFile: "", branding: "", allowedDomains: [] },
    ]);
  });
});

describe("findHost and domainAllowed", () => {
  const hosts = parseHosts({
    MaMHost_a: { hostnames: "mail.a.com", allowed_domains: "a.com" },
    MaMHost_w: { hostnames: "*.b.com" },
    MaMHost_x: { hostnames: "exact.b.com" },
  });
  it("prefers an exact name, then a one-label wildcard", () => {
    expect(findHost(hosts, "MAIL.a.com:8443").key).toBe("MaMHost_a");
    expect(findHost(hosts, "exact.b.com").key).toBe("MaMHost_x");
    expect(findHost(hosts, "x.b.com").key).toBe("MaMHost_w");
    expect(findHost(hosts, "y.x.b.com")).toBeNull();
    expect(findHost(hosts, "b.com")).toBeNull();
    expect(findHost(hosts, "")).toBeNull();
    expect(findHost(hosts, false)).toBeNull();
    expect(findHost(undefined, "mail.a.com")).toBeNull();
  });
  it("only limits domains when the host lists some", () => {
    const a = findHost(hosts, "mail.a.com");
    expect(domainAllowed(a, "a.com")).toBe(true);
    expect(domainAllowed(a, "A.COM")).toBe(true);
    expect(domainAllowed(a, "b.com")).toBe(false);
    expect(domainAllowed(findHost(hosts, "x.b.com"), "anything.com")).toBe(true);
    expect(domainAllowed(null, "anything.com")).toBe(true);
  });
});

describe("certificates per hostname (SNI)", () => {
  let tmp, server, port;
  const make = (name, cn, sans) => {
    const key = path.join(tmp, `${name}.key`), cert = path.join(tmp, `${name}.crt`);
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30", "-subj", `/CN=${cn}`,
      "-addext", `subjectAltName=${sans.map((s) => `DNS:${s}`).join(",")}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
    return { key, cert };
  };
  const peerCN = (servername) => new Promise((resolve, reject) => {
    const s = tls.connect({ port, host: "127.0.0.1", servername, rejectUnauthorized: false }, () => {
      const cn = s.getPeerCertificate().subject.CN;
      s.end();
      resolve(cn);
    });
    s.on("error", reject);
  });

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mam-hosts-"));
    const def = make("default", "default.test", ["default.test"]);
    const a = make("a", "mail.a.test", ["mail.a.test"]);
    const b = make("b", "wild.b.test", ["*.b.test"]);
    const hosts = parseHosts({
      MaMHost_a: { hostnames: "mail.a.test", tls_cert_file: a.cert, tls_key_file: a.key },
      MaMHost_b: { hostnames: "*.b.test", tls_cert_file: b.cert, tls_key_file: b.key },
      MaMHost_broken: { hostnames: "broken.test", tls_cert_file: path.join(tmp, "missing.crt"), tls_key_file: a.key },
      MaMHost_nocert: { hostnames: "plain.test" },
    });
    const logs = [];
    const contexts = loadHostContexts(hosts, { log: (m) => logs.push(m) });
    expect([...contexts.keys()]).toEqual(["MaMHost_a", "MaMHost_b"]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/MaMHost_broken/);
    server = tls.createServer({ key: fs.readFileSync(def.key), cert: fs.readFileSync(def.cert), SNICallback: makeSniCallback(hosts, contexts) }, (s) => s.end());
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    port = server.address().port;
  });
  afterAll(() => {
    server?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("serves each host its own certificate", async () => {
    expect(await peerCN("mail.a.test")).toBe("mail.a.test");
    expect(await peerCN("x.b.test")).toBe("wild.b.test");
  });
  it("falls back to the default certificate", async () => {
    expect(await peerCN("unknown.test")).toBe("default.test");
    expect(await peerCN("broken.test")).toBe("default.test");
    expect(await peerCN("plain.test")).toBe("default.test");
  });
  it("reports subject, names and days left", () => {
    const now = Date.now();
    const info = certInfo(path.join(tmp, "a.crt"), now);
    expect(info).toMatchObject({ subject: "mail.a.test", names: ["mail.a.test"], error: "" });
    expect(info.daysLeft).toBeGreaterThanOrEqual(29);
    expect(certInfo(path.join(tmp, "missing.crt")).error).toBeTruthy();
  });
});

describe("admin host form", () => {
  const others = parseHosts({ MaMHost_x: { hostnames: "taken.test" } });
  it("cleans the fields", () => {
    expect(validateHostFields({ hostnames: ["Mail.A.test", "mail.a.test", "*.b.test"], branding: " A ", allowed_domains: "A.test, a.test" }, others))
      .toEqual({ names: ["mail.a.test", "*.b.test"], branding: "a", allowedDomains: ["a.test"] });
  });
  it("rejects bad or clashing input", () => {
    const bad = [
      [{ hostnames: [] }, /minimal satu/],
      [{ hostnames: ["bad name"] }, /tidak valid/],
      [{ hostnames: ["taken.test"] }, /sudah dipakai di MaMHost_x/],
      [{ hostnames: ["ok.test"], branding: "../x" }, /profil branding/],
      [{ hostnames: ["ok.test"], allowed_domains: ["nodot"] }, /Domain tidak valid/],
    ];
    for (const [input, re] of bad) expect(() => validateHostFields(input, others)).toThrow(re);
  });
});

describe("certificate checks and live reload", () => {
  let tmp, pem;
  const make = (name, sans, days = 30, extra = []) => {
    const key = path.join(tmp, `${name}.key`), cert = path.join(tmp, `${name}.crt`);
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", String(days), "-subj", `/CN=${sans[0]}`,
      "-addext", `subjectAltName=${sans.map((s) => `DNS:${s}`).join(",")}`, "-keyout", key, "-out", cert, ...extra], { stdio: "ignore" });
    return { key, cert, keyPem: fs.readFileSync(key, "utf8"), certPem: fs.readFileSync(cert, "utf8") };
  };
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mam-hostcert-"));
    pem = { a: make("a", ["mail.a.test"]), w: make("w", ["*.b.test"]), other: make("o", ["other.test"]) };
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it("accepts a matching certificate and key", () => {
    expect(checkCertKey(pem.a.certPem, pem.a.keyPem, ["mail.a.test"]).cert).toMatch(/BEGIN CERTIFICATE/);
    expect(() => checkCertKey(pem.w.certPem, pem.w.keyPem, ["*.b.test", "x.b.test"])).not.toThrow();
  });
  it("refuses mismatches, wrong names, expiry and junk", () => {
    expect(() => checkCertKey(pem.a.certPem, pem.other.keyPem, ["mail.a.test"])).toThrow(/tidak cocok/);
    expect(() => checkCertKey(pem.a.certPem, pem.a.keyPem, ["mail.a.test", "webmail.a.test"])).toThrow(/tidak mencakup webmail.a.test/);
    expect(() => checkCertKey(pem.a.certPem, pem.a.keyPem, ["*.a.test"])).toThrow(/tidak mencakup/);
    expect(() => checkCertKey(pem.a.certPem, pem.a.keyPem, ["mail.a.test"], Date.now() + 40 * 86400000)).toThrow(/expired/);
    expect(() => checkCertKey(pem.a.certPem, "", ["mail.a.test"])).toThrow(/berdua/);
    expect(() => checkCertKey("hello", pem.a.keyPem, ["mail.a.test"])).toThrow(/PEM/);
    expect(() => checkCertKey(pem.a.certPem, "-----BEGIN PRIVATE KEY-----\nzz\n-----END PRIVATE KEY-----", ["mail.a.test"])).toThrow(/tidak bisa dibaca/);
    for (const e of [() => checkCertKey("x", "y", [])]) expect(e).toThrow(HostError);
  });
  it("switches certificates on a running server when reloaded", async () => {
    const def = make("def", ["default.test"]);
    const reg = new HostRegistry();
    const server = tls.createServer({ key: def.keyPem, cert: def.certPem, SNICallback: reg.sniCallback }, (s) => s.end());
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const cn = (servername) => new Promise((resolve, reject) => {
      const s = tls.connect({ port, host: "127.0.0.1", servername, rejectUnauthorized: false }, () => { resolve(s.getPeerCertificate().subject.CN); s.end(); });
      s.on("error", reject);
    });
    try {
      expect(await cn("mail.a.test")).toBe("default.test");
      expect(reg.load(parseHosts({ MaMHost_a: { hostnames: "mail.a.test", tls_cert_file: pem.a.cert, tls_key_file: pem.a.key } }))).toBe(1);
      expect(await cn("mail.a.test")).toBe("mail.a.test");
      reg.load([]);
      expect(await cn("mail.a.test")).toBe("default.test");
    } finally {
      server.close();
    }
  });
});
