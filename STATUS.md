# STATUS

Current phase: **Phase 1 — shell + registry + API bots** — feature complete, verified
live. Waiting on the checkpoint before Phase 2.

## Done and verified (live)

- Step 0 inventory → `docs/inventory.md` (T3, Pi, Hermes, OpenCode, Composio, council,
  computer-use availability, CLI harnesses).
- Core + UI run: `./dev.sh 7787`, UI at `http://127.0.0.1:7787`.
- API bot answers a real prompt through `pi --mode rpc` with an isolated agent dir
  (verified: `data/bots/<id>/pi/{models,mcp,settings,SYSTEM,APPEND_SYSTEM}.json`).
- Lanes imported from existing env files: tokenrouter, openrouter, nvidia,
  runcomputer, terarouter, freepi ready; commandcode dormant (no key).
- Hermes profile scan finds default, coder, hugo-the--manager, inbox-triage, each with
  live gateway detection.
- Codex driver talks to `codex app-server` (model/list returns GPT-6-Luna; thread/start
  + turn/start streamed `pong42` in a side test).
- Isolation: Bot A has a private memory fact + an extra MCP; Bot B's agent dir has
  neither, and the isolation guard mechanically blocks cross-bot file access.

## Known gaps

- `chrome-devtools-mcp` is not installed yet and there is no Chrome binary (Chromium
  only, no DevTools endpoint on 9222) — Phase 2 install + verify.
- Claude Code CLI is not installed; the Claude driver is therefore untested.
- Tauri native shell is scaffolded last on purpose (see STATUS note below).

## Resume

```
cd ~/Projects/bot-workstation && ./dev.sh 7787     # core + UI
```
Next: Phase 2 (Hermes tiles, computer use, groups/orchestrator/Composio).
