#!/usr/bin/env bash
# Desktop launcher: prefer the native Tauri shell (it spawns the core sidecar and
# points the window at it), falling back to the dev server + browser if the
# shell binary has not been built yet.
set -euo pipefail
cd "$(dirname "$0")"
PORT="${BOTWS_PORT:-7787}"
if [ "${BOTWS_BROWSER:-0}" != "1" ] && [ -x src-tauri/target/release/bot-workstation ]; then
  exec env BOTWS_PORT="$PORT" BOTWS_DATA="${BOTWS_DATA:-$PWD/data}" src-tauri/target/release/bot-workstation
fi
if [ "${BOTWS_BROWSER:-0}" != "1" ] && [ -x src-tauri/target/debug/bot-workstation ]; then
  exec env BOTWS_PORT="$PORT" BOTWS_DATA="${BOTWS_DATA:-$PWD/data}" src-tauri/target/debug/bot-workstation
fi
exec env BOTWS_PORT="$PORT" BOTWS_NO_OPEN="${BOTWS_NO_OPEN:-0}" ./run.sh
