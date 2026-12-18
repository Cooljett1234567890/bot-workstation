#!/usr/bin/env bash
# Replace the libraries bundled by linuxdeploy with the host's WebKitGTK stack.
#
# The Tauri AppImage is built on Ubuntu 22.04, whose bundled WebKitGTK is paired
# with GStreamer 1.20. Newer WebKitGTK releases in that bundle refuse WebM
# MediaRecorder (they require GStreamer >= 1.24.9) and their MP4 fallback cannot
# encode audio with the old bundled GStreamer, so voice dictation records zero
# bytes. It also bundles libwayland/GLib/Mesa stacks that break on newer distros.
#
# Keeping only the app binary and metadata makes the AppImage small and lets it
# use the host webkit2gtk-4.1, GTK, and GStreamer (like the .deb/.rpm).
#
# Usage: scripts/repack-appimage-host-webkit.sh <path/to/AppImage> [appimagetool]
set -euo pipefail

APPIMAGE="${1:-}"
APPIMAGETOOL="${2:-${APPIMAGETOOL:-}}"
if [ -z "$APPIMAGE" ]; then
  echo "usage: $0 <path/to/AppImage> [appimagetool]" >&2
  exit 2
fi
if [ ! -f "$APPIMAGE" ]; then
  echo "AppImage not found: $APPIMAGE" >&2
  exit 1
fi
if [ -z "$APPIMAGETOOL" ]; then
  APPIMAGETOOL="$(command -v appimagetool || true)"
fi
if [ -z "$APPIMAGETOOL" ] || [ ! -x "$APPIMAGETOOL" ]; then
  echo "appimagetool not found; pass its path as the second argument" >&2
  exit 1
fi

APPIMAGE="$(readlink -f "$APPIMAGE")"
APPIMAGETOOL="$(readlink -f "$APPIMAGETOOL")"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

chmod +x "$APPIMAGE"
(
  cd "$WORK"
  "$APPIMAGE" --appimage-extract >/dev/null
)

APPDIR="$WORK/squashfs-root"
rm -rf "$APPDIR/usr/lib" "$APPDIR/usr/share/doc" "$APPDIR/apprun-hooks" "$APPDIR/AppRun.wrapped" "$APPDIR/AppRun"

cat > "$APPDIR/AppRun" <<'EOF'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/usr/bin/bot-workstation" "$@"
EOF
chmod +x "$APPDIR/AppRun"

LEFTOVER="$(find "$APPDIR" \( -name '*.so' -o -name '*.so.*' \) -print -quit)"
if [ -n "$LEFTOVER" ]; then
  echo "Bundled shared library still present: ${LEFTOVER#"$APPDIR"/}" >&2
  exit 1
fi

chmod -R a+rX "$APPDIR"

OUT="$WORK/out.AppImage"
if ! (
  cd "$WORK"
  ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "$APPIMAGETOOL" --no-appstream "$APPDIR" "$OUT" > "$WORK/appimagetool.log" 2>&1
); then
  tail -40 "$WORK/appimagetool.log" >&2
  exit 1
fi
if [ ! -f "$OUT" ]; then
  echo "appimagetool did not produce $OUT" >&2
  tail -40 "$WORK/appimagetool.log" >&2
  exit 1
fi
chmod +x "$OUT"
mv "$OUT" "$APPIMAGE"
echo "Repacked against host WebKitGTK: $APPIMAGE ($(du -h "$APPIMAGE" | cut -f1))"
