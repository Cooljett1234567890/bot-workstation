// Dedicated browser profile per web bot: the fallback when a site refuses the
// embedded webview (muse.ai does today — see docs/spike-webkit-muse.md).
// Same login, separate Chromium profile, nothing scraped or injected.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, readJson, writeJson } from "./util.mjs";

const STATE = path.join(DATA, "browser-profiles.json");

// Sites we have measured as non-embeddable, with the reason, so the UI is honest.
const KNOWN = {
  "muse.ai": {
    embeddable: false,
    reason: "muse.ai is an authenticated Meta app requiring its Accounts Center flow; WebKitGTK gets bounced by its redirect cycle.",
  },
};

export function knownSite(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    for (const [k, v] of Object.entries(KNOWN)) if (host === k || host.endsWith(`.${k}`)) return v;
  } catch {}
  return { embeddable: true };
}

function chromiumBin() {
  for (const b of ["chromium", "google-chrome", "chrome", "chromium-browser"]) {
    try {
      const out = spawn("sh", ["-c", `command -v ${b}`]);
      if (out) return b;
    } catch {}
  }
  return "chromium";
}

export function profileDirFor(botId) {
  const dir = path.join(DATA, "browser-profiles", botId);
  ensure(dir);
  return dir;
}

export function openDedicated(bot, url, { devtoolsPort } = {}) {
  const dir = profileDirFor(bot.id);
  const args = [
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--class=botws-web-bot",
    `--app=${url}`,
  ];
  if (devtoolsPort) args.unshift(`--remote-debugging-port=${devtoolsPort}`);
  const child = spawn(chromiumBin(), args, { detached: true, stdio: "ignore" });
  child.unref();
  const p = path.join(STATE);
  const st = readJson(p, {}) || {};
  st[bot.id] = { url, dir, port: devtoolsPort || null, at: new Date().toISOString(), pid: child.pid };
  ensure(DATA);
  writeJson(p, st);
  return { ok: true, dir, pid: child.pid, port: devtoolsPort || null };
}

export function profileState(botId) {
  const st = readJson(STATE, {}) || {};
  return st[botId] || null;
}
