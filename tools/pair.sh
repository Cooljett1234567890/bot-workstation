#!/usr/bin/env bash
# Prepare a blind, DPR-normalised pair: both images resized to the same logical
# width, neutral filenames, no round numbers or "mine"/"reference" hints.
# usage: tools/pair.sh <imgA> <imgB> <outdir> <tag>
set -euo pipefail
A="$1"; B="$2"; OUT="${3:-/tmp/judge}"; TAG="${4:-pair}"
mkdir -p "$OUT"
W=1280
magick "$A" -resize "${W}x" -depth 8 "$OUT/${TAG}-1.png"
magick "$B" -resize "${W}x" -depth 8 "$OUT/${TAG}-2.png"
identify -format "%f: %wx%h (intake width ${W})\n" "$OUT/${TAG}-1.png" "$OUT/${TAG}-2.png"
