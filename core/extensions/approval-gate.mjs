// Pi extension: gate bash/write/edit and network tools behind the core approval
// queue. Default-deny when Jett does not answer in time. Loaded next to
// isolation-guard.mjs for every API bot.
export default function (pi) {
  const CORE = process.env.BOTWS_CORE || `http://127.0.0.1:${process.env.BOTWS_PORT || "7787"}`;
  const BOT = process.env.BOTWS_BOT_ID || "";
  const GATED_TOOLS = new Set(["bash", "write", "edit"]);
  const NETWORK_RE = /^(web_?fetch|web_?search|fetch|http|browse|browser|net_|curl|wget)/i;

  function gated(name) {
    if (GATED_TOOLS.has(name)) return true;
    if (NETWORK_RE.test(name)) return true;
    return false;
  }

  pi.on("tool_call", async (event) => {
    const name = String(event?.toolName || "");
    if (!gated(name)) return;
    if (!BOT) return { block: true, reason: "Refused: bot id missing for approval check." };
    const input = event?.input || {};
    const detail =
      name === "bash"
        ? String(input.command || "")
        : name === "write" || name === "edit"
          ? `${input.path || ""}`
          : JSON.stringify(input);
    let decision = "deny";
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 150000);
      if (typeof timer.unref === "function") timer.unref();
      const res = await fetch(`${CORE}/api/approvals/request`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          botId: BOT,
          tool: name,
          kind: GATED_TOOLS.has(name) ? "tool" : "network",
          title: `${name} wants approval`,
          detail: detail.slice(0, 1000),
        }),
        signal: ac.signal,
      });
      clearTimeout(timer);
      const j = await res.json().catch(() => ({}));
      decision = j.decision === "allow" ? "allow" : "deny";
    } catch {
      decision = "deny";
    }
    if (decision === "allow") return;
    return {
      block: true,
      reason: `Denied: ${name} needs Jett's approval and was not allowed (or timed out). Do not retry this action without asking.`,
    };
  });
}
