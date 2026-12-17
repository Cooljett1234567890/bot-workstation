#!/usr/bin/env bash
# Dev runner: restarts only this app's core, never greps itself.
set -uo pipefail
cd "$(dirname "$0")"
PORT="${1:-${BOTWS_PORT:-7787}}"
PIDF=".dev.pid"
if [ -f "$PIDF" ]; then kill "$(cat "$PIDF")" 2>/dev/null || true; rm -f "$PIDF"; fi
BOTWS_PORT="$PORT" setsid node core/server.mjs --port "$PORT" > /tmp/botws.log 2>&1 &
echo $! > "$PIDF"
sleep 1.5
echo "core pid $(cat "$PIDF") on http://127.0.0.1:$PORT"
