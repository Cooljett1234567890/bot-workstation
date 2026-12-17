#!/usr/bin/env python3
"""Measure a UI screenshot numerically: region bands, colours, row pitch, radii.

I have no vision, so this script is the "eyes": it reads exact pixel values and
prints a compact, comparable report. Run it on a reference and on our own render,
then diff the two reports.

usage: python3 tools/measure-ui.py <image> [--label NAME]
"""
import subprocess
import sys
from collections import Counter

def dims(p):
    out = subprocess.run(["identify", "-format", "%w %h", p], capture_output=True, text=True).stdout
    w, h = out.split()
    return int(w), int(h)

def raw_rgb(p, w, h):
    """Raw RGB bytes for the whole image (no alpha)."""
    out = subprocess.run(["magick", p, "-alpha", "off", "-depth", "8", "rgb:-"], capture_output=True).stdout
    return out

def to_gray(b):
    return (b[0] * 299 + b[1] * 587 + b[2] * 114) // 1000

def hexc(rgb):
    return "#%02x%02x%02x" % rgb

def main():
    p = sys.argv[1]
    label = p.split("/")[-1]
    if "--label" in sys.argv:
        label = sys.argv[sys.argv.index("--label") + 1]
    W, H = dims(p)
    data = raw_rgb(p, W, H)
    if len(data) < W * H * 3:
        print(f"{label}: decode failed ({len(data)} bytes for {W}x{H})")
        return
    px = lambda x, y: (data[(y * W + x) * 3], data[(y * W + x) * 3 + 1], data[(y * W + x) * 3 + 2])

    print(f"\n=== {label}  {W}x{H} ===")

    # ---- 1. vertical band boundaries: mean luminance per column, find big steps
    step = max(1, W // 400)
    colmean = []
    for x in range(0, W, step):
        acc = 0
        n = 0
        for y in range(0, H, max(1, H // 120)):
            acc += to_gray(px(x, y))
            n += 1
        colmean.append((x, acc / n))
    edges = []
    for i in range(2, len(colmean) - 2):
        d = colmean[i + 2][1] - colmean[i - 2][1]
        if abs(d) > 8:
            edges.append((colmean[i][0], d))
    # keep the strongest, non-adjacent edges
    edges.sort(key=lambda e: -abs(e[1]))
    picked = []
    for x, d in edges:
        if all(abs(x - px2) > W * 0.02 for px2 in picked):
            picked.append(x)
        if len(picked) >= 5:
            break
    picked.sort()
    bands = [0] + picked + [W]
    print("  bands (column starts):", [f"{b} ({b / W * 100:.0f}%)" for b in bands])

    # ---- 2. dominant colour per band (sampled, ignoring text-heavy rows)
    for i in range(len(bands) - 1):
        a, b = bands[i], bands[i + 1]
        if b - a < 20:
            continue
        cnt = Counter()
        for x in range(a + 2, b - 2, max(1, (b - a) // 60)):
            for y in range(0, H, max(1, H // 100)):
                cnt[px(x, y)] += 1
        top = cnt.most_common(3)
        print(f"  band {a}-{b} ({(b - a) / W * 100:.0f}%): " + ", ".join(f"{hexc(c)} x{n}" for c, n in top))

    # ---- 3. sidebar row pitch: scan the leftmost 30% for horizontal separators
    sb = bands[1] if len(bands) > 2 else int(W * 0.2)
    x0 = max(4, int(sb * 0.08))
    x1 = max(x0 + 10, int(sb * 0.9))
    rows = []
    for y in range(0, H):
        acc = 0
        n = 0
        for x in range(x0, x1, max(1, (x1 - x0) // 40)):
            acc += to_gray(px(x, y))
            n += 1
        rows.append(acc / n)
    # local maxima of |diff| = candidate separators / row boundaries
    peaks = []
    for y in range(2, len(rows) - 2):
        d = abs(rows[y + 2] - rows[y - 2])
        if d > 10:
            peaks.append(y)
    merged = []
    for y in peaks:
        if not merged or y - merged[-1] > 8:
            merged.append(y)
    if len(merged) > 3:
        gaps = [merged[i + 1] - merged[i] for i in range(len(merged) - 1)]
        gaps = [g for g in gaps if 20 < g < 200]
        if gaps:
            print(f"  sidebar row pitch candidates: {sorted(set(gaps))[:8]} (median {sorted(gaps)[len(gaps)//2]})")

    # ---- 4. corner radius probe: top-left corner of the first card-like rect
    # look for the first row where the region colour starts at x<s and extends
    print("  corner probe skipped (needs a known rect)")

    # ---- 5. text contrast: darkest/lightest common colours in the chat band
    if len(bands) > 2:
        a, b = bands[1], bands[2] if len(bands) > 3 else W
        cnt = Counter()
        for x in range(a, min(b, a + (b - a)), max(1, (b - a) // 80)):
            for y in range(0, H, max(1, H // 90)):
                cnt[px(x, y)] += 1
        common = [c for c, _ in cnt.most_common(40)]
        darkest = min(common, key=to_gray)
        lightest = max(common, key=to_gray)
        print(f"  chat-band extremes: darkest {hexc(darkest)} ({to_gray(darkest)}), lightest {hexc(lightest)} ({to_gray(lightest)})")

    # ---- 6. horizontal separators across the whole width (borders)
    acc = []
    for y in range(0, H):
        vals = [to_gray(px(x, y)) for x in range(0, W, max(1, W // 80))]
        acc.append(sum(vals) / len(vals))
    borders = [y for y in range(1, H - 1) if abs(acc[y] - acc[y - 1]) > 6]
    merged_b = []
    for y in borders:
        if not merged_b or y - merged_b[-1] > 6:
            merged_b.append(y)
    print(f"  horizontal borders at y≈ {merged_b[:12]}")

if __name__ == "__main__":
    main()
