# Round 20 — discrepancy list (deficiency first)

Measured on `docs/design-shots/round-20-*.png` at 1280×800 (1×) against
`refs/grokbot-reference-images/` (REF-08 = 2078×1524 = 2× of a 1039-wide logical
window, REF-01 = 1200×913 3-panel, REF-12 = 1600×910 settings). Tools:
`tools/measure.py`, `/tmp/blocks.py`, `/tmp/blobs.py`, ImageMagick point probes.

## Findings

| ID | Reference (measured) | Current (measured) | Status |
|---|---|---|---|
| D-014 | bot name ~20–22 px, preview ~18–20 px (2× capture) | name 14.5 px, preview 12.5 px | **open — carried, intentional at 1280 window** |
| D-023 | block 621 px of 967 px column = 64.2 % | 301 px of 508 px column = 59.3 % (max-width 64 %, content-limited) | fixed r20 |
| D-024 | both roles left edge at x=508 (uniform) | both roles left edge at 3.9 % of column (x=320) | fixed r20 |
| D-010 | row pitch 52.0 px logical | 52.0 / 52.0 / 52.0 | fixed r20 |
| D-013 | three distinct surfaces | panel `#101010`, chat `#090909`, 1 px `#2e2e2e` divider at x=810 | fixed r20 |
| D-021 | short header label | "API lane · TokenRouter", model in tooltip | fixed r20 |
| D-022 | account row last in rail | account row after the RAM line | fixed r20 |
| D-025 | n/a (defect) | real decoded Obscura capture, no `alt` text | fixed r20 |

Open ledger count at round start: 5 (D-010, D-013, D-021, D-022, D-014).
Open ledger count now: 1 (D-014 only).

A round that reports fewer findings than the open ledger has forgotten, not improved —
so the table above lists all five carried IDs plus the two found this cycle.

## Judge numbers discarded (visible, not swallowed)

| Judge claim | Measured truth | Action |
|---|---|---|
| "row pitch ~103 vs ~60" | ref 51.5 logical vs mine 52.0 | discarded, no change |
| "avatar ~70 vs ~30 (Δ−40)" | ref 27.5–32.5 logical vs mine 30 | discarded, no change |
| "composer ~80 vs ~49" | ref 40 logical vs mine 50 (mine taller) | discarded, no change |
| "right panel 0 % vs 36.7 %" | 2-column reference vs 3-column render | discarded, wrong state pair |

Reverted in round 16: `--avatar` 34→30, `--r-composer` 22→24, composer padding/height,
`--bubble-me` max-width 67→72 %.

## What was changed this round (token-level only, no backend)

- `.block` → `width: fit-content; max-width: 64%`; `.block.me` → `margin-left: 0`
  (single rule, duplicate removed) — measured effect: block 301 px (was 470 px).
- `--bg-2` `#0d0d0d` → `#101010`; panel border `#2e2e2e` — measured: Δluma 7, divider visible.
- `--row-h` 53 → 52, removed the 1 px inter-row margin — measured pitch 52.0.
- Header subtitle → lane name only, model moved to a tooltip.
- Account row added as the rail's last element.

## Screenshots

- `round-20-main.png`, `round-20-conversation.png`, `round-20-add-bot-wizard.png`,
  `round-20-plugins.png`, `round-20-settings.png`, `round-20-panel-computer.png`,
  `round-20-groups.png`

## Score

Not claimed this round. Rule 5 (monotonic): a higher score requires a strictly
smaller open-ledger count *and* a cited proof per closed ID, which this round now has
(5 → 1). I am holding the published number until the wizard/settings/plugins states
are re-measured at the same standard, and until I have looked at each of them myself.
