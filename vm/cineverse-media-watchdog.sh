#!/usr/bin/env bash
# Lightweight watchdog for the fallback media service (no systemd on the VM).
set -u
while true; do
  sleep 30
  PID="$(cat /tmp/cineverse-media.pid 2>/dev/null || true)"
  if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null || ! curl -fsS -m 5 http://127.0.0.1:27034/health >/dev/null 2>&1; then
    echo "$(date -Is) [watchdog] media service unhealthy; restarting"
    /root/cineverse-media-start.sh --no-watchdog || true
  fi
done
