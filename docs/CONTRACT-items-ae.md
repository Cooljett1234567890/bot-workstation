# Items A–E contract (frozen before implementation)

This file is the interface contract for the "Needs you" canvas (A), idempotent
delivery (B), encrypted secrets vault (C), in-app routines (D) and mobile PWA
access (E). New code lives in dedicated modules; `core/server.mjs` and
`ui/app.js` are integrated centrally so parallel work never edits the same file.

## Shared conventions

- Node builtins only for new core logic (`node:crypto`, `node:http`, `node:test`,
  `node:child_process`). No new npm dependencies.
- All data goes under `DATA` from `core/util.mjs` (override with `BOTWS_DATA`).
  New files/directories are mode `0600`/`0700` where they may hold state.
- `scrub()` from `core/util.mjs` redacts both pattern secrets and every live
  vault value. All transcripts, logs, WS frames, audit entries, HTTP errors and
  tool output pass through `scrub`/`scrubDeep`.
- Every mutating HTTP route requires JSON body parsed by the existing
  `readBody`. Unknown routes keep the current 404 behaviour.
- Tests use `node --test test/` and temp `BOTWS_DATA`; tests only use dummy
  secrets and never print real keys.

## Item B — Idempotent delivery (`core/deliveries.mjs`)

States: `pending -> sending -> accepted -> replied`, with `failed` reachable
from `pending|sending|accepted`, and `failed -> pending` on retry. `replied` is
terminal. Dismissing a failed record sets `dismissed: true` (it stays in the
store, disappears from Needs-you).

Delivery record:

```js
{
  id,                    // client-generated or server-generated, stable across retries
  botId, conversationId, groupId: null | string,
  text,                  // scrubbed before persistence
  source,                // "chat" | "queue" | "group" | "routine" | "mobile" | ...
  state,                 // pending | sending | accepted | replied | failed
  attempts,              // number of dispatch attempts
  error: null | string,  // scrubbed
  queueItemId: null | string,
  replyMessageId: null | string,
  dismissed: false,
  createdAt, updatedAt, acceptedAt, repliedAt, failedAt
}
```

Persistence: per-bot file `data/deliveries/<botId>.json` (atomic write, 0600).
Reloaded on start; an `id` already in the store is never reset by a duplicate
`create`. Factory `createDeliveryStore({ dir, notify })` returns:

- `create({ id, botId, conversationId, text, source }) -> { record, duplicate }`
- `get(id, botId?)`, `find(id, botId?)`, `list({ status, botId } = {})`
- `transition(id, next, patch)` (throws on illegal transition)
- `update(id, patch, botId?)`
- `markSending(id)`, `markAccepted(id, patch)`, `markReplied(id, patch)`, `markFailed(id, error)`
- `retry(id, botId?)` (only failed; resets to pending, same id, clears dismissed/error)
- `dismiss(id, botId?)` (sets dismissed true; only failed or terminal)
- `load()`, `flush()`
- `notify` callback `(record, eventKind) => void` is invoked on every change;
  the server broadcasts `{ kind: "delivery", delivery: record }`.

Singleton exports bound to `DATA/deliveries` mirror the factory plus
`getStore()`. Server dispatch is idempotent by id: a duplicate `create` with an
existing non-`pending` state answers with the current record and never calls the
provider again. A duplicate `pending` record is dispatched at most once (the
server suppresses in-flight ids). Ambiguous `sending` records are reconciled on
startup/reconnect by checking whether the bot conversation already contains a
user message with `deliveryId === id`; present => `accepted` (no re-dispatch),
absent => reset to `pending` and dispatch once. Retry always reuses the same id.

WS frames:

- client `{ kind: "send", id, botId, text, conversationId }` (id optional for old
  clients; server generates one if missing). Server creates/dedupes, then emits
  `{ kind: "delivery", delivery }` transitions.
- client `{ kind: "delivery-sync", ids: [...] }` -> server answers
  `{ kind: "delivery-state", states: [...] }` with current records (or null for
  unknown ids) and never re-dispatches. Reconnect code resends `send` only for
  ids still `pending`; `sending`/`accepted` wait for `delivery-sync` state.
- client `{ kind: "delivery-retry", id, botId }` /
  `{ kind: "delivery-dismiss", id }`.

HTTP:

- `GET /api/deliveries?status=&botId=` -> `{ deliveries: [...] }`
- `POST /api/deliveries/:id/retry` -> `{ ok, delivery }` (same id)
- `POST /api/deliveries/:id/dismiss` -> `{ ok, delivery }`

The UI keeps a delivery id per outbound bubble (`dlv_<random>`), reused on every
retry/reconnect. A send is displayed once (bubble keyed by delivery id).

## Item D — Routines (`core/scheduler.mjs`)

Store `data/routines.json` (`{ routines: [...] }` or array tolerated);
history `data/routine-history/<routineId>.jsonl`. Routine:

```js
{
  id: "rt_...", botId, name, prompt, enabled: true,
  schedule: { type: "cron", expr: "*/5 * * * *" } | { type: "every", minutes: 5 },
  overlap: "skip" | "queue",
  maxRuntimeSec: 300,
  missed: "run_once" | "skip",
  nextRunAt: ISO | null, lastRunAt: ISO | null,
  lastStatus: null | "ok" | "error" | "running" | "timeout" | "skipped",
  lastResult: string, createdAt, updatedAt
}
```

Exports:

- `parseCron(expr)` -> field sets; `validateCron(expr)` throws on malformed or
  >1/minute expressions; `cronMatches(date, parsed)`; `nextCronRun(expr, after)`;
  `describeSchedule(schedule)` -> human string ("every 5 minutes", "every
  weekday at 08:00", or `cron <expr>`).
- `createScheduler({ file, historyDir, runRoutine, now, setTimer, clearTimer })`
  with `init()/start()/stop()/tick(date)`, CRUD `list/get/create/update/remove`,
  `runNow(id)`, `history(id)`, `nextRun(routine, after)`. Singleton bound to
  `DATA/routines.json` and `DATA/routine-history`, with `startScheduler()`,
  `stopScheduler()`, `scheduler()`, plus exported CRUD wrappers.
- `runRoutine({ routine, deliveryId, signal })` is provided by the server and
  returns `{ ok, summary }`. `deliveryId` is deterministic per slot
  (`rt_<routineId>_<slotISO>`) so restart/duplicate ticks cannot post twice; the
  server feeds it into the Item B store.
- One timer in core, `unref()`ed, aligned to the next minute. Overlap `skip`
  records a skipped attempt; `queue` queues at most one run for the next slot.
  `maxRuntimeSec` aborts the run and records `timeout`. On startup, past-due
  enabled routines run once immediately when `missed === "run_once"`, otherwise
  just reschedule. Disabled routines never fire.
- HTTP: `GET /api/routines`, `POST /api/routines`, `GET /api/routines/:id`,
  `PATCH /api/routines/:id`, `DELETE /api/routines/:id`,
  `POST /api/routines/:id/run`, `GET /api/routines/:id/history`.
- WS broadcasts `{ kind: "routines", routines: [...] }` after changes/fires;
  each finished run also broadcasts `{ kind: "routine-run", id, routineId,
  botId, status, at }`.

## Item C — Vault (`core/vault.mjs`, `core/mcp/vault.mjs`)

Encrypted store `data/vault/vault.json` (0600, directory 0700), versioned
envelope; every entry individually encrypted with AES-256-GCM, random 12-byte
nonce, 16-byte tag; plaintext inside each entry is `NAME=VALUE` (`.env` line)
and only exists in memory. Master key: libsecret via `secret-tool lookup
service bot-workstation vault master` when available/non-empty, otherwise
`data/vault/key` (32 random bytes, 0600) with `vaultStatus().warning` set.
`BOTWS_VAULT_DISABLE_SECRET_TOOL=1` forces the file key for tests.

Factory `createVault({ dataDir, homeDir, disableSecretTool, now })` (and
singleton exports bound to `DATA`) provide:

- `status() -> { ok, keySource: "libsecret"|"file", warning: string|null, path, count }`
- `list() -> [{ name, updatedAt, lastUsedAt }]` (names/metadata only, never values)
- `names()`, `has(name)`, `set(name, value)` (write-only; validates `NAME`),
  `remove(name)`
- `get(name)` internal read (never exposed as an HTTP/MCP response)
- `envText(names?) -> "KEY=VALUE\n..."` memory-only decode
- `markUsed(name)`
- `allowlistFor(bot) -> string[]` (from `bot.vault` / `bot.secrets`, else `[]`)
- `useSecret({ botId, bot, name, action, why })` broker; refuses unless `name`
  is in the bot allowlist. Actions:
  - `{ type: "http", method?, url, headers?, body?, inject?: { in: "header"|"query", name?, prefix? } }`
    — server injects the secret (default `Authorization: Bearer <secret>`),
    performs `fetch` with timeout/size limits, returns sanitized
    `{ ok, status, headers, body }`; vault values scrubbed from response.
  - `{ type: "exec", template }` — runs an operator-declared template
    (`data/vault/exec.json`, object map or array of `{ name, command, args?,
    envName?, timeoutMs? }`) without shell in the bot workspace; the secret is
    in the child env only and the child gets a small env passlist; returns
    sanitized `{ ok, code, stdout, stderr }`; all vault values scrubbed.
    Arbitrary bot-supplied commands and cwd overrides are refused.
- `audit()` and audit log `data/vault/audit.jsonl` (who/when/why/name/target,
  never values; append-only, scrubbed).
- `migrate()` idempotent import: `data/bots/*/lane.env`, secret-like fields in
  `data/bots/*/bot.json` and `data/*.json`, plus external
  `~/.config/opencode/env` and `~/.hermes/.env` (read into encrypted vault;
  external files are left untouched and read through the vault). Before
  modifying any data file, write encrypted backups under `data/vault/backups/`
  (0600); after import remove plaintext secret values/files from `data/`.
  Per-bot `lane.env` and `bot.json` keys are scoped as `BOT_<BOTID>_<NAME>`;
  conflicting values never overwrite vault entries and keep the source file.
  `migrate()` returns `{ imported, removed, backupDir, external, conflicts }` with names
  only, never values.
- `scrubText(s)` / `allValues()` and registration with `util.addSecretScrubber`
  so `scrub()` and `log()` redact every vault value.
- External/legacy lookup used by `core/lanes.mjs`: `vault.laneEnv()` returns
  plaintext env map in memory (vault entries including external files).

HTTP (never returns secret values):

- `GET /api/vault` -> `{ status, secrets: [{ name, updatedAt, lastUsedAt, bots: [{id,name}] }] }`
- `POST /api/vault/secrets` `{ name, value }` (write-only; also `PUT
  /api/vault/secrets/:name`) -> `{ ok, secret: { name, updatedAt } }`
- `DELETE /api/vault/secrets/:name` -> `{ ok }`
- `POST /api/vault/use` (internal/bot broker route used by the MCP tool; body
  `{ botId, name, action, why }`) -> sanitized broker result or `{ ok:false, error }`
- `GET /api/vault/audit` -> last 100 scrubbed audit entries.

MCP tool module `core/mcp/vault.mjs` registers `vault_list` (names only) and
`vault_use` (`name`, action, why) via the core HTTP API; reading/printing a
secret value is refused, and outputs are scrubbed before returning. Wiring is
added to `core/mcp.mjs` for both Pi and ACP drivers.

## Item E — Mobile PWA (`core/mobile.mjs`, `ui/m/*`, `ui/manifest.webmanifest`, `ui/sw.js`)

Off by default (`data/mobile.json` `{ enabled: false, tokens: [...] }`, 0600).
Settings toggle + pairing endpoints are localhost-authenticated by the existing
desktop context (only enabled via UI/API); mobile routes live under `/m/` and
`/api/m/*`.

- `createMobile({ dataDir, now, fetchHandler })` exports:
  - `enabled()`, `setEnabled(bool)`
  - `pair({ label, ttlMs? })` -> `{ code, url, token, expiresAt, qrSvg }` (one-time
    short-lived pairing code/token; pure-JS QR SVG, no external service)
  - `exchange(code)` -> `{ sessionToken, expiresAt }` (single use, rate-limited
    failures), `verify(token)` -> session record, `revoke(id)`, `sessions()`
  - `rateLimit(key, ok)` helpers; token hashes at rest (no plaintext session
    tokens in `data/mobile.json`)
  - `qrSvg(text)` pure JS (no deps)
- API: `GET /api/mobile` status (enabled, tailscaleIp, urls, sessions without
  tokens, pairing active?), `POST /api/mobile/enable` `{enabled}`, `POST
  /api/mobile/pair`, `POST /api/mobile/exchange` `{code}` (rate-limited),
  `POST /api/mobile/revoke` `{id}`. All state-changing `/api/m/*` routes require
  `Authorization: Bearer <session token>`; `GET /api/m/*` read routes too.
  Desktop `/api/*` existing routes remain unchanged for localhost.
  Mobile API routes: `GET /api/m/needs`, `GET /api/m/bots`,
  `GET /api/m/bots/:id/messages`, `POST /api/m/send`, `POST /api/m/stop`,
  `POST /api/m/needs/read`, `GET /m/` static app, `manifest.webmanifest`,
  `sw.js`. Bind only tailnet/loopback; never public internet.
- `GET /m/` is the mobile PWA shell: Needs-you inbox (blocked/working/unread
  cards), per-bot chat read/send, Stop, approve/deny pending approvals, safe
  confirmations for destructive actions, no external assets. `ui/manifest.webmanifest`
  and `ui/sw.js` served from root. Same WS feed (`/ws`) for live updates.

## Item A — Needs-you canvas, approvals, artifacts

Server module `core/approvals.mjs`: pending map with `request({ botId, kind,
title, detail, timeoutMs }) -> Promise<"allow"|"deny">`, `list()`, `decide(id,
decision)`, `setNotifier(fn)`, default-deny timeout (`BOTWS_APPROVAL_TIMEOUT_MS`
override; default 120000). Pi extension `core/extensions/approval-gate.mjs`
gates bash/write/edit/network tool calls via `POST /api/approvals/request` and
blocks on deny/timeout; ACP `session/request_permission` uses the same approval
call instead of auto-allow. HTTP: `GET /api/approvals`,
`POST /api/approvals/request`, `POST /api/approvals/:id` `{decision}`. WS emits
`{ kind: "approval", approval }` and `{ kind: "approval-resolved", id, decision }`.

Server module `core/needs.mjs` / routes:

- `GET /api/needs` -> deterministic ranked payload:
  ```js
  {
    count, badge, generatedAt,
    blocked: [ { kind:"delivery-failed", id, botId, botName, text, error, at,
                 actions:["retry","dismiss"] }
             | { kind:"routine-failed", id, routineId, botId, botName, name, summary, at }
             | { kind:"approval", id, botId, botName, title, detail, at, expiresAt } ],
    working: [ { kind:"working", botId, botName, activity, queueItemId?, deliveryId?, startedAt } ],
    unread:  [ { kind:"unread", id, botId, botName, conversationId, messageId, text, at } ],
    rooms:   [ { id, name, goal, tasks:[{botId, botName, status, lastReply, at}] } ],
    artifacts: [ { id, botId, botName, name, relPath, kind:"workspace"|"attachment",
                   size, mtime, url } ]
  }
  ```
  `badge` = `blocked.length + working.length + unread.length`; `count` = total
  actionable (blocked+working+unread). Order is deterministic: oldest/newest
  newest-first within each section.
- `GET /api/workspace` -> workspace overview across bots (same artifact list,
  per-bot roots, totals).
- `GET /api/artifacts?botId=` -> `{ artifacts }`; `GET /api/artifacts/open?botId=&relPath=`
  streams the file only if resolved inside that bot's workspace (or allowed
  conversation attachment); otherwise 400.
- `POST /api/needs/read` `{ botId, conversationId, upTo }` updates read state
  (`data/needs-state.json`) and broadcasts `{ kind: "needs", needs: ... }`.
- UI: hidden-until-invoked drawer/canvas (opened from a compact sidebar
  "Needs you" entry with count badge, `.foot-pop` entry, or `Ctrl/Cmd+Shift+W`)
  rendering sections in the order blocked -> working -> unread -> rooms ->
  artifacts. Working Stop sends real `{kind:"stop", botId}`; failed deliveries
  expose Retry (same id) / Dismiss; unread click selects bot+conversation,
  scrolls to the message and marks read; approvals expose Allow/Deny; artifacts
  open a preview and can reveal in the Files tab. All new UI uses existing
  tokens and is validated via the gate (shoot -> measure -> ledger -> blind
  judges). New Settings panes: Vault (names, last used, allowlist, write-only
  add/replace, delete, key-source warning) and Mobile access (off by default,
  tailnet URL, pairing QR/short link, revoke sessions).
