// Haley / Muse council seat. Wraps the existing email-council flow
// (~/.agents/skills/council/email_council.py) which sends a read-only review
// prompt over the configured Composio Gmail account and polls for Muse's reply.
//
// Secrets (Composio key, email addresses, tokens) live only in
// ~/.config/council/email_council.json (0600) and ~/.cache/council-email (0600).
// This module never reads, copies, or logs them; it only passes the prompt via
// stdin and returns the reply text. Missing credentials/timeouts surface as an
// honest no-score error, never a fabricated score.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { scrub } from "./util.mjs";

const HOME = process.env.HOME || "/home/jett";
export const HALEY_SCRIPT = process.env.HALEY_EMAIL_COUNCIL || path.join(HOME, ".agents", "skills", "council", "email_council.py");
export const HALEY_CONFIG = process.env.COUNCIL_EMAIL_CONFIG || path.join(HOME, ".config", "council", "email_council.json");

// Availability probe without touching secret values.
export function haleyStatus() {
  let script = false;
  let config = false;
  try {
    fs.accessSync(HALEY_SCRIPT, fs.constants.R_OK);
    script = true;
  } catch {}
  try {
    fs.accessSync(HALEY_CONFIG, fs.constants.R_OK);
    config = true;
  } catch {}
  return {
    ok: script && config,
    seat: "haley",
    name: "Haley (Muse)",
    script,
    config,
    reason: !script ? "email_council.py missing" : !config ? "council email config missing" : "",
  };
}

function parseRoundOutput(stdout) {
  const s = String(stdout || "").trim();
  if (!s) return null;
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

// Send one review prompt to the Muse email seat and return her reply text.
export async function haleyAsk(prompt, opts = {}) {
  const status = haleyStatus();
  if (!status.ok) throw new Error(status.reason || "Haley seat unavailable");
  const timeoutSec = Math.max(10, Number(opts.timeout || 300));
  const subject = String(opts.subject || "[Council] Review").slice(0, 180);
  const args = [
    HALEY_SCRIPT,
    "round",
    "--seat",
    "muse",
    "--subject",
    subject,
    "--prompt-file",
    "-",
    "--timeout",
    String(timeoutSec),
    "--interval",
    "5",
  ];
  const result = await new Promise((resolve, reject) => {
    const child = spawn("python3", args, { env: process.env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, (timeoutSec + 30) * 1000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`could not start email council: ${e.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
    try {
      child.stdin.end(String(prompt || ""), "utf8");
    } catch {}
  });

  const parsed = parseRoundOutput(result.out);
  const seat = parsed?.seats?.muse;
  if (!seat) {
    const detail = scrub(result.err || result.out || "").trim().slice(0, 220);
    throw new Error(`email seat failed (${result.code ?? "?"})${detail ? `: ${detail}` : ""}`);
  }
  if (seat.status === "timeout") throw new Error("email timeout");
  if (seat.status !== "review") throw new Error(`no score (${seat.status || "unavailable"})`);
  const body = String(seat.body || "").trim();
  if (body) return body;
  if (typeof seat.score === "number") return `Score ${seat.score}/10`;
  throw new Error("empty reply");
}

export function reviewPrompt(work, instruction) {
  return [
    "Review the following work product, read-only.",
    "Return concise findings with severity and concrete evidence, then end with `Score X/10`.",
    "Do not create, modify, or delete files or run commands that change the workspace. Do not speculate about how this will be graded.",
    "",
    "--- WORK PRODUCT ---",
    work,
    "",
    instruction ? `--- ORIGINAL TASK ---\n${instruction}` : "",
  ].join("\n");
}

// Council seat contract: returns the same seat object the other seats produce.
export async function haleyReview(work, instruction) {
  try {
    const text = await haleyAsk(reviewPrompt(work, instruction));
    const m = text.match(/Score\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*10/i);
    return { seat: "haley", name: "Haley (Muse)", score: m ? Number(m[1]) : null, critique: text };
  } catch (e) {
    return { seat: "haley", name: "Haley (Muse)", score: null, critique: `no score (${e.message})` };
  }
}
