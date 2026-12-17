// Web bot driver: an embedded page in the app's own webview (persistent partition), so
// Jett stays signed in. Honest in the UI: this is a window, not a programmatically
// messageable agent. The ONLY automation exception is the council's Haley seat, which
// is scoped, visible, and stops at login walls — handled in core/skills/council.
export const meta = {
  id: "web",
  label: "Web bot (embedded page)",
  kind: "web",
  description: "An embedded website in its own persistent profile. No scraping, no injection, no automation (council's Haley seat excepted).",
  acceptsModel: false,
};

export const WEB_PRESETS = {
  muse: { label: "Haley / Muse", url: "https://muse.ai", note: "Log in yourself; the app never reads the page." },
  generic: { label: "Any website", url: "", note: "Any site as a tile." },
};

export function create(ctx) {
  const { bot, emit } = ctx;
  const url = bot.driver?.url || WEB_PRESETS[bot.driver?.preset || "muse"].url;
  let status = "idle";
  return {
    get status() {
      return status;
    },
    web: { url, partition: `persist:bot-${bot.id}`, profileDir: bot.id },
    async send() {
      return {
        ok: false,
        error:
          "This is a web bot: a real browser window, not an agent the app can message. Type in the page yourself. (A council run may message Haley there, visibly, when you put her on the council.)",
      };
    },
    async dispose() {},
  };
}
