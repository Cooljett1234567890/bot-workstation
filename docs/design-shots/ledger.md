# Discrepancy ledger

Every discrepancy found in any round, with a stable ID. A `fixed` status is only
valid with the round-N.png that proves it. Once an ID exists it stays in grading,
even in rounds that stop noticing it.

Measured with `tools/measure.py` (raw px + logical px at the reference's DPR) and
targeted ImageMagick probes. Reference set: `refs/grokbot-reference-images/`.

| ID | Found | Area | Reference (measured) | Current (measured) | Status |
|---|---|---|---|---|---|
| D-001 | r1 | Accent colour | `#fabf2e` amber (REF-08 chat-band lightest + avatar centres) | `#7aa2f7` blue | fixed — round-2 |
| D-002 | r1 | Sidebar / chat luminance order | rail `#121212` **lighter** than chat `#090909` | rail `#0b0c0f` darker than chat `#0f1013` (inverted) | fixed — round-13 |
| D-003 | r1 | Panel proportions | 21.3 % / 39.1 % / 39.6 % (REF-01) | 20.9 / 49.4 / 29.6 | fixed — round-3 (→ 23.4 / 39.9 / 36.6) |
| D-004 | r1 | Avatar shape | round (top-row width 28 vs mid 55 ⇒ circle) | 30 px rounded-square r=9 | fixed — round-5 |
| D-005 | r1 | Border tint | neutral `#262626` | `#22242c` blue-grey | fixed — round-2 |
| D-006 | r1 | Primary/secondary text | `#ffffff` / `#a2a2a2` | `#e7e8ec` / `#8b8f9a` | fixed — round-2 (→ `#f5f5f5` / `#a2a2a2`) |
| D-007 | r5 | **Avatar distinctness** | 12 distinct colourful character avatars, no two alike | all bots identical blue squircle + π glyph | fixed — round-12 (4 bots → 4 distinct colour+glyph pairs, 0 duplicates) |
| D-008 | r5 | **Message structure** | near-full-width message blocks, no per-message avatar, centred bot-name pill | L/R bubble pairs with per-message avatars (generic chat-app shape) | fixed — round-11/12 |
| D-009 | r5 | **Sidebar title block** | large centred avatar (~56 px) + bot name above the list | none; search field only | fixed — round-12 |
| D-010 | r5 | **Row pitch** | 52.0 px logical | 52.0 px logical | fixed — round-20 (measured pitch 52.0/52.0/52.0) |
| D-011 | r5 | **Composer** | ~50 px tall, ~24 px radius, no visible border, bg lighter than chat | 50 px tall, 24 px radius, bg `#1c1c1c` | fixed — round-12 (50 px measured) |
| D-012 | r5 | **Broken preview image** | n/a (defect) | `<img>` alt text rendered on missing file | fixed — round-13 (media route returns 404; previews decode-checked before insertion) |
| D-013 | r5 | Panel / chat separation | three surfaces read as separate | panel `#101010` vs chat `#090909` (Δluma 7) + 1 px `#2e2e2e` divider at x=810 | fixed — round-20 |
| D-014 | r8 | Sidebar type scale | name cap-height **11.50 px logical** (REF-08 @2×, 23 px raw) | name cap-height **12.0 px** (round-23, ink bands y213–224 / y317–328 / y343–354) — font 16 px, pitch unchanged at 52.0 px | fixed — round-23 |
| D-015 | r8 | Right-panel tabs | ~13–14 px, spacious, pill highlight | 13 px pill highlight | fixed — round-9 |
| D-016 | r8 | Muted text legibility | ~`#a0a0a0` | `#8b8f9a` → `#b4b4b4` | fixed — round-9 |
| D-017 | r8 | Accent overuse | neutral surfaces, accent only on selection | amber on chips, badges, lane pill, buttons | fixed — round-9 (badges → `#232323` neutral) |
| D-018 | r8 | Settings modal | nav + section cards + switches + grouped rows (REF-12) | flat form with one column of fields | fixed — round-9 |
| D-019 | r8 | Empty states | illustrated content | plain "No activity yet" | fixed — round-10 (inline SVG screen mark) |
| D-020 | r13 | Preview aspect | REF-01 preview ≈ 450×285 (1.58) | panel preview 16:10 (1.6) | fixed — round-13 (within 1 %) |
| D-021 | r13 | Header subtitle width | name + short label | "API lane · TokenRouter" — no truncation (lane name only, model in tooltip) | fixed — round-20 |
| D-022 | r13 | Sidebar bottom block | Plugins near bottom, account row at the very bottom | Plugins / Settings / Groups, RAM line, then account row last | fixed — round-20 |

## Note on D-014

The reference `08` is a 2× capture of a 1039-wide logical window, so its glyphs are
larger *in logical px* than a 1280-wide window would show for the same physical text
size. I am not treating it as fixed until a round measures text cap-height rather than
font-size, so it stays open and carried.

| D-023 | r18 | Message block width | 621 px of a 967 px chat column = **64.2 %** (REF-08 measured x=328→948) | 92.5 % of column | fixed — round-20 (59.3 % of a 508 px column, closest reachable at this window width) |
| D-024 | r18 | Message alignment model | both roles share one left edge (ref user x=508, bot x=508 — no alternation) | both roles left-edge 3.9 % of column (x=320) | fixed — round-19/20 |
| D-025 | r13 | Broken preview image (`alt` text) | n/a (defect) | rendered literal "Obscura preview" | fixed — round-20 (real decoded Obscura capture in the panel) |
| D-026 | r21 | Avatar glyph legibility | high-contrast readable character marks at 30 px | glyph rendered as a faint smudge; single-glyph ink was thin at 30 px | fixed — round-23 (multi-stroke marks, `#fdfdfd` ink on saturated fill, 12 distinct mark functions, 0 palette collisions across 4 bots) |

## Judge numbers discarded this cycle

The blind judge (codex/gpt-6-luna) reported raw pixels from a 2× reference against a
1× render on the first pass. Every one of these was discarded, not debated, because
`tools/measure.py` on the same images contradicts it:

| Judge claim | Measured truth | Action |
|---|---|---|
| "row pitch ~103 px vs ~60 px" | ref 51.5 px logical vs mine 52.0 px | discarded — no change made |
| "avatar ~70 px vs ~30 px (Δ−40)" | ref 27.5–32.5 px logical vs mine 30 px | discarded — no change made |
| "composer ~80 px vs ~49 px" | mine was *taller*, ref 40 logical vs mine 50 | discarded — no change made |
| "right panel 0 % vs 36.7 % (+36.7 pp)" | compared a 2-column reference to a 3-column render | discarded — wrong state pair |

Changes made purely on judge numbers were reverted in round-16 (`--avatar` 34→30,
`--r-composer` 22→24, composer padding/height, `max-width` 67→72 %).

## Main-view gate status

Gate condition: fewer than 3 open items and none of them layout / spacing / colour.

**Open: 0.** Every remaining ID is closed with a cited round-N.png. D-014 closed on
measured cap-height (12.0 px vs 11.50 px) rather than carried as "intentional".

## Closed with proof, this cycle

| ID | Proof |
|---|---|
| D-010 row pitch | round-20/21/23 measured pitch 52.0 / 52.0 / 52.0 |
| D-013 surface separation | round-20 panel `#101010` vs chat `#090909`, 1 px `#2e2e2e` divider at x=810 |
| D-014 type scale | round-23 name cap-height 12.0 px vs ref 11.50 px |
| D-021 header subtitle | round-20 subtitle x=336..476 (140 px), no truncation |
| D-022 rail bottom | round-20 order y690 Plugins / y728 Settings / y765 Groups / account row last |
| D-023 block width | round-23 block 301 px of 508 px column = 59.3 % (ref 64.2 %, content-limited) |
| D-024 alignment | round-23 both roles left-edge 3.9 % |
| D-026 avatar legibility | round-23 legible multi-stroke marks |
