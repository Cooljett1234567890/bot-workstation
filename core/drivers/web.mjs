// Web bot driver: an embedded page in the app's own webview (persistent partition), so
// Jett stays signed in. Honest in the UI: this is a window, not a programmatically
// messageable agent. Sending from the composer opens or focuses that bot's dedicated
// Chromium window and reports the real result in-thread.
import { openDedicated } from "../browser.mjs";

export const meta = {
  id: "web",
  label: "Web bot (dedicated window)",
  kind: "web",
  description: "A real website in its own dedicated Chromium window and persistent profile. No scraping, no injection, no automation (council's Haley seat excepted).",
  acceptsModel: false,
};

export const WEB_PRESETS = {
  muse: { label: "Muse", url: "https://muse.ai", note: "Log in yourself; the app never reads the page." },
  generic: { label: "Any website", url: "", note: "Any site as a tile." },
};

export function webInfo(bot) {
  const url = bot.driver?.url || WEB_PRESETS[bot.driver?.preset || "muse"]?.url || "https://muse.ai";
  return { url, partition: `persist:bot-${bot.id}`, profileDir: bot.id };
}

export function create(ctx) {
  const { bot } = ctx;
  const url = webInfo(bot).url;
  let status = "idle";
  return {
    get status() {
      return status;
    },
    web: webInfo(bot),
    async send() {
      const r = await openDedicated(bot, url);
      if (!r.ok) {
        const text = `Could not open ${bot.name}'s browser window (${url}): ${r.error}`;
        ctx.emit({ type: "notice", level: "error", text });
        return { ok: false, error: text };
      }
      const text = r.alreadyRunning
        ? `Focused ${bot.name}'s open Chromium window (${url}). Type in that window — this app never reads or injects into the page.`
        : `Opened ${url} in ${bot.name}'s dedicated Chromium window. Log in there; messages sent here open or focus that window.`;
      ctx.emit({ type: "notice", level: "info", text });
      return { ok: true, alreadyRunning: !!r.alreadyRunning, pid: r.pid };
    },
    async dispose() {},
  };
}
