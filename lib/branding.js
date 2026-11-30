// White-label settings for the web login page: texts, colours, theme and three images.
// Everything lives in the data directory, so a package upgrade never overwrites it.
import fs from "fs";
import path from "path";
import crypto from "crypto";

export const DEFAULTS = Object.freeze({
  title: "Login Portal - Modern Edition",
  heading: "Welcome Back",
  subtitle: "Enter your credentials to access the webmail portal",
  logoText: "MM",
  footerText: "v2.0",
  primaryFrom: "#6366f1",
  primaryTo: "#8b5cf6",
  defaultTheme: "dark",
  layout: "center",
  backgroundColor: "",
  backgroundOverlay: 35,
  linkText: "",
  linkUrl: "",
});

const MAX_LEN = { title: 80, heading: 80, subtitle: 200, logoText: 4, footerText: 120, linkText: 40, linkUrl: 300 };
// These may be emptied on purpose (no subtitle, no footer); the others fall back to the default.
const MAY_BE_EMPTY = new Set(["subtitle", "footerText", "linkText", "linkUrl"]);
const COLOUR = /^#[0-9a-fA-F]{6}$/;
// A link under the login form: http(s) or a path on this site. No javascript:, data: or protocol-relative URLs.
const LINK = /^(https?:\/\/[^\s"'<>\\]+|\/(?!\/)[^\s"'<>\\]*)$/i;

/**
 * No SVG on purpose: it can carry script and would be served from the portal's own origin.
 * Only raster formats whose first bytes are checked below are accepted.
 */
export const ASSET_KINDS = Object.freeze({
  logo: { maxBytes: 256 * 1024, types: ["png", "jpg", "webp", "gif"] },
  favicon: { maxBytes: 64 * 1024, types: ["png", "ico"] },
  background: { maxBytes: 1024 * 1024, types: ["png", "jpg", "webp"] },
});

const MIME = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif", ico: "image/x-icon" };

export const isKind = (k) => typeof k === "string" && Object.hasOwn(ASSET_KINDS, k);

const clean = (v, max) => String(v).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, "").trim().slice(0, max);

/** Keep only known keys with valid values; anything else becomes the default. */
export function sanitizeBranding(input) {
  const src = input && typeof input === "object" ? input : {};
  const out = { ...DEFAULTS };
  for (const key of Object.keys(MAX_LEN)) {
    if (typeof src[key] !== "string") continue;
    const v = clean(src[key], MAX_LEN[key]);
    if (v || MAY_BE_EMPTY.has(key)) out[key] = v;
  }
  if (out.linkUrl && !LINK.test(out.linkUrl)) out.linkUrl = DEFAULTS.linkUrl;
  for (const key of ["primaryFrom", "primaryTo"]) {
    if (typeof src[key] === "string" && COLOUR.test(src[key])) out[key] = src[key].toLowerCase();
  }
  if (src.defaultTheme === "dark" || src.defaultTheme === "light") out.defaultTheme = src.defaultTheme;
  if (src.layout === "left" || src.layout === "center" || src.layout === "right") out.layout = src.layout;
  // Empty means the default animated background.
  if (typeof src.backgroundColor === "string" && COLOUR.test(src.backgroundColor)) out.backgroundColor = src.backgroundColor.toLowerCase();
  else if (src.backgroundColor === "") out.backgroundColor = "";
  const overlay = Number(src.backgroundOverlay);
  if (src.backgroundOverlay !== "" && src.backgroundOverlay !== null && Number.isFinite(overlay)) out.backgroundOverlay = Math.min(80, Math.max(0, Math.round(overlay)));
  return out;
}

/** Identify an image from its first bytes. Returns { ext, mime } or null. */
export function detectImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  let ext = null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) ext = "png";
  else if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ext = "jpg";
  else if (buf.subarray(0, 6).toString("latin1") === "GIF87a" || buf.subarray(0, 6).toString("latin1") === "GIF89a") ext = "gif";
  else if (buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") ext = "webp";
  else if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0 && buf.readUInt16LE(4) > 0) ext = "ico";
  return ext ? { ext, mime: MIME[ext] } : null;
}

function writeAtomic(file, data) {
  const tmp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

export class BrandingError extends Error {}

export class BrandingStore {
  constructor(dir) {
    this.file = path.join(dir, "branding.json");
    this.assetDir = path.join(dir, "branding");
  }

  get() {
    try {
      return sanitizeBranding(JSON.parse(fs.readFileSync(this.file, "utf8")));
    } catch {
      return { ...DEFAULTS };
    }
  }

  /** Merge the given fields into what is stored. Returns the saved settings. */
  set(input) {
    const merged = sanitizeBranding({ ...this.get(), ...(input && typeof input === "object" ? input : {}) });
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeAtomic(this.file, JSON.stringify(merged, null, 2) + "\n");
    return merged;
  }

  /** { file, ext, mime, size, version } for a stored image, or null. */
  asset(kind) {
    if (!isKind(kind)) return null;
    for (const ext of ASSET_KINDS[kind].types) {
      const file = path.join(this.assetDir, `${kind}.${ext}`);
      try {
        const st = fs.lstatSync(file);
        if (!st.isFile()) continue;
        return { file, ext, mime: MIME[ext], size: st.size, version: Math.floor(st.mtimeMs).toString(36) };
      } catch { /* try the next extension */ }
    }
    return null;
  }

  putAsset(kind, buf) {
    if (!isKind(kind)) throw new BrandingError("Unknown image type");
    const rule = ASSET_KINDS[kind];
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw new BrandingError("Empty file");
    if (buf.length > rule.maxBytes) throw new BrandingError(`File too large (max ${Math.floor(rule.maxBytes / 1024)} KB)`);
    const img = detectImage(buf);
    if (!img || !rule.types.includes(img.ext)) throw new BrandingError(`Use ${rule.types.map((t) => t.toUpperCase()).join(", ")}`);
    fs.mkdirSync(this.assetDir, { recursive: true });
    writeAtomic(path.join(this.assetDir, `${kind}.${img.ext}`), buf);
    // A new format must not leave the old file behind, or it could be picked up instead.
    for (const ext of rule.types) if (ext !== img.ext) this.#unlink(path.join(this.assetDir, `${kind}.${ext}`));
    return this.asset(kind);
  }

  removeAsset(kind) {
    if (!isKind(kind)) return false;
    let removed = false;
    for (const ext of ASSET_KINDS[kind].types) removed = this.#unlink(path.join(this.assetDir, `${kind}.${ext}`)) || removed;
    return removed;
  }

  reset() {
    this.#unlink(this.file);
    for (const kind of Object.keys(ASSET_KINDS)) this.removeAsset(kind);
  }

  #unlink(file) {
    try { fs.unlinkSync(file); return true; } catch { return false; }
  }
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** JSON that is safe inside a <script> element. */
export function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** Everything the login page needs, including cache-busted image URLs. */
export function brandingPayload(store) {
  const s = store.get();
  const url = (kind) => {
    const a = store.asset(kind);
    return a ? `/branding/${kind}?v=${a.version}` : "";
  };
  return { ...s, logoUrl: url("logo"), faviconUrl: url("favicon"), backgroundUrl: url("background") };
}

/** Put the settings into the login page, so the first paint already has them. */
export function renderLoginPage(html, store) {
  const p = brandingPayload(store);
  return html
    .replace(/<title>[^<]*<\/title>/, `<title>${esc(p.title)}</title>`)
    .replace("<!--BRANDING-->", `<script id="branding" type="application/json">${jsonForScript(p)}</script>`);
}
