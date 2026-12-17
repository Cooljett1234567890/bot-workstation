#!/usr/bin/env bash
# Start the Bot Workstation core (HTTP + WebSocket + bot registry) and open the UI.
set -euo pipefail
cd "$(dirname "$0")"
PORT="${BOTWS_PORT:-7787}"
node core/server.mjs --port "$PORT" "$@" &
PID=$!
trap 'kill $PID 2>/dev/null || true' EXIT
sleep 0.6
if command -v tauri >/dev/null 2>&1; then :; fi
echo "Bot Workstation: http://127.0.0.1:$PORT"
if [ "${BOTWS_NO_OPEN:-0}" != "1" ] && command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://127.0.0.1:$PORT" >/dev/null 2>&1 || true
fi
wait $PID
