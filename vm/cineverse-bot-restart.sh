#!/usr/bin/env bash
# Restart the Cineverse Bot Node adapter. Does not touch SSH or Cineverse web.
set -euo pipefail
ENV_FILE="/root/cineverse-bot.env"
ADAPTER="/root/cineverse-bot-node/adapter.mjs"
if [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE" >&2
  exit 1
fi
if [ ! -f "$ADAPTER" ]; then
  echo "Missing $ADAPTER" >&2
  exit 1
fi
if [ -f /tmp/cineverse-bot.pid ]; then
  OLD="$(cat /tmp/cineverse-bot.pid)"
  if kill -0 "$OLD" 2>/dev/null; then
    kill "$OLD" 2>/dev/null || true
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$OLD" 2>/dev/null || break; sleep 0.5; done
  fi
fi
nohup bash -c 'set -a; . /root/cineverse-bot.env; set +a; exec node /root/cineverse-bot-node/adapter.mjs' </dev/null > /tmp/cineverse-bot.log 2>&1 &
echo $! > /tmp/cineverse-bot.pid
sleep 2
echo "Cineverse Bot restarted (pid $(cat /tmp/cineverse-bot.pid))"
curl -sS -m 5 http://127.0.0.1:27031/health; echo
