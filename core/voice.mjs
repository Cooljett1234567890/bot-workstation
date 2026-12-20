import fs from "node:fs";
import path from "node:path";
import { DATA, readJson, writeJson, scrub } from "./util.mjs";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { vault } from "./vault.mjs";

export const STT_MODEL = "whisper-large-v3-turbo";
export const VOICES = [
  { id: "en-US-AvaMultilingualNeural", label: "Ava — US English" },
  { id: "en-US-AndrewMultilingualNeural", label: "Andrew — US English" },
  { id: "en-US-EmmaMultilingualNeural", label: "Emma — US English" },
  { id: "en-US-BrianMultilingualNeural", label: "Brian — US English" },
  { id: "en-GB-SoniaNeural", label: "Sonia — UK English" },
  { id: "en-GB-RyanNeural", label: "Ryan — UK English" },
];
export const RATES = ["-15%", "-10%", "-5%", "+0%", "+5%", "+10%", "+15%"];
const CONFIG_PATH = path.join(DATA, "voice.json");
const MAX_AUDIO = 20 * 1024 * 1024;
const DEFAULT_VOICE = VOICES[0].id;
const DEFAULT_RATE = "+0%";

function config() {
  return readJson(CONFIG_PATH, {}) || {};
}
function resolvedKey(cfg = config()) {
  try {
    const fromVault = vault().get("GROQ_API_KEY");
    if (typeof fromVault === "string" && fromVault.trim()) return { key: fromVault.trim(), source: "vault" };
  } catch {}
  if (typeof cfg.groqApiKey === "string" && cfg.groqApiKey.trim()) return { key: cfg.groqApiKey.trim(), source: "config" };
  if (process.env.GROQ_API_KEY) return { key: process.env.GROQ_API_KEY, source: "env" };
  if (process.env.BOTWS_GROQ_API_KEY) return { key: process.env.BOTWS_GROQ_API_KEY, source: "env" };
  return { key: null, source: null };
}

export function getVoiceConfig() {
  const cfg = config();
  const key = resolvedKey(cfg);
  return {
    hasGroqKey: !!key.key,
    keySource: key.source,
    sttModel: STT_MODEL,
    ttsProvider: "edge-tts",
    voice: VOICES.some((v) => v.id === cfg.voice) ? cfg.voice : DEFAULT_VOICE,
    rate: RATES.includes(cfg.rate) ? cfg.rate : DEFAULT_RATE,
    autoSpeak: cfg.autoSpeak === true,
    autoSend: cfg.autoSend === true,
    voices: VOICES,
    rates: RATES,
  };
}

export function updateVoiceConfig(patch = {}) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Expected a voice config object");
  const cfg = config();
  if (patch.clearGroqKey === true) {
    delete cfg.groqApiKey;
    try { vault().remove("GROQ_API_KEY"); } catch {}
  }
  if (typeof patch.groqApiKey === "string" && patch.groqApiKey.trim()) {
    try { vault().set("GROQ_API_KEY", patch.groqApiKey.trim()); delete cfg.groqApiKey; } catch { cfg.groqApiKey = patch.groqApiKey.trim(); }
  }
  if (patch.voice !== undefined) {
    if (!VOICES.some((v) => v.id === patch.voice)) throw new Error("Invalid voice");
    cfg.voice = patch.voice;
  }
  if (patch.rate !== undefined) {
    if (!RATES.includes(patch.rate)) throw new Error("Invalid speech rate");
    cfg.rate = patch.rate;
  }
  for (const name of ["autoSpeak", "autoSend"]) {
    if (patch[name] !== undefined) cfg[name] = !!patch[name];
  }
  writeJson(CONFIG_PATH, cfg);
  fs.chmodSync(CONFIG_PATH, 0o600);
  return getVoiceConfig();
}

function statusError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export async function transcribeAudio(buffer, mimeType, { language } = {}) {
  const { key } = resolvedKey();
  if (!key) throw statusError("Groq API key is not configured", 400);
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw statusError("Audio is empty or invalid", 400);
  if (buffer.length > MAX_AUDIO) throw statusError("Audio exceeds the 20 MB limit", 413);
  const types = {
    "audio/webm": "webm", "audio/ogg": "ogg", "audio/wav": "wav", "audio/x-wav": "wav",
    "audio/mp4": "m4a", "audio/m4a": "m4a", "audio/mpeg": "mp3",
  };
  const type = String(mimeType || "").split(";", 1)[0].trim().toLowerCase();
  const ext = types[type] || "webm";
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: type || "audio/webm" }), `audio.${ext}`);
  form.append("model", STT_MODEL);
  form.append("response_format", "json");
  if (typeof language === "string" && language.trim()) form.append("language", language.trim());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
      method: "POST", headers: { authorization: `Bearer ${key}` }, body: form, signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      let message = payload?.error?.message || payload?.error || `Groq returned HTTP ${response.status}`;
      message = scrub(String(message));
      if (key) message = message.split(key).join("[redacted]");
      throw statusError(message, 502);
    }
    return { text: String(payload?.text || "").trim(), model: STT_MODEL, bytes: buffer.length };
  } catch (error) {
    if (error.status) throw error;
    throw statusError(error.name === "AbortError" ? "Groq transcription timed out" : `Groq transcription failed: ${scrub(error.message || error)}`, 502);
  } finally {
    clearTimeout(timer);
  }
}

function plainText(value) {
  return String(value ?? "")
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/^```[^\n]*\n?/, "").replace(/```$/, ""))
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|\*|_|~~/g, "")
    .replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/\s+/g, " ").trim().slice(0, 12_000);
}

function splitText(text, limit = 1800) {
  const chunks = [];
  while (text.length > limit) {
    let cut = Math.max(text.lastIndexOf(". ", limit), text.lastIndexOf("! ", limit), text.lastIndexOf("? ", limit));
    if (cut < limit * 0.55) cut = text.lastIndexOf(" ", limit);
    if (cut <= 0) cut = limit;
    chunks.push(text.slice(0, cut + (text[cut] === " " ? 0 : 1)).trim());
    text = text.slice(cut + (text[cut] === " " ? 1 : 0)).trim();
  }
  if (text) chunks.push(text);
  return chunks;
}

export async function speakText(text, { voice = DEFAULT_VOICE, rate = DEFAULT_RATE } = {}) {
  const clean = plainText(text);
  if (!clean) throw statusError("Text is empty", 400);
  const selectedVoice = VOICES.some((v) => v.id === voice) ? voice : DEFAULT_VOICE;
  const selectedRate = RATES.includes(rate) ? rate : DEFAULT_RATE;
  const chunks = splitText(clean);
  try {
    const buffers = [];
    for (const chunk of chunks) {
      const tts = new MsEdgeTTS({ connectionTimeoutMs: 15_000, synthesisTimeoutMs: 45_000 });
      await tts.setMetadata(selectedVoice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      try {
        const { audioStream } = await tts.toStream(chunk, { rate: selectedRate });
        const parts = [];
        for await (const part of audioStream) parts.push(Buffer.from(part));
        if (!parts.length) throw new Error("Edge TTS returned no audio");
        buffers.push(Buffer.concat(parts));
      } finally {
        tts.close();
      }
    }
    return Buffer.concat(buffers);
  } catch (error) {
    throw statusError(`Edge TTS failed: ${scrub(error.message || error)}`, 502);
  }
}
