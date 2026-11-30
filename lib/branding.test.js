// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import {
  DEFAULTS, sanitizeBranding, detectImage, BrandingStore, BrandingError, renderLoginPage, jsonForScript, brandingPayload,
} from "./branding.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const ICO = Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), Buffer.alloc(32)]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>');

let dir, store;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "mam-brand-")); store = new BrandingStore(dir); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("sanitizeBranding", () => {
  it("returns the defaults for nothing or junk", () => {
    expect(sanitizeBranding(undefined)).toEqual(DEFAULTS);
    expect(sanitizeBranding("x")).toEqual(DEFAULTS);
    expect(sanitizeBranding({ heading: 5, primaryFrom: {} })).toEqual(DEFAULTS);
  });
  it("keeps valid values, trims and clips them, and drops unknown keys", () => {
    const s = sanitizeBranding({ heading: "  Acme Mail  ", logoText: "ACMEX", primaryFrom: "#FF0000", defaultTheme: "light", evil: "x" });
    expect(s).toMatchObject({ heading: "Acme Mail", logoText: "ACME", primaryFrom: "#ff0000", defaultTheme: "light" });
    expect(s).not.toHaveProperty("evil");
  });
  it("strips control characters and line breaks", () => {
    expect(sanitizeBranding({ heading: "a\r\nb\u0000c\u2028d" }).heading).toBe("abcd");
  });
  it("rejects anything that is not a plain #rrggbb colour", () => {
    for (const bad of ["red", "#fff", "#12345g", "url(x)", "#ff0000;background:url(//x)", "javascript:1"]) {
      expect(sanitizeBranding({ primaryFrom: bad, primaryTo: bad }).primaryFrom).toBe(DEFAULTS.primaryFrom);
    }
  });
  it("lets subtitle and footer be emptied but not the heading", () => {
    const s = sanitizeBranding({ subtitle: "", footerText: "  ", heading: "", title: "" });
    expect(s).toMatchObject({ subtitle: "", footerText: "", heading: DEFAULTS.heading, title: DEFAULTS.title });
  });
});

describe("card position and page background", () => {
  it("defaults to a centered card and accepts only left, center and right", () => {
    expect(DEFAULTS.layout).toBe("center");
    expect(sanitizeBranding({ layout: "right" }).layout).toBe("right");
    expect(sanitizeBranding({ layout: "left" }).layout).toBe("left");
    expect(sanitizeBranding({ layout: "split" }).layout).toBe("center");
  });
  it("takes a #rrggbb page colour, or empty for the default look", () => {
    expect(sanitizeBranding({ backgroundColor: "#ABCDEF" }).backgroundColor).toBe("#abcdef");
    expect(sanitizeBranding({ backgroundColor: "url(x)" }).backgroundColor).toBe("");
    expect(sanitizeBranding({ backgroundColor: "" }).backgroundColor).toBe("");
  });
  it("keeps the image overlay between 0 and 80", () => {
    expect(sanitizeBranding({ backgroundOverlay: 10 }).backgroundOverlay).toBe(10);
    expect(sanitizeBranding({ backgroundOverlay: "55" }).backgroundOverlay).toBe(55);
    expect(sanitizeBranding({ backgroundOverlay: 500 }).backgroundOverlay).toBe(80);
    expect(sanitizeBranding({ backgroundOverlay: -5 }).backgroundOverlay).toBe(0);
    expect(sanitizeBranding({ backgroundOverlay: "x" }).backgroundOverlay).toBe(DEFAULTS.backgroundOverlay);
    expect(sanitizeBranding({ backgroundOverlay: null }).backgroundOverlay).toBe(DEFAULTS.backgroundOverlay);
  });
  it("accepts only http(s) links and local paths for the link", () => {
    for (const ok of ["https://example.com/help", "http://example.com", "/help"]) expect(sanitizeBranding({ linkUrl: ok }).linkUrl).toBe(ok);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "//evil.example", "ftp://x", 'https://x" onclick="y', "https://a b"]) {
      expect(sanitizeBranding({ linkUrl: bad }).linkUrl).toBe("");
    }
  });
});

describe("detectImage", () => {
  it("recognises the allowed formats by their first bytes", () => {
    expect(detectImage(PNG).ext).toBe("png");
    expect(detectImage(JPG).ext).toBe("jpg");
    expect(detectImage(ICO).ext).toBe("ico");
    expect(detectImage(Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(20)])).ext).toBe("gif");
    expect(detectImage(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(8)])).ext).toBe("webp");
  });
  it("refuses SVG, HTML and text however they are named", () => {
    expect(detectImage(SVG)).toBeNull();
    expect(detectImage(Buffer.from("<html><script>alert(1)</script></html>"))).toBeNull();
    expect(detectImage(Buffer.from("just some text, long enough"))).toBeNull();
  });
});

describe("BrandingStore", () => {
  it("falls back to the defaults and survives a corrupt file", () => {
    expect(store.get()).toEqual(DEFAULTS);
    fs.writeFileSync(path.join(dir, "branding.json"), "{ not json");
    expect(store.get()).toEqual(DEFAULTS);
  });
  it("merges updates and persists them with a private mode", () => {
    store.set({ heading: "Acme" });
    store.set({ primaryFrom: "#00ff00" });
    expect(store.get()).toMatchObject({ heading: "Acme", primaryFrom: "#00ff00", subtitle: DEFAULTS.subtitle });
    expect(fs.statSync(path.join(dir, "branding.json")).mode & 0o777).toBe(0o600);
  });
  it("stores an image under a name the user cannot choose", () => {
    const a = store.putAsset("logo", PNG);
    expect(a).toMatchObject({ ext: "png", mime: "image/png" });
    expect(path.basename(a.file)).toBe("logo.png");
    expect(() => store.putAsset("../../etc/passwd", PNG)).toThrow(BrandingError);
    expect(store.asset("../logo")).toBeNull();
  });
  it("refuses wrong types, SVG, empty and oversized files", () => {
    expect(() => store.putAsset("logo", SVG)).toThrow(/Use PNG/);
    expect(() => store.putAsset("favicon", JPG)).toThrow(BrandingError);
    expect(() => store.putAsset("logo", Buffer.alloc(0))).toThrow(/Empty/);
    expect(() => store.putAsset("favicon", Buffer.concat([PNG, Buffer.alloc(70 * 1024)]))).toThrow(/too large/);
    expect(store.asset("logo")).toBeNull();
  });
  it("replaces an image of another format instead of keeping both", () => {
    store.putAsset("logo", PNG);
    store.putAsset("logo", JPG);
    expect(store.asset("logo").ext).toBe("jpg");
    expect(fs.existsSync(path.join(dir, "branding", "logo.png"))).toBe(false);
  });
  it("ignores a symlink where an image should be", () => {
    fs.mkdirSync(path.join(dir, "branding"));
    fs.symlinkSync("/etc/hosts", path.join(dir, "branding", "logo.png"));
    expect(store.asset("logo")).toBeNull();
  });
  it("removes images and resets everything", () => {
    store.set({ heading: "Acme" });
    store.putAsset("logo", PNG);
    store.putAsset("favicon", ICO);
    expect(store.removeAsset("logo")).toBe(true);
    expect(store.removeAsset("logo")).toBe(false);
    store.reset();
    expect(store.get()).toEqual(DEFAULTS);
    expect(store.asset("favicon")).toBeNull();
  });
});

describe("renderLoginPage", () => {
  const page = "<html><head><title>old</title></head><body><!--BRANDING--><script>x()</script></body></html>";
  it("injects the settings and the title", () => {
    store.set({ title: "Acme Mail", heading: "Hi" });
    store.putAsset("logo", PNG);
    const out = renderLoginPage(page, store);
    expect(out).toContain("<title>Acme Mail</title>");
    const json = out.match(/<script id="branding" type="application\/json">(.*?)<\/script>/s)[1];
    expect(JSON.parse(json)).toMatchObject({ heading: "Hi", logoUrl: expect.stringMatching(/^\/branding\/logo\?v=/), faviconUrl: "" });
  });
  it("cannot be broken out of with markup in the settings", () => {
    store.set({ title: '</title><script>alert(1)</script>', heading: '</script><img src=x onerror=alert(1)>', subtitle: "\u2028<!--" });
    const out = renderLoginPage(page, store);
    expect(out).not.toMatch(/<script>alert\(1\)/);
    expect(out).not.toContain("</script><img");
    expect(out).toContain("&lt;/title&gt;");
    expect(jsonForScript({ a: "</script>" })).not.toContain("</script>");
    expect(brandingPayload(store).heading).toContain("<");
  });
  it("leaves a page without the marker alone", () => {
    expect(renderLoginPage("<title>t</title>", store)).toContain("<title>Login Portal - Modern Edition</title>");
  });
});
