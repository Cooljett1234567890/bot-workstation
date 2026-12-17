# STATUS

**Current position: main-view design gate CLOSED. Phase 2 not started.**
Last updated after design round 23 and the first checkpoint.

---

## Roadmap (set by the user — survives a restart)

1. **Main-view design gate** — CLOSED (see evidence below).
2. **Phase 2** — Hermes live tiles, native computer use (hypruse / Obscura /
   Chrome DevTools), groups + orchestrator + DM fan-out, Composio per-bot entities.
3. **Phase 2 ships with a design pass per surface.** Order: Phase 2 mechanics first,
   then each surface gets its own pass using the same protocol as the main view.

### Per-surface design passes (rules)

* One ledger per surface, with its own ID prefix:
  `AB-` add-bot wizard · `ED-` bot editor · `GC-` group chat ·
  `CU-` computer panel / watch-take-control · `PL-` plugins & tools picker ·
  `ST-` settings.
* Same protocol as the main view: deficit-first write-up, **two measured numbers**
  per finding (reference value + current value), blind judge only as a cross-check,
  monotonic scoring (no higher score unless the open count strictly decreased with a
  cited round-N.png).
* **Every surface pass must re-shoot and re-measure the main view afterwards** —
  at minimum row pitch, block width, avatar size, accent. Shared tokens mean a
  surface fix can regress the main view, and a regression there is worse than the
  defect it fixed.

---

## Main-view gate — closed

Gate condition: **< 3 open ledger items, none of them layout / spacing / colour.**
Result: **0 open**. Full table in `docs/design-shots/ledger.md` (26 IDs, all closed
with a cited round-N.png).

The last five closures, each with two measured numbers:

| ID | Reference | Mine | Proof |
|---|---|---|---|
| D-010 row pitch | 52.0 px logical | 52.0 / 52.0 / 52.0 | round-20, 21, 23 |
| D-013 surface separation | three distinct surfaces | panel `#101010`, chat `#090909`, 1 px `#2e2e2e` at x=810 | round-20 |
| D-014 type scale | name cap-height 11.50 px | 12.0 px | round-23 |
| D-021 header subtitle | short label, no truncation | 140 px text, ends x=476 before the pill at 645 | round-20 |
| D-022 rail bottom | account row last | Plugins → Settings → Groups → RAM → account | round-20 |
| D-026 avatar legibility | readable character marks at 30 px | 12 multi-stroke marks, white ink, 0 collisions | round-23 |

Design-pass mechanics that now exist and must be reused:

* `ui/tokens.css` — the only place visual values live.
* `tools/measure.py`, `tools/blobs`-style probes, `tools/pair.sh` (DPR-normalised
  blind pairs), `tools/shoot.mjs` (state screenshots at 1280×800).
* `docs/design-shots/judge.json` — the judge model is a pinned choice on file
  (codex/gpt-6-luna, second opinion only, never a gate).
* Discarded judge numbers are recorded per round, not silently dropped.

---

## Phase 1 — done and verified (live)

| Capability | Evidence |
|---|---|
| Core + UI run | `./dev.sh 7787`, UI at `http://127.0.0.1:7787` |
| API bot answers a real prompt | `pi --mode rpc` child, isolated agent dir; reply "pong from $(echo scout)" |
| Per-bot Pi config generated | `data/bots/<id>/pi/{models,mcp,settings,SYSTEM,APPEND_SYSTEM}.json` |
| Lanes imported from existing env | tokenrouter, openrouter, nvidia, runcomputer, terarouter, freepi ready; commandcode dormant (no key) |
| Hermes profile scan | default, coder, hugo-the--manager, inbox-triage, with live gateway detection (pid 925) |
| Codex driver | `codex app-server`: `model/list` → GPT-6-Luna; `thread/start` + `turn/start` streamed `pong42` |
| Isolation, live A/B | B has neither A's memory fact nor A's extra MCP; B's attempt to `cat` A's MEMORY.md was refused |
| Isolation guard, mechanical | 7-case test: 4 blocked (other bot's MEMORY/SOUL/grep/bots dir), 3 allowed (own file, own dir, unrelated path) |
| Shell RAM, release build | core RSS ~70–81 MB; Tauri+WebKit 3-process total measured at 491 MB in a **debug** build (release build was not re-measured — see known gaps) |

---

## Known gaps / fragile (honest list)

1. **Tauri release-binary RAM not measured.** The 491 MB figure is a debug build.
   Phase 1's <150 MB target is met by the Node core alone, not proven for the shell.
2. **muse.ai cannot be embedded.** Measured: WebKitGTK lands on
   `facebook.com/aymh/redirect-cycle` with `bodyLen: 0`; muse.ai is a Meta app
   requiring its Accounts Center flow. Fallback shipped: per-bot dedicated Chromium
   profile. See `docs/spike-webkit-muse.md`.
3. **chrome-devtools-mcp not installed**; no Chrome binary (Chromium only, no
   DevTools endpoint on 9222). Phase 2 task.
4. **Claude Code CLI absent** — that driver is untested by definition.
5. **DeepAI / Capy / Freebuff drivers are wired but not live-tested** end to end
   (they shell out to the existing `~/.local/share/t3-adapters` scripts).
6. **Groups, orchestrator, Composio, council** are implemented but not yet verified
   live — they are Phase 2/4 acceptance work.
7. `--avatar` is 30 px; reference logical is ~27.5–32.5 px depending on the bot. In range.

---

## Resume

```bash
cd ~/Projects/bot-workstation && ./dev.sh 7787      # core + UI
npm run tauri:dev                                    # desktop shell
cargo build --release --manifest-path src-tauri/Cargo.toml
```

**Next action: start Phase 2** — Hermes tiles first (scan exists), then the three
computer-use lanes with their acceptance tests, then groups/orchestrator/DM, then
Composio. Each surface gets its own design pass with its prefix, and after every
surface pass the main view is re-shot and re-measured (pitch, block width, avatar,
accent).
