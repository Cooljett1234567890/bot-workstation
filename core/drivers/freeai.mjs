// FreeAI native driver, exposed but disabled by default. The wire protocol is a
// plain OpenAI-compatible chat completion at www.freeai.com (ported from the
// Python T3 adapter), but its free models were poor and Jett removed FreeAI from
// the council, so sends are refused unless explicitly enabled for a one-off test.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { id, scrub } from "../util.mjs";

export const meta = {
  id: "freeai",
  label: "FreeAI (disabled)",
  kind: "adapter",
  description:
    "Native FreeAI chat-completions driver (OpenAI-compatible endpoint). Exposed for completeness but off by default: the free models are poor.",
  requires: "FREEAI_API_KEY or ~/.local/share/t3-adapters/.freeai-api-key (disabled by default)",
  acceptsModel: true,
  disabled: true,
};

const HOME = process.env.HOME || os.homedir();
const KEY_FILE = path.join(HOME, ".local", "share", "t3-adapters", ".freeai-api-key");
const ENDPOINT = "https://www.freeai.com/api/v1/chat/completions";

export const FREEAI_MODELS = [
  { id: "auto/coding:free", name: "Auto Coding (Free)" },
  { id: "auto/chat:free", name: "Auto Chat (Free)" },
  { id: "auto/reasoning:free", name: "Auto Reasoning (Free)" },
  { id: "cheaperinference/muse-ember-1.1", name: "Muse Ember 1.1" },
];
export const DEFAULT_MODEL = FREEAI_MODELS[0].id;

function readKey() {
  if (process.env.FREEAI_API_KEY) return process.env.FREEAI_API_KEY.trim();
  try {
    return fs.readFileSync(KEY_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

export function isEnabled() {
  return process.env.BOTWS_ENABLE_FREEAI === "1";
}

// ── driver instance -----------------------------------------------------------
export function create(ctx) {
  const { bot } = ctx;
  let status = "idle";
  let selectedModel = FREEAI_MODELS.some((m) => m.id === bot.model) ? bot.model : DEFAULT_MODEL;

  const emit = (ev) => {
    try {
      ctx.emit(ev);
    } catch {}
  };
  const setStatus = (s, detail = "") => {
    status = s;
    emit({ type: "status", status: s, detail });
  };
  const notice = (text, level = "info") => emit({ type: "notice", text, level });

  return {
    meta,
    get status() {
      return status;
    },
    async send({ text }) {
      if (!isEnabled()) {
        const error = "FreeAI is disabled (models are poor; kept off by default)";
        notice(error, "warn");
        setStatus("idle", error);
        return { ok: false, error };
      }
      const key = readKey();
      if (!key) {
        const error = "freeai API key missing: save it to ~/.local/share/t3-adapters/.freeai-api-key or set FREEAI_API_KEY";
        notice(error, "error");
        setStatus("error", error);
        return { ok: false, error };
      }
      if (!FREEAI_MODELS.some((m) => m.id === selectedModel)) {
        const error = `unknown FreeAI model ${selectedModel}`;
        notice(error, "error");
        setStatus("error", error);
        return { ok: false, error };
      }
      setStatus("working");
      try {
        const res = await fetch(ENDPOINT, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: selectedModel,
            messages: [{ role: "user", content: text }],
            max_tokens: 8000,
          }),
          signal: AbortSignal.timeout(120000),
        });
        const bodyText = await res.text();
        if (!res.ok) throw new Error(`FreeAI HTTP ${res.status}: ${scrub(bodyText.slice(0, 400))}`);
        let data;
        try {
          data = JSON.parse(bodyText || "{}");
        } catch {
          throw new Error(`FreeAI returned invalid JSON: ${scrub(bodyText.slice(0, 200))}`);
        }
        const out = data?.choices?.[0]?.message?.content;
        if (typeof out !== "string" || !out.trim()) {
          throw new Error(`FreeAI returned no assistant content: ${scrub(bodyText.slice(0, 300))}`);
        }
        setStatus("idle");
        emit({
          type: "message",
          message: { id: id("m"), role: "assistant", text: out, at: new Date().toISOString(), model: selectedModel },
        });
        return { ok: true, reply: out };
      } catch (e) {
        const error = scrub(String(e?.message || e));
        notice(error, "error");
        setStatus("error", error);
        return { ok: false, error };
      }
    },
    async listModels() {
      return FREEAI_MODELS.map((m) => ({ ...m }));
    },
    async setModel(model) {
      const wanted = String(model || "");
      if (!FREEAI_MODELS.some((m) => m.id === wanted)) {
        return {
          ok: false,
          error: `unknown FreeAI model ${wanted}; available: ${FREEAI_MODELS.map((m) => m.id).join(", ")}`,
        };
      }
      selectedModel = wanted;
      return { ok: true, model: wanted };
    },
    async introspect() {
      return {
        models: FREEAI_MODELS.map((m) => ({ ...m })),
        model: selectedModel,
        disabled: !isEnabled(),
        capabilities: { streaming: false, modelSwitch: true },
      };
    },
    dispose() {},
  };
}
