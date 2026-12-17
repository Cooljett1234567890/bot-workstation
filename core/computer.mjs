// Computer-use state: the shared desktop lock, Chrome lock, and per-lane health tests.
// One real computer (Jett's laptop), three lanes, one shared UI.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, readJson } from "./util.mjs";

export const LANES = {
  hypruse: { label: "Computer", tool: "hypruse", color: "#7aa2f7" },
  obscura: { label: "Obscura", tool: "obscura", color: "#9ece6a" },
  chrome: { label: "Chrome", tool: "chrome-devtools-mcp", color: "#e0af68" },
};

const LOCKS_FILE = path.join(DATA, "locks.json");

export function setComputerLocks({ chromeParallel = false } = {}) {
  const cur = readJson(LOCKS_FILE, {}) || {};
  const next = { ...cur, chromeParallel: !!chromeParallel };
  ensure(DATA);
  fs.writeFileSync(LOCKS_FILE, JSON.stringify(next, null, 2));
  return next;
}

export async function computerStatus() {
  const locks = readJson(LOCKS_FILE, {}) || {};
  const health = readJson(path.join(DATA, "computer-health.json"), {}) || {};
  const lanes = {};
  await Promise.all(
    Object.entries(LANES).map(async ([id, l]) => {
      lanes[id] = { ...l, ok: await hasTool(id), version: await toolVersion(id) };
    })
  );
  return {
    lanes,
    locks: { ...locks, desktop: health.lock || null },
    rules: {
      desktop: "hypruse input is serialized: one bot drives the desktop at a time; others queue on a visible lock.",
      chrome: locks.chromeParallel ? "Chrome lane parallel (not recommended: it is your real browser)." : "Chrome lane: one bot at a time (it is your real Chromium).",
      obscura: "Obscura: per-bot isolated profile, bots browse in parallel.",
    },
  };
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000 }, (err, stdout, stderr) => resolve({ ok: !err, out: (stdout || stderr || "").trim() }));
  });
}

export async function hasTool(id) {
  if (id === "hypruse") return true; // runs via uvx
  const r = await run("sh", ["-c", `command -v ${id === "chrome" ? "chromium" : id}`]);
  return r.ok;
}
export async function toolVersion(id) {
  try {
    if (id === "hypruse") return (await run("uvx", ["hypruse", "--version"])).out.split("\n")[0];
    if (id === "obscura") return (await run("obscura", ["--version"])).out;
    if (id === "chrome") return (await run("sh", ["-c", "chromium --version"])).out;
  } catch {}
  return null;
}

// One real call per lane, so "installed" is not confused with "works".
export async function laneTests(only) {
  const out = {};
  const want = only ? [only] : Object.keys(LANES);
  const { testHypruse, testObscura, testChrome } = await import("./computer-tests.mjs");
  for (const lane of want) {
    if (lane === "hypruse") out.hypruse = await testHypruse();
    if (lane === "obscura") out.obscura = await testObscura();
    if (lane === "chrome") out.chrome = await testChrome();
  }
  ensure(DATA);
  fs.writeFileSync(path.join(DATA, "lane-tests.json"), JSON.stringify({ at: new Date().toISOString(), out }, null, 2));
  return out;
}
