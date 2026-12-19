// One real call per lane. Used by the settings panel and the acceptance tests, so the
// app can tell the user which lane is actually working right now.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure } from "./util.mjs";

function run(cmd, args, timeout = 60000, env = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: (stdout || "").trim(), err: err ? String(stderr || err).slice(0, 500) : null });
    });
  });
}

export async function testHypruse() {
  const t0 = Date.now();
  const r = await run("uvx", ["hypruse", "desktop", "--json"], 90000, { HYPRUSE_BACKGROUND: "1" });
  let windows = 0;
  try {
    const j = JSON.parse(r.out.split("\n").filter(Boolean).pop());
    windows = (j.result?.windows || j.windows || []).length;
  } catch {}
  return { ok: r.ok, ms: Date.now() - t0, detail: r.ok ? `${windows} windows visible` : r.err, raw: r.ok ? undefined : r.err };
}

export async function testObscura(opts = {}) {
  const t0 = Date.now();
  const out = path.join(DATA, "lane-tests");
  ensure(out);
  // Per-bot Obscura profile (storage-dir), so cookies/storage never cross bots.
  const botId = opts.botId || opts.bot || null;
  const profile = botId ? path.join(DATA, "bots", botId, "obscura") : path.join(out, "obscura-profile");
  ensure(profile);
  // Render a trivial page through obscura's own renderer into a png.
  const file = path.join(out, botId ? `obscura-${botId}.png` : "obscura-test.png");
  const r = await run("obscura", ["fetch", "https://example.com", "--stealth", "--storage-dir", profile, "--screenshot", file], 90000);
  const ok = r.ok && fs.existsSync(file) && fs.statSync(file).size > 1000;
  return { ok, ms: Date.now() - t0, detail: ok ? `rendered ${fs.statSync(file).size} B` : r.err || r.out.slice(0, 300), path: ok ? file : null, profile, botId };
}

export async function testChrome() {
  const t0 = Date.now();
  const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
  const mcpBin = path.join(ROOT, "node_modules/.bin/chrome-devtools-mcp");
  if (!fs.existsSync(mcpBin)) {
    return { ok: false, ms: Date.now() - t0, detail: "chrome-devtools-mcp not installed (run npm install)", needs: "npm install" };
  }
  const mcp = await run(mcpBin, ["--version"]);
  if (!mcp.ok) return { ok: false, ms: Date.now() - t0, detail: `chrome-devtools-mcp failed to start: ${mcp.err || mcp.out}`, needs: "reinstall chrome-devtools-mcp" };
  // chrome-devtools-mcp --autoConnect needs a DevTools endpoint; probe Chromium first.
  const has = await run("sh", ["-c", "command -v chromium || command -v google-chrome || command -v chrome"]);
  if (!has.ok) return { ok: false, ms: Date.now() - t0, detail: "no Chromium/Chrome binary found", needs: "install Chromium/Chrome" };
  const listing = await run("sh", ["-c", "curl -s --max-time 3 http://127.0.0.1:9222/json/version"]);
  const attached = listing.ok && /Browser/.test(listing.out);
  return {
    ok: attached,
    ms: Date.now() - t0,
    detail: attached
      ? `chrome-devtools-mcp ${mcp.out} · Chromium DevTools reachable on 9222`
      : `chrome-devtools-mcp ${mcp.out} installed; Chromium has no DevTools endpoint on 9222 (--autoConnect needs --remote-debugging-port)`,
    needs: attached ? null : "start Chromium with --remote-debugging-port=9222",
  };
}
