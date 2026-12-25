#!/usr/bin/env bash
# Start/restart the AnixTV fallback media service (internal 127.0.0.1:27034).
set -euo pipefail
ENV_FILE="/root/cineverse-media.env"
SERVER="/root/cineverse-media/server.mjs"

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE" >&2
  exit 1
fi
if [ ! -f "$SERVER" ]; then
  echo "Missing $SERVER" >&2
  exit 1
fi

stop_pidfile() {
  local file="$1"
  [ -f "$file" ] || return 0
  local old
  old="$(cat "$file" 2>/dev/null || true)"
  if [ -n "$old" ] && kill -0 "$old" 2>/dev/null; then
    kill "$old" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$old" 2>/dev/null || break; sleep 0.3; done
    if kill -0 "$old" 2>/dev/null; then kill -9 "$old" 2>/dev/null || true; fi
  fi
  rm -f "$file"
}

stop_pidfile /tmp/cineverse-media.pid

PORT="$(bash -c 'set -a; . /root/cineverse-media.env; set +a; echo "${MEDIA_PORT:-27034}"')"

# Internal file log rotation is handled inside server.mjs; this file only keeps startup/fatal stderr.
: > /tmp/cineverse-media.console.log
nohup bash -c 'set -a; . /root/cineverse-media.env; set +a; exec node /root/cineverse-media/server.mjs' </dev/null > /tmp/cineverse-media.console.log 2>&1 &
echo $! > /tmp/cineverse-media.pid

READY=0
for _ in $(seq 1 40); do
  if curl -fsS -m 1 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.25
done
if [ "$READY" != "1" ]; then
  echo "Fallback media service did not become ready on 127.0.0.1:$PORT" >&2
  echo "--- media console ---" >&2
  tail -n 30 /tmp/cineverse-media.console.log 2>/dev/null >&2 || true
  echo "--- media log ---" >&2
  tail -n 30 /tmp/cineverse-media.log 2>/dev/null >&2 || true
  exit 1
fi

echo "Fallback media service started (pid $(cat /tmp/cineverse-media.pid), port $PORT)"

if [ "${1:-}" != "--no-watchdog" ] && [ -x /root/cineverse-media-watchdog.sh ]; then
  stop_pidfile /tmp/cineverse-media-watchdog.pid
  nohup /root/cineverse-media-watchdog.sh </dev/null >> /tmp/cineverse-media-watchdog.log 2>&1 &
  echo $! > /tmp/cineverse-media-watchdog.pid
fi
