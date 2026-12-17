#!/usr/bin/env python3
"""Pairwise silhouette difference for bot avatars.

Renders are cropped from a screenshot; each avatar becomes a binary mask of
non-background pixels, normalised to 64x64, and every pair is compared. Two avatars
that differ only in hue produce near-identical masks and score near 0.
"""
import subprocess
import sys

def mask_from(png, x, y, d, S=64):
    raw = subprocess.run(["magick", png, "-crop", f"{d}x{d}+{x}+{y}", "+repage",
                          "-resize", f"{S}x{S}!", "-alpha", "off", "-depth", "8", "rgb:-"],
                         capture_output=True).stdout
    out = bytearray()
    for i in range(0, len(raw), 3):
        r, g, b = raw[i], raw[i+1], raw[i+2]
        lum = (r*299 + g*587 + b*114) // 1000
        out.append(1 if lum > 40 else 0)
    return out

def diff(a, b):
    return sum(1 for x, y in zip(a, b) if x != y) / len(a) * 100

def main():
    png = sys.argv[1]
    centers = [tuple(map(int, c.split(","))) for c in sys.argv[2:]]
    masks = []
    for cx, cy in centers:
        r = 16
        masks.append(mask_from(png, cx - r, cy - r, r * 2))
    n = len(masks)
    print("pairwise silhouette difference (%) — 0 = identical shape")
    print("      " + " ".join(f"  #{i}" for i in range(n)))
    worst = 0
    for i in range(n):
        row = []
        for j in range(n):
            d = 0.0 if i == j else diff(masks[i], masks[j])
            row.append(f"{d:5.1f}" if i != j else "    -")
            if i < j:
                worst = max(worst, d)
        print(f"  #{i}  " + " ".join(row))
    print(f"\nmin pairwise difference = {min(diff(masks[i], masks[j]) for i in range(n) for j in range(i+1, n)):.1f}%")
    print(f"max pairwise difference = {worst:.1f}%")

main()
