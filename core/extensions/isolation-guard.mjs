// Bot isolation guard (Pi extension, loaded into every API bot).
//
// The OS gives every bot its own agent dir, workspace and MCP set, but a `bash`
// tool can still reach any path. This makes "never read another bot's files" a
// real boundary instead of an instruction the model may ignore:
//   - paths under data/bots/<otherId>/ are refused for read/write/edit/bash
//   - the bot's own bot.json stays readable (it needs its config)
//   - sharing happens through the botnet tool, which asks the other bot
export default function (pi) {
  const ROOT = process.env.BOTWS_ROOT || "";
  const SELF = process.env.BOTWS_BOT_ID || "";
  const BOTS = `${ROOT}/data/bots`;

  function otherBotPath(text) {
    if (!text || !ROOT) return null;
    const norm = String(text);
    // any reference to another bot's directory
    const m = norm.match(new RegExp(`${escapeRe(BOTS)}/(bot_[A-Za-z0-9]+)`, "g"));
    if (!m) return null;
    for (const hit of m) {
      const id = hit.slice(hit.lastIndexOf("/") + 1);
      if (id && id !== SELF) return id;
    }
    // a broad path like data/bots/* glob also gives cross-bot reach
    if (/data\/bots\/\*|data\/bots\/$|data\/bots["'\s]/.test(norm)) return "*";
    return null;
  }

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function deny(what, target) {
    return {
      block: true,
      reason:
        `Refused: ${what} would reach ${target}, which is another bot's private folder. ` +
        `Bots never read each other's files. Ask that bot with the bot_message tool and it will answer from its own memory.`,
    };
  }

  pi.on("tool_call", async (event) => {
    const name = event.toolName;
    if (name === "read" || name === "write" || name === "edit" || name === "ls" || name === "grep" || name === "find") {
      const target = event.input?.path || event.input?.pattern || event.input?.cwd || "";
      const other = otherBotPath(target);
      if (other) return deny(`${name}`, other === "*" ? "the bots directory" : `bot ${other}`);
      return;
    }
    if (name === "bash") {
      const cmd = event.input?.command || "";
      const other = otherBotPath(cmd);
      if (other) return deny("this command", other === "*" ? "the bots directory" : `bot ${other}`);
      // A bare `cd` into the bot root, then reads, still hits the guard on every path.
      if (/data\/bots/.test(cmd) && !/data\/bots\/[^/]*\/workspace/.test(cmd)) {
        if (new RegExp(`data/bots/${SELF}`).test(cmd)) return; // own dir is fine
        return deny("this command", "the bots directory");
      }
    }
  });

  // Tell the model the rule once, with the actual path shapes.
  pi.on("before_agent_start", async (event) => {
    const extra =
      `\nIsolation: your private folder is ${BOTS}/${SELF}/. ` +
      `Other bots' folders under ${BOTS}/ are off limits at the tool level. ` +
      `To get something from another bot, use bot_message (one recipient) — it answers from its own memory.`;
    if (event?.systemPromptOptions?.sections) {
      event.systemPromptOptions.sections.push({ title: "Isolation", text: extra.trim() });
    }
    return event;
  });
}
