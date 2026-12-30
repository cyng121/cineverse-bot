#!/usr/bin/env bash
# Restart the Cineverse stack: TMDB proxy + internal static server + public gateway.
# Does not touch Altare SSH or other services.
set -euo pipefail
PORT="$(cat /root/cineverse.port)"
DIST="/root/cineverse/dist"
STATIC_PORT="27033"
TMDB_PORT="27032"
if [ ! -f "$DIST/index.html" ]; then
  echo "Missing $DIST/index.html - run /root/cineverse-update.sh first" >&2
  exit 1
fi
if [ ! -f /root/cineverse-tmdb.env ]; then
  echo "Missing /root/cineverse-tmdb.env" >&2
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
  fi
}
stop_pidfile /tmp/cineverse.pid
stop_pidfile /tmp/cineverse-gateway.pid
stop_pidfile /tmp/cineverse-static.pid
stop_pidfile /tmp/cineverse-tmdb.pid

# 1) TMDB proxy (internal only)
nohup bash -c 'set -a; . /root/cineverse-tmdb.env; set +a; exec node /root/cineverse-tmdb-proxy/server.mjs' </dev/null > /tmp/cineverse-tmdb.log 2>&1 &
echo $! > /tmp/cineverse-tmdb.pid

# 2) Static SPA server (internal only)
nohup serve -s "$DIST" -l "tcp://127.0.0.1:$STATIC_PORT" -n -L </dev/null > /tmp/cineverse-static.log 2>&1 &
echo $! > /tmp/cineverse-static.pid

# Wait for both internal services before exposing the public gateway.
for _ in $(seq 1 30); do
  if curl -fsS -m 1 "http://127.0.0.1:$TMDB_PORT/health" >/dev/null 2>&1 && curl -fsS -m 1 "http://127.0.0.1:$STATIC_PORT/" >/dev/null 2>&1; then
    break
  fi
  sleep 0.3
done

# 2b) Fallback avatar/banner media service (internal only)
if [ -x /root/cineverse-media-start.sh ]; then
  /root/cineverse-media-start.sh || echo "WARN: fallback media service did not start" >&2
fi

# 3) Public gateway on the Altare-allocated port
PRESENCE_STATS_SECRET=""
if [ -f /root/cineverse-bot.env ]; then
  PRESENCE_STATS_SECRET="$(sed -n 's/^PRESENCE_STATS_SECRET=//p' /root/cineverse-bot.env | tail -n 1)"
fi
export PRESENCE_STATS_SECRET
nohup env GATEWAY_PORT="$PORT" STATIC_PORT="$STATIC_PORT" TMDB_PROXY_PORT="$TMDB_PORT" node /root/cineverse-gateway/server.mjs </dev/null > /tmp/cineverse-gateway.log 2>&1 &
GW_PID=$!
echo "$GW_PID" > /tmp/cineverse-gateway.pid
echo "$GW_PID" > /tmp/cineverse.pid

READY=0
for _ in $(seq 1 30); do
  if curl -fsS -m 2 "http://127.0.0.1:$PORT/" >/dev/null 2>&1 && curl -fsS -m 5 "http://127.0.0.1:$PORT/tmdb-api/configuration" >/dev/null 2>&1; then
    READY=1
    break
  fi
  sleep 0.5
done
if [ "$READY" != "1" ]; then
  echo "Cineverse did not become ready on port $PORT" >&2
  echo "--- gateway log ---"; tail -n 20 /tmp/cineverse-gateway.log 2>/dev/null || true
  echo "--- tmdb log ---"; tail -n 20 /tmp/cineverse-tmdb.log 2>/dev/null || true
  echo "--- static log ---"; tail -n 20 /tmp/cineverse-static.log 2>/dev/null || true
  exit 1
fi
echo "Cineverse restarted on port $PORT (gateway pid $GW_PID)"
curl -sS -m 5 -o /dev/null -w '  site / -> HTTP %{http_code}\n' "http://127.0.0.1:$PORT/"
curl -sS -m 10 -o /dev/null -w '  tmdb api -> HTTP %{http_code}\n' "http://127.0.0.1:$PORT/tmdb-api/configuration"
curl -sS -m 10 -o /dev/null -w '  tmdb image -> HTTP %{http_code}\n' "http://127.0.0.1:$PORT/tmdb-image/w92/wwemzKWzjKYJFfCeiB57q3r4Bcm.png"

# 4) Cloudflare Tunnel for the custom domain (if configured)
if [ -f /root/cineverse-cloudflared.env ] && [ -x /root/cineverse-cloudflared-start.sh ]; then
  /root/cineverse-cloudflared-start.sh || echo "WARN: cloudflared did not start" >&2
fi
