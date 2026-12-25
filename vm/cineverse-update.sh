#!/usr/bin/env bash
# Pull latest source, rebuild with the VM proxy URL, and restart Cineverse.
# If the GitHub repo is private, git pull needs auth (deploy key/PAT) or a temporary public repo.
set -euo pipefail
cd /root/cineverse
# Discard lockfile drift from the previous npm install before pulling; npm install recreates it.
git checkout -- package-lock.json
git fetch origin
# Keep the local VM fallback-media commit on top of the latest GitHub main.
if ! git rebase origin/main; then
  echo "ERROR: local AnixTV fallback changes could not be rebased onto origin/main." >&2
  echo "Resolve the conflict (or contact the assistant) and run this script again." >&2
  git rebase --abort 2>/dev/null || true
  exit 1
fi
npm install --no-audit --no-fund
set -a
. /root/cineverse-build.env
set +a
npm run build
/root/cineverse-restart.sh
