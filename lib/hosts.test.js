import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import tls from "tls";
import { execFileSync } from "child_process";
import { cleanHostName, parseHosts, findHost, domainAllowed, loadHostContexts, makeSniCallback, certInfo } from "./hosts.js";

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
