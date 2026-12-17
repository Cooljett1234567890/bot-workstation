// Driver interface. This is the documented mod surface: a bot type is one module
// exporting `meta` plus `create(ctx)` returning an instance.
//
// ctx = {
//   bot            the bot config (bot.json)
//   paths          { dir, workspace, pi, sessions, obscura, convos, ... }
//   emit(event)    push an event to the UI (see below)
//   log(...)       scrubbed logging
//   env()          merged env (never logged)
// }
//
// instance = {
//   status         "idle" | "starting" | "working" | "waiting" | "error"
//   async send({ conversationId, text, groupId })    stream via emit
//   async steer(text)         optional
//   async stop()              optional
//   async setModel(model)     optional
//   async listModels()        optional -> [{id, name, provider}]
//   async introspect()        optional -> { models, capabilities }
//   async dispose()
// }
//
// Events emitted (all carry botId):
//   { type: "status",   status, detail? }
//   { type: "message",  message: {role, text, id, at, tool?} }   final message
//   { type: "delta",    messageId, text }                         streaming
//   { type: "tool",     name, input, output, state }              tool call
//   { type: "computer", lane, action, detail }                    hypruse/Obscura/Chrome
//   { type: "notice",   text, level }

export const CONTRACT_VERSION = 1;

export function emitMessage(ctx, role, text, extra = {}) {
  const message = {
    id: `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    role,
    text,
    at: new Date().toISOString(),
    ...extra,
  };
  ctx.emit({ type: "message", message });
  return message;
}
