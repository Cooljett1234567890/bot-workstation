// Small shared helpers. No secrets ever get logged here.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
export const DATA = process.env.BOTWS_DATA
  ? path.resolve(process.env.BOTWS_DATA)
  : path.join(ROOT, "data");

export function ensure(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}
export function id(prefix = "b") {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}
export function readJson(p, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}
export function writeJson(p, obj) {
  ensure(path.dirname(p));
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, p);
}
export function readText(p, fallback = "") {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return fallback;
  }
}
export function writeText(p, text) {
  ensure(path.dirname(p));
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, p);
}
export function appendJsonl(p, obj) {
  ensure(path.dirname(p));
  fs.appendFileSync(p, JSON.stringify(obj) + "\n");
}
export function readJsonl(p) {
  return readText(p, "")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// Anything that looks like a key gets masked on its way to a log or the UI.
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bck_[A-Za-z0-9_-]{12,}/g,
  /\b(?:api[_-]?key|token|bearer|secret|password)\s*[:=]\s*\S+/gi,
];
export function scrub(s) {
  if (typeof s !== "string") s = String(s ?? "");
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m) => m.slice(0, 4) + "***");
  return out;
}
export function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), scrub(args.join(" ")));
}
