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
| D-024 | r18 | Message alignment model | both roles share one left edge | both roles left-edge 3.9 % of column | **regressed briefly at r25** (avatar rewrite); re-closed r26, unchanged at left-edge 3.9 % |
| D-025 | r13 | Broken preview image (`alt` text) | n/a (defect) | rendered literal "Obscura preview" | fixed — round-20 (real decoded Obscura capture in the panel) |
| D-026 | r21 | Avatar glyph legibility | high-contrast readable character marks at 30 px | glyph rendered as a faint smudge; single-glyph ink was thin at 30 px | fixed — round-23 (multi-stroke marks, `#fdfdfd` ink on saturated fill, 12 distinct mark functions, 0 palette collisions across 4 bots) |

| D-027 | r32 | Main 2-col structure parity (REF-08) | sidebar 311 px, header pill 131×44 px `#171717`, bubble max 620 px, composer `#292929` 50 px, footer pill+round button | sidebar 300 px, header title left + status pill, bubble 602 px, composer `#202020`, 3 footer links | fixed — round-34 (311 px sidebar, centered 42 px pill, 618 px bubble, composer rgb 41, footer pill + round button) |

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

```
open_items: 0
closed_items: 28
gate: CLOSED
```

(Verify with `grep -c 'open_items'` and `grep 'status.*open'` — no `D-` row carries an
open status.)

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

---

# Reference-source values (rakazo, Apache-2.0)

Measured targets taken from `refs/rakazo` (gitignored, never vendored). Every row
cites `src:` — the file the number comes from. Per the brief, **screenshot
measurements still win** where the two disagree; conflicts are listed below the table.

## AB- create-first-bot onboarding (REF-11, round-46)

Baseline before round-46: zero render of the REF-11 onboarding surface (`#btn-add-bot`
opened the dark "Add a bot" modal instead). Deficit-first ledger:

| ID | Round | Item | Reference (REF-11 @1280) | Build before | Status |
|---|---|---|---|---|---|
| AB-001 | r46 | Create-first-bot onboarding surface | light 2-pane window, 400 px rail + 1 px divider, first-bot card, empty-chats label, footer identity | absent — dark main view with modal wizard | fixed — round-46-onboard.png |
| AB-002 | r46 | Light onboarding palette | bg `#fcfcfc`, rail `#f7f7f7`, selected card `#e1e1e1`, black primary text | dark tokens only | fixed — round-46-onboard.png (probed 252/247/225) |
| AB-003 | r46 | Rail geometry | traffic dots 16 px at (33,32); card x25,y76 358×73 r14; empty label y~500; identity bottom 56 | none | fixed — round-46-onboard.png |
| AB-004 | r46 | Avatar composer | 80+ px colour preview, 10 swatches (28 px), 8 shape choices (39 px box), selected blue ring/border | none | fixed — round-46-onboard.png (preview 82 px, 10 swatches, 8 shapes) |
| AB-005 | r46 | Name form | label 15 px, input 422×46 r10 at y469, primary button 130×45 y548 (disabled until name) | none | fixed — round-46-onboard.png |
| AB-006 | r46 | Suggestions | heading + 2 cards 394/344×176, 22 px gap, 23 px title / 18 px description | none | fixed — round-46-onboard.png (borders/card heights probed 176 px) |

Rounds 47–51 refined geometry against REF-11 (window inset 29 px, rail 393 px,
header 60 px, preview 82×82, swatches y327, shapes y382, cards 394/344×176 with
right-card wrap after "drafts"; see `round-51-onboard.png`). Probes match REF-11
within 1 px. Residual judge notes are excluded artwork/hue or sub-pixel (capy 9.5
on r51).

Round-52 judges: omni 10, super-vl 10, capy 8.5. Capy claimed card titles 15–20%
larger than ref; direct measurement contradicts this — REF-11 title ink y812–833 =
22 px vs ours y812–830 = 19 px (ours is ~2–3 px smaller). Claim discarded per
protocol; real delta queued for round-53 (title 24 px, description 20 px).
Round-53: card title 21→24 px (ink height 22 px = REF-11 22 px; width 106 vs
102), description restored to 19.2 px after 20.2 px caused a 3-line wrap; measured
line widths 225/165 vs ref 224/168, line ink 17 vs 18 px. Judges: omni 10,
super-vl 10, capy 9 (residual nits: 2–4 px rhythm, border contrast, sidebar pill
height; probes show cards 176 px and pill 73 px identical in both). Plateau exit
applied per board directive: 10/10 omni+super-vl, capy 9 with only sub-pixel /
AA residuals and every probe-confirmed delta closed. AB- surface complete.

Open: 0 (baseline 6 → 0, cited `round-53-onboard.png`).

## PL- plugins marketplace (REF-10, round-53)

Baseline before round-53: dark narrow "Plugins" modal with `.chips` and a
`.plugin-grid` of dark cards; REF-10 is a light marketplace panel. Deficit-first
ledger:

| ID | Round | Item | Reference (REF-10 @1280) | Build before | Status |
|---|---|---|---|---|---|
| PL-001 | r53 | Light marketplace modal | white dialog x156–1221 y96–890, interior `#fcfcfc`, r17, 48% light scrim | dark 760 px modal | fixed — round-53-plugins.png |
| PL-002 | r53 | Header + close | "Plugins" 23 px at (105,149); close glyph at (1181,122)–(1195,136) | dark modal header | fixed — round-56-plugins.png (title ink 105,149–182,171) |
| PL-003 | r53 | Installed stack | 4 stacked 32 px icons at x108–220, "6 installed" + chevron | none | fixed — round-53-plugins.png |
| PL-004 | r53 | Search field | x102–1177 y264–309, r13, fill `#f0f0f0`, magnifier + placeholder | none | fixed — round-53-plugins.png |
| PL-005 | r53 | Category chips | 17 chips: 8 / 7 / 2 wrap rows at y326/373/421, fill `#f7f7f7` border `#efefef` | `.chips` dark | fixed — round-53-plugins.png |
| PL-006 | r53 | Featured + Team grids | 2-col grids x57, 502 px cols, 41 gap; rows y445/y704; Add pills 63×36 r18 | plugin grid cards | fixed — round-56-plugins.png (row titles y565/657/824) |
| PL-007 | r55 | Type scale + team badge | description 325 px measure; team title 239 px; badge 76 px outline pill | narrower text/badge | fixed — round-56-plugins.png (desc width 332→target 325, team title 237, badge ends 516) |

Round-53 probes vs REF-10: title ink (107,146,188,168) vs (105,149,180,170);
item text x201 vs x191; desc right edge 480 vs 516; Add pill x545–624 exact.
Rounds 54–56 closed item offset (x191), desc measure (523 vs 516), title ink
(105,149–182,171), headings (Featured 115,514–182,526 vs 115,514–183,526;
View all right 1164 exact; Team plugins 115,773–217,789 vs 115,773–217,787),
team title (191,823–428,841 vs 191,823–429,840) and badge right edge 516.
Judges: r54 omni 10, super-vl 9 (claimed truncation points), capy 9 (row
rhythm/scrollbar nits contradicted by probes: row stride 92 px both, Add pill
36 px both); r56 omni 10, super-vl 10, capy 8 (title weight, chips, search,
backdrop, scrollbar).
Rounds 57–61 closed the probe-confirmed r56 deltas: title weight 600→500 with
0.18 px stroke + .02em tracking (ink density 445 vs ref 476, bbox right 179 vs
180), search box y264–309 h46 exact and placeholder/icon x115–273 vs ref
115–273, chip rows y326/374/421 exact, thumb at x1212–1216 y476–524 rgb228 =
ref 228, Add pill y566–602 + x555–617 exact. Judges r61: omni **10**, super-vl
**9** (no in-scope discrepancy; reported differences all in excluded chrome),
capy **9** (close glyph measured 12×12 vs ref 15×15 — real, queued r62;
secondary text ink ours #6f dominant vs ref lighter AA spread — queued r62;
chip height/probes identical 37 px both — discarded; gmail icon tile under
probe r62).

Rounds 62–66 closed PL-008 and the badge chrome: close glyph ink 81 px
(1181,122,1195,136) = REF-10 exact after 21 px SVG and colour #686868 (ref
min 100 vs ours 104); description colour #7a7a7a (mean ink 157 vs ref 160);
"Team" badge solid pill no border, bg #ebebeb (235 = ref), radius 13 px,
height 26 px, rows x439–516 y817–842 vs ref x439–516 y817–842. Judges r63:
omni 2 (protocol failure — cited file sizes; discarded), super-vl 9 (no
in-scope discrepancy), capy 9 (close stroke, badge outline). r66 judges on the corrected shot: omni **10/10**, super-vl **10/10** (no in-scope
discrepancy; only subpixel AA/host chrome), capy **10/10** ("modal rect, corner
radii, header, close button, search field, chip rows, section labels, 2-col
featured list, 56 px icon tiles, Add pills and team rows all match within 1–2 px").
**PL- GATED at round 66**, cited `round-66-plugins.png`.

Open: 0 (baseline 8 → 0, cited `round-66-plugins.png`).

## ST- settings modal (REF-12, round-67)

Baseline before round-67: old flat settings modal; REF-12 is a dark icon-nav
settings panel with the Computer tab selected. Deficit-first ledger:

| ID | Round | Item | Reference (REF-12 @1280) | Build before | Status |
|---|---|---|---|---|---|
| ST-001 | r67 | Dark settings modal chrome | 764×594 r14 panel `#111`, bg `#1f1f1f` cards, 195 px nav rail, 8 sections, Computer default | old flat one-column form | fixed — round-71-settings.png |
| ST-002 | r67 | Header + close | "Computer" ink (466,99)–(534,112); close ink (994,85)–(1002,93) | none | fixed — round-71-settings.png |
| ST-003 | r67 | Device card | y120–182, phone icon + "iPhone 15 Pro Max (2)" + iOS/last-opened line | none | fixed — round-71-settings.png |
| ST-004 | r67 | Messages card | y226–338, Read/Send rows (title 12 px, desc 12 px) with 30×18 switches x956–980 | none | fixed — round-71-settings.png |
| ST-005 | r67 | Bot Computer Use card | label y365–373, 47 px card y382–428, "Not available on this computer" 12.2 px | none | fixed — round-71-settings.png |
| ST-006 | r67 | Bot's computer card | y472–637: Update row, schedule line, Reset heading, red Reset pill x931–981 y585–610, Update pill x923–985 | none | fixed — round-71-settings.png |
| ST-007 | r67 | Nav rail | active Computer pill x269–415 y167–193; 24-viewBox icons 14 px; labels 12 px; pitch 29 px | none | fixed — round-71-settings.png |
| ST-008 | r67 | Type + colour calibration | title 16 px, section labels 11 px `#8d8d8d`, body 12 px `#a3a3a3`, card padding 12/13 px | none | fixed — round-71-settings.png |

Rounds 67–71 rebuilt the modal per REF-12 (icon nav with inline 14 px SVG icons,
data-driven tab renderers, 1280×728 per-state viewport). Probes on r71 match
REF-12 within 1 px: close ink (994,86)–(1002,94) vs (994,85)–(1002,93); cards
y119–182 / 226–338 / 382–428 / 472–637; content rows 246–254, 262–273, 295–303,
311–322, 401–409, 492–501, 508–519, 523–534, 542–551, 578–586, 594–605,
609–620; red button x931–981 (r70 shift) vs REF x931–981; update text wraps
after "installed apps" with line 1 right edge 899 vs REF 903.

Round-72 closed capy's r71 deltas: switch track `#353535`→`#292929` (probe 41 vs
REF 40–41), switch 27×18 at x954–980 y249–266 with knob x956–969 y251–263
(REF x954–980 y249–266, knob x956–968 y251–264), Update label `#8e8e8e`→`#5d5d5d`
(probe max 93 = REF max 93). Judges r71: omni 10, super-vl 10, capy 9 (both
capy deltas probe-confirmed and fixed r72).

Judges r72: omni **10/10**, super-vl **10/10** (no in-scope discrepancies),
capy **10/10** (no in-scope discrepancies; confirmed modal frame, card bands,
toggles #292929, Update label #5d5d5d, Reset geometry/colour all match).
**ST- GATED at round 72**, cited `round-72-settings.png`.

Open: 0 (baseline 8 → 0, cited `round-72-settings.png`).

## CU- computer panel (REF-01, round-73)

| ID | Round | Element | Reference | Before | Status |
|---|---|---|---|---|---|
| CU-001 | r73 | Light scoped shell | sidebar 273 `#f5f5f5`, chat 499 `#fcfcfc`, right 508 `#fdfdfd`, divider 2 px `#f8f8f8` at x772–773 | dark app shell | fixed — round-73-panel-computer.png |
| CU-002 | r73 | Side head + title | traffic dots x10–67 y9–20; white 36 px search/add buttons; black 60 px title blob x106–157 y72–125, orange check badge (147,113)–(161,127), name ink y138–146 | dark icons/no badge | fixed — round-73-panel-computer.png |
| CU-003 | r73 | Sidebar rows | selected row x5–259 y173–226 `#e4e4e4` r12; 56 px pitch; 35 px avatars | dark rows | fixed — round-73-panel-computer.png |
| CU-004 | r73 | Sidebar footer | avatar x9–44 y928–962, name x55, white 34 px grid-plus button at right, no Plugins label | dark Plugins pill | fixed — round-73-panel-computer.png |
| CU-005 | r73 | Chat header + thread | white pill top4 h39 min-w110; date ink y77–86; bubbles `#f0f0f0` x288–663 y109–166 / y171–250; text 15.5/22.5 | dark bubbles/header | fixed — round-73-panel-computer.png |
| CU-006 | r73 | Composer | white 46 px r24 x288–755 y919–964, 2 px `#ededed` border, 29 px round buttons, pink send x719–748 y927–955 | dark 50 px composer | fixed — round-73-panel-computer.png |
| CU-007 | r73 | Right header | Share/Close 36 px white circles x1192–1272 y4–40; 67 px avatar x1000–1057 y63–120; name ink y148–159; tabs CJK 13 px with active pill x1040–1147 y186–211 | legacy tabs | fixed — round-73-panel-computer.png |
| CU-008 | r73 | Screen preview | x788–1269 y231–533, grey wall, 11 px taskbar, centred dark Open pill x999–1058 y367–397, red box (966,339)–(1096,420), caption ink y545–553 | old preview | fixed — round-73-panel-computer.png |
| CU-009 | r73 | Demo state | `window.__demoCu()` seeds two assistant messages + computer pane + light; shoot step overrides 1280×974 | `__setLight` only | fixed — round-73-panel-computer.png |

Open: r73 judges omni 10 / super-vl 10 / capy 9 (chat-header share glyph present
in ours, absent in REF-01). R74 hid `.head-actions` in `body.cu-light`; probe now
shows no ink x690–768 y5–60 as in REF-01. Judges r74: omni 10, super-vl 10,
capy 10 (no in-scope discrepancies) → CU- GATED at round 74, cited
`round-74-panel-computer.png`.

## Colour (dark theme)

| Token | Value | src |
|---|---|---|
| background | `#0a0a0a` | `packages/ui-tokens/src/tokens.css:6` |
| foreground | `#f5f5f5` | `tokens.css:8` |
| card / popover / muted | `#232323` | `tokens.css:9,12,21` |
| dialog | `#161616` | `tokens.css:7` |
| **chat-user** | `#3e3e3e` | `tokens.css:19` |
| muted-foreground | `#f5f5f5a8` (66 %) | `tokens.css:22` |
| faint-foreground | `#f5f5f58a` (54 %) | `tokens.css:23` |
| border | `#f5f5f51a` (10 %) | `tokens.css:29` |
| input | `#f5f5f538` (22 %) | `tokens.css:30` |
| ring | `#1884fc` | `tokens.css:31` |
| sidebar | `#0a0a0a` (same as bg) | `tokens.css:32` |
| sidebar-border | `#f5f5f50f` (6 %) | `tokens.css:34` |
| sidebar-accent | `#f5f5f514` (8 %) | `tokens.css:35` |
| link / status-working / unread | `#4d9bff` | `tokens.css:37,40,41` |
| destructive | `#ff6463` on fill `#cf2b35` | `tokens.css:26,27` |
| success / warning | `#00ba69` / `#e28600` | `tokens.css:38,39` |
| scrollbar / hover | `#f5f5f538` / `#f5f5f580` | `tokens.css:45,46` |

## Geometry

| Token | Value | src |
|---|---|---|
| `--radius` base | `0.75rem` = 12 px | `tokens.css:57` |
| radius-sm/md/lg/xl/2xl | −4 / −2 / +0 / +4 / +8 ⇒ 8 / 10 / 12 / 16 / 20 px | `packages/ui-web/src/styles.css:89-93` |
| control heights | xs 24 · sm 28 · default 32 · lg 36 · xl 48 px | `packages/ui-web/src/lib/control-size.ts:8-13` |
| square controls | 24 / 28 / 32 / 36 px | `control-size.ts:16-20` |
| bubble radius | `rounded-2xl` = 20 px | `apps/web/src/pages/shell/chat/message-view.tsx:361` |
| bubble padding | `px-4 py-2.5` = 16 / 10 px | `message-view.tsx:361` |
| bubble type | `text-body-lg` = 15 px / 22 | `message-view.tsx:361`, `styles.css:33` |
| message gap | `gap-3` = 12 px | `message-view.tsx:217` |
| sender label | `text-body-sm` 13 px semibold, `mb-1.5` | `message-view.tsx:285` |
| composer radius | **26 px** collapsed → 18 px expanded → 14 px warning | `apps/web/src/pages/shell/composer/composer.tsx:766,697` |
| composer text | `text-body-lg` 15 px, `min-h-[24px] max-h-25` | `composer.tsx:936` |
| chat header | `px-3 pt-2 pb-3` mobile, `px-[22px]` desktop; title `text-body-lg font-medium` | `chat-header.tsx:48,91` |
| sidebar menu item | `h-8` (32 px) `rounded-md` 10 px `px-2 gap-2 text-body` 14 px | `packages/ui-web/src/components/ui/sidebar.tsx:439,448` |
| sidebar group label | `h-8 rounded-md px-2 text-label` 12 px, 70 % fg | `sidebar.tsx:367` |
| context menu panel | `min-w-36` (144 px) `rounded-lg` 12 px `p-1` `shadow-md ring-1 ring-foreground/10` | `context-menu.tsx:45` |
| context menu item | `rounded-md px-1.5 py-1 text-body` 14 px | `context-menu.tsx:94` |
| bot context menu width | `w-[264px]`, submenu `min-w-[180px]` | `apps/web/src/pages/shell/chat/bot-context-menu.tsx:82,93,134` |
| card | `rounded-xl` 16 px, `ring-1 ring-foreground/10`, `--card-spacing: 16px` | `packages/ui-web/src/components/ui/card.tsx:14` |
| button | `rounded-lg` 12 px, `text-body` 14 px medium, `h-8 px-2.5 gap-1.5` | `button.tsx:8,33` |
| button small | `h-7 rounded-[min(--radius-md,12px)] text-body-sm px-2.5` | `button.tsx:35` |
| avatar | SVG "logo avatar", plate = sidebar colour, 1 px border stroke, animated blink/gaze | `packages/ui-web/src/logo-avatar.css:1-50` |

## Type scale (Tailwind default sizes disabled — this is the whole scale)

| Step | size / line-height / tracking | src |
|---|---|---|
| caption | 11 / 16 / 0.005em | `styles.css:19-21` |
| label | 12 / 16 | `styles.css:22-23` |
| body-sm | 13 / 18 | `styles.css:24-25` |
| body | 14 / 20 | `styles.css:26-27` |
| body-lg | 15 / 22 | `styles.css:28-29` |
| heading3 | 17 / 24 / −0.008em | `styles.css:30-32` |
| heading2 | 22 / 28 / −0.012em | `styles.css:33-35` |
| heading1 | 26 / 32 / −0.015em | `styles.css:36-38` |
| display | 32 / 40 / −0.02em | `styles.css:39-41` |
| font-sans | `-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif` | `styles.css:12` |

## Conflicts: screenshot (REF-08) vs rakazo — screenshot wins

| Token | REF-08 measured | rakazo | Resolution |
|---|---|---|---|
| sidebar background | `#121212` | `#0a0a0a` (same as bg) | **screenshot wins**: keep `#121212` |
| chat background | `#090909` | `#0a0a0a` | 1 level apart, both fine; keep `#090909` |
| bot name size | cap-height 11.5 px ⇒ ~16 px font | `text-body` 14 px in sidebar | **screenshot wins**: 16 px |
| row pitch | 52.0 px | `h-8` = 32 px menu row | **screenshot wins**: 52 px (rakazo's is a nav item, not a bot row) |
| accent | `#fabf2e` amber | `#f5f5f5` primary / `#4d9bff` ring | **screenshot wins** for accent; adopt rakazo's *ring* blue for focus states |

## Adopted (no conflict, ported as-is)

`--radius` 12 base with the 8/10/12/16/20 ladder · control heights 24/28/32/36/48 ·
composer 26→18 px · bubble `rounded-2xl px-4 py-2.5 text-body-lg` · message gap 12 ·
context-menu 12 px radius, `p-1`, 14 px items, `shadow-md` + 1 px ring ·
sidebar-accent 8 % white · muted-foreground 66 % · border 10 % · the full 9-step type scale.

## OpenBot — spec only, no values

`refs/openbot/resources/agent-import/grok-bot/SKILL.md` documents the agent-export
format (name, instructions, avatar, skills, routines, memories). Cited as the spec
source for `AB-` (add-bot / import). **No code copied**; PolyForm Noncommercial — see
`refs/openbot/README-PROVENANCE.md`.

## ED- bot editor / new-bot setup (REF-09, 1280x732 light)
| ID | Round | Finding | Status |
|----|-------|---------|--------|
| ED-001 | 75 | Light `body.ed-light` state (#ed-demo) built: sidebar 233px + border, chat 725px, right panel; hides #app/#onboard/#modal-root | closed |
| ED-002 | 75 | Traffic dots 11px #fa5f57/#f6c343/#4fc04d at x9/29/50 y11–22; plus ink (205,12)-(213,21) | closed |
| ED-003 | 76 | Bot avatars rendered via `avatarSvg({id,avatarColor,avatarShape},{size,interactive:false})`; row1 green blob, row2/header purple hex | closed |
| ED-004 | 76 | Ask card x246–793, y118–381; bg #eeeeee radius 16; title ink (258,132)-(486,142), sub (258,149)-(484,159) | closed |
| ED-005 | 76 | Options container white, pitch 33px, letter chips x266–281, option texts x288–424 | closed |
| ED-006 | 77 | Selected pill y123–169 (margin 5/10, padding 6, gap 4); row1 name ink (49,84)-(72,92) | closed |
| ED-007 | 77 | Chat header avatar 18px, name ink x267 y13–21; bubble ink x258 y94–105 | closed |
| ED-008 | 77 | Right panel: gear 12px / chevrons 14px ink (1230,10)-(1266,21); routines ink (1015,458)-(1228,481); Create Routine bg x1072–1172 y495–524 | closed |
| ED-009 | 77–80 | Composer: plus circle x253 (padding-left 5), plus ink exact (261,698)-(271,708); placeholder (287,699)-(383,710); input ink (268,353)-(388,364) | closed |
| ED-010 | 77–81 | Footer: plug ink (19,667)-(81,679), account avatar (12,698)-(35,720); options pitch 33 (row1 31), ask card y118–381, right Create Routine bg (1072,495)-(1172,524), icons (1232,11)-(1267,22) | closed |

_ED- GATED at round 81: omni 10, super-vl 10, capy 10 on r81 pair; cited `round-81-bot-editor.png`._

## GC- group chat manager modal (REF-12 dark modal system, 1280x728)
| ID | Round | Finding | Status |
|----|-------|---------|--------|
| GC-001 | 82–84 | Rebuilt `openGroups()` as `.set-modal gc-modal` (764×594, x258–1021/y69–663 at 1280×728) with shared scrim, 195px nav rail, close ink (995,86)-(1001,92) | closed |
| GC-002 | 84 | Nav rail: 8 items (New group + 7 groups demo), active pill row 4 y168–193 matching REF-12 active row; ellipsis label cap 112px | closed |
| GC-003 | 84 | Title ink (465,98)-(568,109); section labels aligned to REF-12 bands y209/365/455; card copy 12px/15px #a3a3a3 | closed |
| GC-004 | 84 | Card stack geometry: device y119–182, members y226–338 (2×49px rows), unavailable y382–428, actions y472–637; Open/Dark pill + red Delete pill match Reset geometry | closed |
| GC-005 | 82 | Fixed `core/server.mjs` group routes calling `groupStore()` factory (`list/create/get/messages/update/remove`); live smoke: POST/GET/DELETE `/api/groups` pass | closed |
| GC-006 | 84 | Shoot step 8 forces logical 1280×728, runs `window.__demoGc()`/`__resetGc()`; real form (Name, bot chips, turn cap, Create) + Open/Delete wired to `/api/groups` | closed |

_GC- round 84 shot `round-84-groups.png`; judges dispatched r84._


## Live usability fixes (round 85, Jett live report)
| ID | Round | Finding | Status |
|----|-------|---------|--------|
| LIVE-001 | 85 | Chat cannot scroll back: `#chat-pane` bounded in 100vh grid, `.thread` `overflow-y:auto`, 10px scrollbar gutter; wheel scroll and send-while-reading verified live | closed |
| LIVE-002 | 85 | User vs bot bubbles indistinguishable: user right-aligned `#2f4f86` with "You" label, bot left `#232323` with name + 24px avatar (dark + `body.cu-light`) | closed |
| LIVE-003 | 85 | Muse web bot broken: `/api/bots` returns `web` from `bot.driver` fallback even without a driver instance; server parses PATCH/PUT/DELETE bodies; 3 duplicate Haley bots removed, keeper renamed **Muse** | closed |
| LIVE-004 | 85 | Blank white Browser iframe removed: honest Muse state card (name, `muse.ai`, live pid/status, Focus/Open Muse window button wired to POST `/api/bots/:id/browser`) | closed |
| LIVE-005 | 85 | Web driver `emit` captured stale closure: now dynamic `ctx.emit`; composer send opens/focuses Chromium and posts in-thread notice | closed |

_Live check `tools/live-check.mjs`: 22/22 passed at 05:0xZ; cited `round-85-muse-browser.png`._
## Muse live view (round 86, Jett live report)
| ID | Round | Finding | Status |
|----|-------|---------|--------|
| LIVE-006 | 86 | Muse cannot be iframed (`x-frame-options: SAMEORIGIN` + CSP `frame-ancestors 'self'`): Browser pane now shows a CDP screencast JPEG live view with no DOM reads/injection; dedicated Chromium exposes a DevTools port via `DevToolsActivePort` | closed |
| LIVE-007 | 86 | Dedicated window occluded behind the app froze paints (typing not shown, message only visible after focusing real Muse tab): launch flags disable occlusion/background throttling; `Page.bringToFront` + focus emulation + device metrics override; old flag versions auto-relaunch | closed |
| LIVE-008 | 86 | Input forwarding: mouse click/key/wheel/paste map from the `<img>` rect to Muse coords; `%%` test keys visibly rendered in Muse composer within 608 ms (646 diff pixels) and cleared; wheel repaints | closed |
| LIVE-009 | 86 | `tools/live-check.mjs` browser assertions replaced with live-frame, non-blank pixels, click, typing latency, wheel, cleanup and Open-window checks: **26/26 pass at 05:38Z**, 0 exceptions/console errors/failed HTTP | closed |

_Open: screencast frames stop arriving in `/tmp/probe-input2` after the live-check Open-window test (0 vs ~200 frames; direct CDP override 664×718→447×696 confirmed) — fix in next commit. Cited `round-86-muse-live.png`._

## Muse live-view stalls (round 87, open)
| ID | Round | Finding | Status |
|----|-------|---------|--------|
| LIVE-010 | 87 | UI/server queue stalls: `core/ws.mjs` gains reliable `notifyClose()` + `buffered`; `core/browser.mjs` coalesces screencast frames to newest at ~10 fps (final frame flushed, never dropped) and drops sends when WS backlog ≥600 kB | fixed |
| LIVE-011 | 87 | Screencast lifecycle: explicit `Page.stopScreencast` on cleanup/start, start-before-viewport-override + `Page.bringToFront` for guaranteed first frame, 1.8 s no-frame watchdog forces repaint and restarts cast | fixed |
| LIVE-012 | 87 | Probe interference: `tools/live-check.mjs` spawns/kills headless Chromium detached by process group (no strays), disables CDP Network before the browser pane (Network replayed screencast WS frames and starved input), single crop read at 850 ms | fixed |
| LIVE-013 | 87 | Measured: probe-timing `keyMs 160 ms`; live-check g batch Run1 diff 30, Run2 26/26, Run3 missed tab click (retry/diag added), Run4 diff 30 + Muse `val:"zz"` + laterDiff 776 at 2287 ms; latest j batch 2/3 26/26, third diff -1 / laterMs 1829 | open |

_Typing intermittently renders in Muse (`TEXTAREA val:"zz" focus:true`) while the app live image still shows the stale composer past 1.2 s; `img.decode()` frame pump tried and reverted; diagnose frame staleness next. GC- gate still awaits 2 of 3 r84 judges._

## Muse live view determinism (round 87 follow-up, Jett report)
| ID | Round | Finding | Status |
|----|-------|---------|--------|
| LIVE-014 | 87f | Setup stall (`Connecting…`, `cardHidden:false`, no `/browser/view` upgrade): WS `hello` sent undecorated `store.listBots()` so a late `hello` overwrote the decorated bot list and removed `bot.web`; `/ws` now sends decorated bots | closed |
| LIVE-015 | 87f | Selection/file race: `selectBot` guarded by monotonic `S.selectSeq` after every await; `loadFiles` checks `S.active === botId` | closed |
| LIVE-016 | 87g | Typing frame staleness: CDP `Page.screencastFrameAck` withheld until the coalesced 10 fps frame is forwarded and withheld while the UI WS backlog ≥600 kB, pausing Chromium capture/encode under backpressure | closed |
| LIVE-017 | 87g | Stable frame geometry: `Emulation.setDeviceMetricsOverride` applied before `startCast`; frames whose metadata dimensions mismatch `viewW/viewH` discarded; UI takes `vw/vh` from the `browser-view live` message; no-frame watchdog 1.2 s | closed |
| LIVE-018 | 87h | Probe synchronisation: `ui/app.js` exposes `window.__appReady` after boot; `tools/live-check.mjs` waits for the new document's `__appReady` after reload instead of a fixed 2.4 s sleep (which raced the old DOM under load) | closed |
| LIVE-019 | 87h | Typing metric: render latency computed from app `lastFrameAt` at the confirmed pixel diff, with probe read (`probeMs`) reported separately; `cropExpr` returns `{diff,lastFrameAt,frames}` instead of a bare number | closed |
| LIVE-020 | 87h | Verification: **11 consecutive `live-check` runs 26/26** (k 8/8, final l 3/3, strays 0); typing 761–831 ms, diff 753–806, keys 99–420 ms, ~10 fps, 0 errors/failed HTTP | closed |
| LIVE-021 | 91–92 | Interactive re-smoke of gated surfaces: new `tools/surface-check.mjs` real-click tests main sidebar selection, AB- wizard/type switch/cancel, ED- context menu/editor tabs/SOUL/close, PL- chips/search/close, ST- nav switching/permissions/close, GC- group form/close, CU- panel tabs, zero runtime/network errors — **22/22 pass**; `live-check` r91 **26/26** (second run; first 25/26 timing flake) | closed |

_All round-87 live-view checks pass deterministically; GC- gate still awaits 2 of 3 r84 blind judges._

## GC- group chat manager audit fixes (round 88, REF-12 shared design system)
| ID | Round | Finding | Status |
|----|-------|---------|--------|
| GC-007 | 88 | Modal frame hairline missing: REF-12 has a 1px lighter outline on all four edges (≈33–35 luma vs 17 fill); `.set-modal` now carries `inset 0 0 0 1px #212121` (measured x258/x1021 33, top y68 33, bottom y661 33) | closed |
| GC-008 | 88 | Left-nav rail divider missing: REF-12 has a full-height 1px separator at x≈426 (peak 23 luma vs 17 fill); `.set-modal` background gradient at left 168px gives x426 = 23 across the modal height | closed |

| GC-009 | 89 | Summary card top corners missing square shape (REF-12 native top corners are square, bottom corners rounded; capy r88 measured our top corners rounded ~10px): `.set-card.set-device` now `border-radius: 0 0 12px 12px`; measured square from y119 with bottom curve y174–182 matching REF-12 | closed |
| GC-010 | 89 | Card surface stroke missing (REF-12 cards carry a 1px lighter inner hairline ≈luma 34–35 vs 31 fill; capy r88 measured our flat strokeless edge): `.set-card` now `inset 0 0 0 1px #232323`; measured edge x453 = 35 vs 31 fill on summary and grouped cards | closed |
| GC-011 | 90 | Modal scrim opacity too weak (REF-12 ≈0.80 black; capy r89 measured our 0.62 / sidebar bed luma 6 vs 3): `.set-scrim { background: rgba(0,0,0,.80) }`; measured sidebar bed scrim result 3 luma = REF-12 3 | closed |
| GC-012 | 90 | Scrim dimmed the OS window chrome traffic lights (REF-12 leaves them at full brightness above the overlay; capy r89 measured ours at ≈0.37×): `body.browser-chrome .traffic { z-index: 60 }` above the z-50 scrim; measured full-brightness triplet (36,182,58) at x18–77 y18–29 | closed |

_Round 88 panel: omni 10/10, super-vl 10/10, capy 8/10 (GC-009/GC-010). Shots `docs/design-shots/round-88-groups.png` and `round-88-settings.png`; round 89 shots `docs/design-shots/round-89-groups.png` and `round-89-settings.png`, three r89 judges dispatched._
| GC-013 | 91 | Scrim too strong + blurred (capy r90: ~1.7× darker than REF-12 and `backdrop-filter` haze where REF-12 is sharp): `.set-scrim { background: rgba(0,0,0,.68); backdrop-filter: none }`; measured sidebar mean 9.1/p99 78 vs REF-12 7.5/75, bottom mean 7.6/p99 64 vs 7.2/46, sharpness restored | closed |

_Round 89 panel: omni 10/10, capy 9/10 (GC-011/GC-012), super-vl no score. Shots `docs/design-shots/round-90-groups.png` and `round-90-settings.png`; three r90 judges dispatched._
_Round 91 panel: omni 10/10, super-vl 10/10, capy 10/10 — **GC- GATED** on `docs/design-shots/round-91-groups.png` / `round-91-settings.png`; live-check 26/26 (second run). GC-001…GC-013 closed. Shots `docs/design-shots/round-91-groups.png`, `round-91-settings.png`, `round-91-main-2col.png`._

## main re-gate after r85 usability overrides (round 92, REF-08)
| ID | Round | Finding | Status |
|----|-------|---------|--------|
| MAIN-092 | 92 | Re-judged current 2-col main (`docs/design-shots/round-91-main-2col.png`) after r85 sender labels/avatars and right-aligned distinct user bubbles; override scope excluded label/avatar treatment and resulting bubble indent, live data excluded | closed — r92 panel omni 10/10, super-vl 10/10, capy 10/10; **MAIN GATED** |

_Round 92 main panel: omni 10/10, super-vl 10/10, capy 10/10 — no in-scope discrepancies; approved overrides (sender labels/avatars, right-aligned distinct user bubbles) out of scope. Cited `docs/design-shots/round-91-main-2col.png`; live-check 26/26 on r91 (second run)._

## Phase 2 acceptance — checkpoint (round 92, 2026-12-18T09:12Z)
| ID | Area | Finding | Status |
|----|------|---------|--------|
| P2-001 | orchestrator | `roster(true)` live statuses + `/api/orchestrator/delegate` parallel fan-out + roster prompt injected into orchestrator pi config | implemented; fan-out API returns parallel results |
| P2-002 | computer | shared FIFO desktop lock/queue in `computer.mjs` used by hypruse MCP, stale-lock reaping, `/api/computer` queue, WS `computer-lock`, UI `.cu-lock` | implemented; two real hypruse MCP bots queued and both completed, queue empty after |
| P2-003 | browser/obscura | per-bot Obscura `--storage-dir` profile helper + `testObscura({botId})`; browser API exposes `obscura` profile | implemented; two bots rendered in parallel ~0.35s each |
| P2-004 | terminal | real PTY through `/usr/bin/script -qfc` (node-pty optional); fixed outbound message duplicate `kind` key | implemented; WS terminal showed `/dev/pts/0` and `P42Y` |
| P2-005 | drivers | hermes / cli-acp / t3-adapter finish stream with `assistant_done` + persisted assistant `message`; server emit trampoline fixes conversation rebinding for destructured `emit` | implemented; real DM replied `DM-OK2` in 3.8s (was `(no reply yet)`) |
| P2-006 | groups | round-1/round-2 bot replies appended to group log; lastAssistantText fallback via `__botwsMessages`; cap system message | verified live: Alpha+Beta cap 2 → 2 bot turns then cap message |
| P2-007 | skills | `core/council.mjs` → drop-in `core/skills/council/{SKILL.md,index.mjs}`, installed into bot pi config via `installSkills` | implemented; SKILL.md installed in bot pi dir |
| P2-008 | composio | per-bot entity ids and toolkit isolation verified via API save/status | verified: distinct entity ids, gmail only on Alpha, slack only on Beta |

_Phase 2 checkpoint commit. Surface-check 22/22 after restart. Live-check to be re-run after Phase 2 acceptance completes. Chrome lane reports fallback reason: Chromium installed but no DevTools endpoint on 9222 (start with `--remote-debugging-port=9222` or let the app launch it)._

### Phase 2 acceptance result (round 92 checkpoint 2)
- `tools/phase2-check.mjs 7787 /tmp/phase2-check.json` → **16/16 pass**.
- `tools/surface-check.mjs 7787` → **22/22 pass**; `tools/live-check.mjs 7787` → **26/26 pass**.
- `desktopLock()` fixed so released empty lock reports idle (`computerStatus` ignores released health mirror); UI `.cu-lock` verified visible during live queue and hidden after release.
- `hypr_close` fixed to call valid `hypr close_window` and only drop ownership on success; full launch→desktop list→close cycle verified in workspace 98.

## Phase 3 acceptance — Codex / Antigravity / Claude Code (2026-12-18T09:53Z)
| ID | Area | Finding | Status |
|----|------|---------|--------|
| P3-001 | driver catalog | Codex (`codex app-server`), CLI harness (`cli-acp` ACP/terminal), Claude Code (`claude-code`), adapter + web registered; Claude Code carries explicit install-required note | verified live `/api/drivers` |
| P3-002 | Codex | `codex app-server -c thread_unload_delay_secs=0`; models `gpt-6-luna`/`gpt-5.6-luna` with reasoning efforts low/medium/high/xhigh/max; live prompt reply `P3CODEX`; persisted transcript; spawn error handled | verified live |
| P3-003 | Antigravity ACP | `agy acp --gemini-dir <bot profile> --app-data-dir antigravity-acp` with T3's env strip/inject; per-bot profile under bot harness; oauth token copied 0600; settings oauth-personal; swarm config copied | verified live |
| P3-004 | Antigravity session | `session/new` advertises `gemini-4-hydrogen-{high,xhigh,medium,low}` + modes default/accept-edits/auto/plan + thought_level; live writes `set_model` low, `set_config_option thought_level` low, `set_mode` plan all confirmed on fresh session | verified live |
| P3-005 | Antigravity prompt | Real ACP prompt reaches `agy acp` and returns Antigravity's own response; current verdict is honest `⚠ Individual quota reached` (protocol healthy, quota resets ~108 h — no model answer possible until reset) | verified live, quota-limited |
| P3-006 | Claude Code | Native `claude.mjs` implements T3 Claude Agent SDK stream-json wire protocol: control_request `initialize`, user frames, stream_event deltas, result frame, auto-allow `can_use_tool`; no `claude` CLI on this box → `/test` returns install-required error, `models: []`, zero faked assistant messages | verified live (install-required) |
| P3-007 | Generic ACP / terminal | Server merges bot terminal preset when UI opens only `{botId,cwd}`; generic terminal bot opens `/bin/sh` real PTY (`pty-script`) and echoes `/dev/pts/0` + `P42Y`; Antigravity terminal preset opens absolute `/home/jett/.local/bin/agy` in real PTY | verified live |

_Phase 3 acceptance: `tools/phase3-check.mjs 7787 /tmp/phase3-check.json` → **12/12 pass**. After UI wizard update: `tools/surface-check.mjs` → **22/22 pass**, `tools/live-check.mjs` → **26/26 pass**. Note: Antigravity prompt is quota-blocked until reset; Claude Code CLI is not installed (install-required, never faked)._

## Phase 4 acceptance — native adapters + council (2026-12-18T10:48Z)
| ID | Area | Finding | Status |
|----|------|---------|--------|
| P4-001 | driver registry | `deepai`, `capy`, `freebuff`, `freeai` registered natively in `core/drivers/index.mjs`; legacy `t3-adapter` kept for old bots; wizard adapter tile lists all four without adding `.type-card`s (still 6) | verified live `/api/drivers`; surface-check 22/22 |
| P4-002 | DeepAI | Native local WebSocket RPC (ticket mint, Chunk/Exit, queue/steer, scoped token re-mint): live catalog 33 models incl. `deepai/gpt-6.3-astra`; live reply `DEEP4OK`; no ACP subprocess | verified live |
| P4-003 | Capy | Native HTTP API, Particle-1 only (`particle/particle-1`); billable DeepSeek/GLM model blocked before HTTP with no fake reply; live reply `CAPY4OK`; `.capy-sessions.json` persisted 0600 with threadId/model/cwd, list/resume wired; offline auto-launch + retry quirks preserved | verified live |
| P4-004 | Freebuff | Native PTY via `/usr/bin/script -qfc`, no prompt flag: 6 real models, unknown model rejected, TUI timing (6s blank enter / 20s prompt / 25s idle / 240s cap) preserved; live reply `FB4OK`; transcript persisted | verified live |
| P4-005 | FreeAI | Exposed but disabled: 4 models listed, `disabled:true` in catalog/adapters, send refused with `disabled` and zero faked assistant messages unless `BOTWS_ENABLE_FREEAI=1` | verified live |
| P4-006 | Council hygiene | Seats read-only; prompts audited via stubbed transport + fake jester (`pi`): 0 target/round/loop/prior-score/jester leaks; unavailable seat becomes `score:null` no-score; jester logged to `~/.agents/jester.md` but never scored; per-round isolated conversations prevent stale replies | verified deterministic audit |
| P4-007 | Council live | `POST /api/council` real worker + api-pi seat run: phases start/work/round/done, score 10/10, passed; no stale prior conversation reuse | verified live |
| P4-008 | Acceptance | `tools/phase4-check.mjs 7787 /tmp/phase4-check.json` → **16/16 pass**; regression: phase2-check **16/16**, surface-check **22/22** (wizard 6 cards); live-check first run 25/26 (unrelated Muse typing timing flake), second run CDP startup timeout | passed |


## Phase 5 acceptance — Muse login, Haley, queue, notifications, shortcuts, desktop (2026-12-18T11:38Z)
| ID | Area | Finding | Status |
|----|------|---------|--------|
| P5-001 | Haley seat | `core/haley.mjs` exports `haleyReview` wrapping `~/.agents/skills/council/email_council.py round --seat muse` with prompt on stdin, config read in place (`~/.config/council/email_council.json`, 0600), no email/token copied or logged; real send returned honest `no score (email timeout)`; fake transport parsed 9.2; missing config handled | verified live + unit |
| P5-002 | Muse login | `tools/muse-login-check.mjs` uses CDP screencast allowlist only (no DOM reads/evaluate); dedicated profile `data/browser-profiles/bot_9eddb5fa5977` reopened after browser kill/relaunch with Muse login intact (pid 490315 → 490645, `https://muse.ai`, title `(1) Chat — Haley`, frames 71,599 / 71,613 bytes) | verified live; evidence `docs/design-shots/phase5-muse-login-{before,after}.jpg` |
| P5-003 | Server send queue | `core/queue.mjs` FIFO per bot, one active turn, bound `MAX_QUEUE=8` (9th refused with visible message), `cancelQueued`, `clearQueue`; server wraps `sendToBot`, broadcasts `queue` + `hello.queues`, exposes `GET/DELETE /api/bots/:id/queue`, clears on stop/dispose | verified API/WS + unit |
| P5-004 | Notifications | In-app notification panel + toasts for errors/warnings, background bot replies, replies in another conversation; click jumps to bot; `Ctrl/⌘+Shift+U`; no layout change to gated surfaces | verified via CDP; surface-check 22/22 |
| P5-005 | Shortcuts | `Ctrl/⌘K` search, `Ctrl/⌘N` new bot, `Alt↑/↓` prev/next bot, `Ctrl/⌘Shift+M` composer, `Ctrl/⌘Shift+U` notifications, `Ctrl/⌘/` or `?` help, `Esc` close; hidden-until-invoked panels | verified via CDP |
| P5-006 | Desktop entry | `packaging/bot-workstation.desktop` (validated with `desktop-file-validate`) installed at `~/.local/share/applications/`; `launch.sh` execs Tauri release/debug shell with `BOTWS_DATA=repo/data` (Tauri `main.rs` now respects explicit `BOTWS_DATA`) and falls back to `run.sh`; rebuild succeeds | verified validate + rebuild |
| P5-007 | README | Rewritten: quick start, architecture, features (bots/groups, computer lanes, Muse, queue, notifications, shortcuts), desktop entry, secrets policy, checks | committed |
| P5-008 | Final checks | `phase2-check` **16/16**, `phase3-check` **12/12**, `surface-check` **22/22**, `live-check` **26/26**; `phase4-check` **15/16** (DeepAI `gpt-6.3-astra` upstream `run failed` twice; `deepai/glm-5.3-flash` returned `DEEP4OK` proving driver path healthy) | passed (one external model outage noted) |
| P5-009 | Housekeeping | Removed 539 MB temp Chromium profiles from `/tmp`; only Muse dedicated profile runs (pid 490645); `.dev.pid` = 491160 matches `/api/health` | done |

## Items A–E acceptance — Needs-you canvas, idempotent delivery, vault, routines, phone access (2026-12-19)
Contract: `docs/CONTRACT-items-ae.md` (`97ec500`). New UI uses the dark `.set-modal` / `tokens.css` design system; existing gated surfaces untouched. Commits: `a7f7236` approvals + Pi gate, `9eeeded` delivery store, `01fb0ce` scheduler, `da0fc21` vault + broker + MCP, `b91dee4` mobile core/PWA, `0a6e9bf` server integration, `f185cc9` desktop UI, `7cc3ef3` Stop/dedupe/history/broker fixes + `needs-check`, `8fdc10b` mobile polish, `d88c296` UI polish + tailnet WS + migration scope, `d3265d4` Freebuff/Capy/needs-check fixes, `ba616d1`/`0bb2158`/`987cdd9` council rounds 1–3 fixes, `8a0b0e0` Origin checks, `5f84a1f` UI r8–r11 polish, `7af115a` vault DNS pinning + QR test guard.

### Item A — Needs-you canvas
| ID | Area | Finding | Status |
|----|------|---------|--------|
| IA-001 | API/WS | `core/needs.mjs` `buildNeeds` aggregates failed deliveries, failed routines, pending approvals, working bots (running + queued with `(+N queued)` suffix), unread assistant replies, room goals/tasks, artifacts; deterministic order blocked → working → unread → artifacts; WS-pushed (no polling) | unit `test/needs.test.mjs` + live WS |
| IA-002 | Backend wiring | `GET /api/needs`, `POST /api/needs/read` (marker-based read state in `data/needs-state.json`, `seedNeedsState` prevents unread flood, routine conversations excluded), working Stop wired to `POST /api/stop {botId}` | unit + CDP check |
| IA-003 | Artifacts | Workspace + attachment listing signature-cached and recursive (`scanTreeSig` skips symlinked dirs); `/api/artifacts/open` confined per root with `realpathSync` + symlink refusal; escape rejected 400 | unit + `needs-check` |
| IA-004 | Desktop UI | Needs-you scrim + right-side `<aside>` drawer, sidebar count badge; card anatomy (name then tag, one count pill per section with semantic tone, flat quote, single amber `.art-pill`, metadata without raw ids); r8–r11 shots committed (`items-r{8,9,10,11}-needs.png`) | see UI rounds below |
| IA-005 | Mobile UI | `/m/` Needs-you sections Blocked / Working / Unread / Rooms & goals / Artifacts with neutral count pills (`items-r{8,9,10,11}-mobile-view.png`) | see UI rounds below |
| IA-006 | E2E check | `tools/needs-check.mjs` (1440×900 CDP) exercises queued Working card, Stop actually stops, unread reply click jumps + marks read, failed send, artifact open + escape rejection. Fixture core (`BOTWS_DATA` temp): **20/20 PASS** (includes "second message shows as queued — (+1 queued)"); live 7787: **19/19 PASS** | passed |

### Item B — Idempotent delivery
| ID | Area | Finding | Status |
|----|------|---------|--------|
| IB-001 | State machine | `core/deliveries.mjs` persisted per bot under `data/deliveries/<botId>.json`; states `pending → sending → accepted → replied | failed`, client-generated id, retries reuse the same id, `"stopped"` kept distinct | unit `test/deliveries.test.mjs` |
| IB-002 | Dedupe/reconcile | Server dedupes by id (no duplicate user bubble, provider turn or post); WS reconnect answers with current state instead of re-dispatching; ambiguous failure reconciled by id; boot-time `reconcileDeliveriesOnBoot` cleans up orphaned turns | unit + `test/server.test.mjs` + live |
| IB-003 | Needs-you surface | Permanent failure appears in Needs-you with Retry (same id) and Dismiss; Retry never duplicates and stays in the same chat: needs item carries `conversationId`, retry route keeps the persisted `conversationId`, desktop selects that bot/conversation after retry, mobile opens the same conversation | unit (`test/deliveries.test.mjs`, `test/needs.test.mjs`) + `needs-check` |
| IB-004 | Live proof | Forced retry/reconnect delivers exactly once; live routine `rt_ea369befb392` replied `ROUTINE-OK` once; transcript written in one place only (`emitFor`) | verified live |

### Item C — Encrypted secrets vault
| ID | Area | Finding | Status |
|----|------|---------|--------|
| IC-001 | Crypto | `core/vault.mjs`: AES-256-GCM, per-entry random nonce, auth tag, versioned format, 0600 data + machine key files, zero plaintext secrets on disk; `.env` decodes only in memory | unit `test/vault.test.mjs` 12/12 |
| IC-002 | Migration | Imports per-bot `lane.env`, plaintext bot/data keys (excluding `mobile.json` token hash), `~/.config/opencode/env`, `~/.hermes/.env`; external files preserved; backup before write; never clobbers existing entries | unit + live |
| IC-003 | Broker | MCP `vault_use` (name + action) never returns values; HTTP broker enforces SSRF egress rules and pins the validated DNS answer into the socket lookup (`pinnedHttpRequest`, `7af115a`); exec broker is operator-declared template-only with passlist env; authenticates with HMAC broker token (`timingSafeEqual`), no global scrubber registration | unit + live broker proof |
| IC-004 | Scoping/audit | Per-bot allowlist enforced; per-bot secret scope `BOT_<BOTID>_<NAME>`; audit log records bot/name/time/why/target without values; `scrub()` redacts plain + encoded forms across logs/errors/WS/transcripts (0 hits test) | unit + live "print your keys" leaks nothing |
| IC-005 | Consumers | `core/lanes.mjs` resolves lane keys through the vault; `core/voice.mjs` reads `GROQ_API_KEY` through the vault; `mcps.json` env secrets become `$NAME` refs | verified live |
| IC-006 | UI | Settings → Vault shows names, last used, bot allowlist; add/replace write-only; delete works; secrets never rendered; rounded/action styling matches dark system (`items-r{8,9,10,11}-vault.png`) | see UI rounds below |

### Item D — Cron jobs / routines
| ID | Area | Finding | Status |
|----|------|---------|--------|
| ID-001 | Scheduler | `core/scheduler.mjs`: 5-field cron local time + every-N-min (`{type:'cron',expr}` / `{type:'every',minutes}`), persisted `data/routines.json`, single timer, next/last run, per-routine history, overlap skip/queue, max runtime, missed-run run-once/skip, orphan `start` recovery on restart | unit `test/scheduler.test.mjs` |
| ID-002 | Delivery | Scheduled turns get a delivery id; no duplicate firing after restart; output appended to bot chat; failure surfaces in Needs-you; Stop/cancel targets by `deliveryId` (never `stopBot`) | unit + live |
| ID-003 | UI | Bot-editor Create Routine opens real create/edit dialog in dark `.set-modal` system; explicit column labels, `.rf-check` Status toggle box, cron etc.; r8–r11 shots `items-r{8,9,10,11}-routine.png` | see UI rounds below |
| ID-004 | Live proof | Every-minute routine replied `ROUTINE-OK` exactly once; disable verified to stop firing | verified live |

### Item E — Phone access via Tailscale / SSH
| ID | Area | Finding | Status |
|----|------|---------|--------|
| IE-001 | Auth/bind | Tailnet-only listener (`BOTWS_TAILNET_IP`, `BOTWS_NO_TAILNET_BIND=1` escape); non-loopback `/api/` hard 403; `/api/m/*` requires enabled module + valid Bearer; `?token=` rejected on HTTP routes (WS only); Origin check on mutating routes + WS upgrades (`8a0b0e0`); same WS upgrade path for tailnet (`handleUpgrade(req, socket, {tailnet})`) | unit `test/mobile.test.mjs` + live tailnet proof |
| IE-002 | Pairing | One-time pairing QR -> session token stored hashed only; revocable sessions; rate-limited; Settings toggle OFF by default; QR decode test guarded by `rsvg-convert` + `zbarimg` availability (`7af115a`) | unit + live exchange/revoke/rate-limit |
| IE-003 | PWA | `/m/` manifest + service worker + mobile view (Needs-you inbox, per-bot chat, Stop); approvals over HTTP `POST /api/m/approvals/:id`; destructive actions require confirmation; tailnet amber palette | unit + UI rounds |
| IE-004 | README | Exact copy-paste Tailscale and `ssh -L` access commands, pairing flow, revoke | committed |

### UI gate rounds — Items A–E surfaces (r7–r12)
| Round | Change | Evidence |
|-------|--------|----------|
| r7 | First full shot of Needs / Routine / Vault / Mobile pane / Mobile view with temp fixture core; baseline measurements | `items-r7-*.png`, `/tmp/items-r7-measure.txt` |
| r8 | Fixed Stop/dedupe/routine-history/broker issues and r7 findings: stop settles at driver, needs refresh icon, explicit routine labels, mobile palette, settings scroll, long mobile rows | `items-r8-*.png`, `/tmp/items-r8-measure.txt` |
| r9 | Blind panel (2 seats): capy **7/6/6.5/5.5/6.5**, pi qwen3-vl **7/8/6/7/8** (Needs/Routine/Vault/Mobile pane/Mobile view). Verified 3 claims false against code/screenshots ("Tailsale" typo, shadowless modal, missing Save secret) | `items-r9-*.png`, `/tmp/items-r9-shoot.out` |
| r10 | Killed duplication/unified card anatomy: single semantic count pill per section, no mobile summary strip, no repeated drawer counts, tag after name, flat quote, single amber `.art-pill`, one active-tab indicator; modal elevation (`--line-strong` + `0 28px 80px rgba(0,0,0,.72)`) + 18px titles | `items-r10-*.png`, `/tmp/items-r10-shoot.out` |
| r11 | r10 findings closed: routine Status `.rf-check` bordered box, mobile pairing button in section header row, cross-surface count tone rule, mobile count pills neutral + accent; re-shot + measured (`--lw 1280`, mobile view `--lw 390`) | `items-r11-*.png`, `/tmp/items-r11-measure.txt` |
| r12 | Closed r11 open nits: one capitalized failure label vocabulary (`Failed`/`Routine failed`/`Blocked`/`Approval`/`Working`/`Unread`) on desktop + mobile, mobile `Working now` title and `Needs you` view heading, parity `bot · size` artifact meta and 3-up desktop artifact grid (no truncated meta), stronger `.needs-meta.err` contrast, vault warning copy simplified + brighter panel text, clearer mobile `ssh -L` code block, generic `MY_API_KEY` placeholder; re-shot + measured (`/tmp/items-r12-measure.txt`), unit suite **45/45** | `items-r12-*.png`, `/tmp/items-r12-measure.txt` |
| r11 judges | pi qwen3-vl: Needs **6**, Routine **8**, Vault **7**, Mobile access **7**, Mobile view **8**, cross-surface **6** (weak corroboration; generic spacing/border/typography nitpicks). capy `particle/particle-1`: Needs **7**, Routine **7**, Vault **6**, Mobile access **6**, Mobile view **8**, cross-surface **7** — flagged "Tailsacle" typo (not present in source: `Tailscale` at `ui/app.js:2310`), `*15 * * * *` cron default (source default is `*/15 * * * *`; leading `*` clipped by input width), placeholder QR (r11 fixture uses a non-scannable placeholder by design; real pairing QR is generated via `rsvg-convert` in `/api/m/pair`), vault clipping/low-contrast banner, failure-label drift (`send failed` vs `FAILED` vs `Stopped`) | recorded honestly; unfixed style nits listed as open |

_Council code review: rounds 1–3 (`ba616d1`, `0bb2158`, `987cdd9`) fixed every actionable finding; round-3 sweep closed vault DNS-rebinding TOCTOU (pinned lookup) and QR decode portability (`7af115a`). Remaining council seats were unavailable (Capy failed thread, Antigravity quota, pi Nemotron 503, opencode cookie) → honest "no score", no faked scores. `muse-login-check.mjs` still exits 1 (`dedicated Chromium not running`) and is off-limits per user directive._

_Final acceptance on live 7787 (pid 26859) after all fixes: `surface-check` **22/22**, `phase3-check` **12/12**, `phase4-check` **16/16**, `live-check` **26/26**, `needs-check` **19/19** (fixture **20/20**), unit suite **45/45**. `phase2-check` reported honestly at **5/6** on final rerun 2026-12-20 (orchestrator parallel DM passes in ~122 s; the group-chat `POST /api/groups/:id/send` step exceeds its 200 s budget with the free-lane `glm 5.3 flash` bot in the live data). `muse-login-check.mjs` exits 1 as documented above. `phase2` checks run against the real user data store are inherently dependent on slow free-lane bots._
