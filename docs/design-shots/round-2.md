# Design round 1 — measured differences

Measured with `tools/measure-ui.py` and pixel probes (ImageMagick) on the reference
PNGs and on `docs/design-shots/round-1-*.png`. Every line is a number, not an
impression. My own model has no image input, so the numeric harness does the
measuring and a vision-capable delegate (Codex) does the judging — its report is
appended at the bottom.

## Reference measurements (extracted)

| What | Reference value | How measured |
|---|---|---|
| REF-08 image | 2078×1524 (2× DPR ⇒ 1039×762 logical) | identify |
| Sidebar bg | `#121212` | column mode colour |
| Chat bg | `#090909` | column mode colour |
| Sidebar row surface | `#2f2f2f` | dominant 2nd colour in sidebar band |
| Primary text | `#ffffff`, secondary `#a2a2a2` | histogram |
| **Accent** | **`#fabf2e`** (amber; e.g. `#e0913b`, `#c58433` seen on avatars) | chat-band lightest + avatar centres |
| Avatar | 55 px @2× ⇒ **~27 px logical**, circular (top-row width 28 vs mid 55) | saturation bbox test |
| Sidebar row pitch | **103.5 px @2× ⇒ ~52 px logical** | content-run starts |
| Sidebar width | **~26 %** (content to x≈540 of 2078) | panel split |
| Panel split REF-01 | sidebar 21.3 % · chat 39.1 % · panel 39.6 % | mode-colour segmentation |
| Panel split REF-03 | sidebar 18.5 % · chat 42.6 % · panel 23.4 % (+margins) | same |
| Msg area max width | 932 px of 2078 ⇒ **~45 % of window ≈ 466 px logical** | wide lighter run per row |
| Horizontal borders | present at y≈211/239/250/275… (thin, 1 px logical) | row luminance steps |

## My app as built (round 1)

| What | My value | Reference | Delta |
|---|---|---|---|
| Panel split | 20.9 % · 49.4 % · 29.6 % | 21.3 % · 39.1 % · 39.6 % | chat **too wide (+10 pp)**, panel **too narrow (−10 pp)** |
| Sidebar bg | `#0b0c0f` | `#121212` | too dark, and blue-tinted instead of neutral |
| Chat bg | `#0f1013` | `#090909` | too light relative to sidebar (reference chat is *darker* than sidebar; mine is lighter) |
| Panel bg | `#14151a` | `#090909`…`#121212` family | 3 distinct greys where the reference uses 2 |
| Accent | `#7aa2f7` (blue) | `#fabf2e` (amber) | **wrong hue entirely** |
| Sidebar row pitch | 49 px | ~52 px | −3 px, rows slightly tight |
| Avatar | 30 px rounded-square r=9 | ~27 px **circle** | wrong shape |
| Row radius | 8 px | ~10–12 px | small |
| Text colours | `#e7e8ec` / `#8b8f9a` | `#ffffff` / `#a2a2a2` | primary too grey, secondary too dim |
| Corner radii | 12 px global | 12–14 px cards, 8 px controls | close |
| Borders | `#22242c` (blue-grey) | neutral ~`#262626` | tint wrong |

## Fix list for round 2 (all token-level, no mechanics change)

1. `--panel-w: 380px → 480px`; chat max-width capped (~52 %) so long lines don't sprawl.
2. Neutralise the greys: sidebar `#121212`, chat `#0a0a0a`, panel `#101010`, borders `#262626`.
3. Accent → amber `#fabf2e` with `#1a1408` on-accent text; keep a secondary cool tone for links only.
4. Sidebar rows → 52 px, radius 10 px, avatar 27 px circle.
5. Text: primary `#f5f5f5`, secondary `#a2a2a2`.
6. Message bubbles: max-width 466 px, radius 14 px, bot `#161616`, mine `#232323` (neutral, not blue).
7. Typography: tighten letter-spacing to 0, name weight 600, body 400 at 14 px/1.55.

## Vision seat (Codex) report

_Pending — appended when the delegate returns._

---

## Round 2 — what changed (tokens only)

| Change | Before | After |
|---|---|---|
| Accent | `#7aa2f7` blue | **`#fabf2e` amber** |
| Sidebar bg | `#0b0c0f` | `#121212` |
| Chat bg | `#0f1013` | `#0a0a0a` |
| Panel bg | `#14151a` | `#101010` |
| Borders | `#22242c` blue-grey | `#262626` neutral |
| Sidebar row | 47–49 px, r8 | **53 px**, r10, amber left bar when active |
| Avatar | 30 px rounded square | **27 px circle** |
| Panel split | 20.9 / 49.4 / 29.6 | **20.9 / 42.3 / 36.6** |
| Text | `#e7e8ec` / `#8b8f9a` | `#f5f5f5` / `#a2a2a2` |
| Tokens | scattered in style.css | **`ui/tokens.css`**, single source |

All values now live in `ui/tokens.css`; style.css has no literals for colour/radius.

### Round-2 measurement of my app

```
sidebar 20.9% #121212 · chat 42.3% #0a0a0a · panel 36.6% #101010
accent #fabf2e · sidebar row pitch 53px (ref 52) · avatar 27px circle
```
