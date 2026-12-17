#!/usr/bin/env python3
"""Emit a comparable metric set for two screenshots so design deltas have numbers.

usage: python3 tools/measure.py <image> [<image> ...]
"""
import subprocess
import sys
from collections import Counter


def identify(p):
    out = subprocess.run(["identify", "-format", "%w %h", p], capture_output=True, text=True).stdout
    w, h = out.split()
    return int(w), int(h)


def rgb(p, w, h):
    return subprocess.run(["magick", p, "-alpha", "off", "-depth", "8", "rgb:-"], capture_output=True).stdout


def gray(c):
    return (c[0] * 299 + c[1] * 587 + c[2] * 114) // 1000


def hexc(c):
    return "#%02x%02x%02x" % tuple(c)


def metrics(path, logical_w=None):
    W, H = identify(path)
    DPR = (W / logical_w) if logical_w else 1.0
    d = rgb(path, W, H)
    px = lambda x, y: (d[(y * W + x) * 3], d[(y * W + x) * 3 + 1], d[(y * W + x) * 3 + 2])
    m = {"path": path, "size": (W, H)}

    # --- surface bands: mode colour per column, then segment
    mode = []
    for x in range(W):
        c = Counter()
        for y in range(int(H * 0.25), int(H * 0.9), 6):
            c[px(x, y)] += 1
        mode.append(c.most_common(1)[0][0])
    segs, start = [], 0
    for x in range(1, W):
        if sum(abs(mode[x - 1][i] - mode[x][i]) for i in range(3)) > 8:
            if x - start > W * 0.02:
                segs.append((start, x, mode[start]))
            start = x
    segs.append((start, W, mode[start]))
    m["bands"] = [(round(a / W * 100, 1), round(b / W * 100, 1), hexc(c)) for a, b, c in segs]

    # --- sidebar row pitch: content runs in the left rail
    sb_end = int(W * (segs[1][1] / W if len(segs) > 2 else 0.22))
    x0, x1 = int(W * 0.005), max(int(W * 0.02), int(sb_end * 0.95))
    prof = []
    for y in range(H):
        n = sum(1 for x in range(x0, x1, max(1, (x1 - x0) // 70)) if gray(px(x, y)) > 45)
        prof.append(n)
    runs, st = [], None
    for y, v in enumerate(prof):
        if v > 2 and st is None:
            st = y
        elif v <= 2 and st is not None:
            if y - st > 3:
                runs.append((st, y))
            st = None
    starts = [a for a, b in runs if a > H * 0.05]
    pitch = [starts[i + 1] - starts[i] for i in range(len(starts) - 1)]
    pitch = [p for p in pitch if 30 < p < 140]
    m["row_pitch_px"] = sorted(pitch)[len(pitch) // 2] if pitch else None
    m["row_pitch_logical"] = round(m["row_pitch_px"] / DPR, 1) if m["row_pitch_px"] else None

    # --- sidebar avatar: largest saturated blob in the rail
    best = None
    for a, b in runs:
        h = b - a
        if h < 0.018 * H or h > 0.10 * H:
            continue
        xs = [x for x in range(x0, x1) for y in range(a, b, 2) if max(px(x, y)) - min(px(x, y)) > 38]
        if xs and (best is None or max(xs) - min(xs) > best[2]):
            ys = [y for y in range(a, b) for x in range(min(xs), max(xs) + 1, 2)
                  if max(px(x, y)) - min(px(x, y)) > 38]
            best = (min(xs), max(xs), max(xs) - min(xs) + 1, (max(ys) - min(ys) + 1) if ys else h)
    m["avatar_px"] = best[2] if best else None
    m["avatar_logical"] = round(best[2] / DPR, 1) if best else None
    m["avatar_aspect"] = round(best[2] / best[3], 2) if best else None

    # --- text colours: extremes inside the chat band
    if len(segs) > 2:
        a, b = segs[1][0], segs[1][1]
        cnt = Counter()
        for x in range(a, b, max(1, (b - a) // 90)):
            for y in range(0, H, max(1, H // 90)):
                cnt[px(x, y)] += 1
        common = [c for c, _ in cnt.most_common(50)]
        m["text_primary"] = hexc(max(common, key=gray))
        m["chat_bg"] = hexc(min(common, key=gray))

    # --- accent: most common saturated colour anywhere
    cnt = Counter()
    for x in range(0, W, 4):
        for y in range(0, H, 4):
            c = px(x, y)
            if max(c) - min(c) > 45:
                cnt[c] += 1
    m["accent"] = hexc(cnt.most_common(1)[0][0]) if cnt else None

    # --- horizontal separators (border presence)
    acc = []
    for y in range(H):
        vals = [gray(px(x, y)) for x in range(0, W, max(1, W // 70))]
        acc.append(sum(vals) / len(vals))
    m["borders"] = sum(1 for y in range(1, H - 1) if abs(acc[y] - acc[y - 1]) > 7)
    return m


args = sys.argv[1:]
logical = None
if "--lw" in args:
    i = args.index("--lw")
    logical = float(args[i + 1])
    args = args[:i] + args[i + 2:]

for p in args:
    m = metrics(p, logical)
    print(f"\n### {m['path']}  {m['size'][0]}x{m['size'][1]}")
    print(f"  bands      : {m['bands']}")
    print(f"  row pitch  : {m['row_pitch_px']}px raw / {m['row_pitch_logical']}px logical")
    print(f"  avatar     : {m['avatar_px']}px raw / {m['avatar_logical']}px logical (aspect {m['avatar_aspect']})")
    print(f"  chat bg    : {m.get('chat_bg')}   text: {m.get('text_primary')}")
    print(f"  accent     : {m['accent']}")
    print(f"  border rows: {m['borders']}")
