#!/usr/bin/env bash
# Pull the v2.2 bot source from the Arena branch, apply local VM patches,
# run tests/typecheck/bundle, deploy to /root/cineverse-bot and restart.
set -euo pipefail

SRC="/root/cineverse-bot-v22"
BRANCH="arena/9de56f7b-anihosts-manga-selfhsoting"
REPO_URL="https://github.com/cyng121/anihosts-manga-selfhsoting.git"
PATCH="/root/cineverse-bot-local.patch"
POSTER_PATCH="/root/cineverse-bot-poster-alerts.patch"
CHANNEL_PATCH="/root/cineverse-bot-channel.patch"
LIVE_PATCH="/root/cineverse-bot-live-presence.patch"
DEPLOY="/root/cineverse-bot"
ENV_FILE="/root/cineverse-bot.env"

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE" >&2
  exit 1
fi

if [ ! -d "$SRC/.git" ]; then
  git clone --depth 1 --branch "$BRANCH" "$REPO_URL" "$SRC"
fi

cd "$SRC"
git fetch --depth 1 origin "$BRANCH"
git checkout -B "$BRANCH" FETCH_HEAD
git reset --hard FETCH_HEAD
git clean -fd

if [ -f "$PATCH" ]; then
  git apply "$PATCH"
fi

# Package patches use paths relative to the cineverse-bot package directory;
# apply them from the repository root with that directory as the prefix.
for p in "$POSTER_PATCH" "$CHANNEL_PATCH" "$LIVE_PATCH"; do
  if [ -f "$p" ]; then
    git apply --directory=cineverse-bot "$p"
  fi
done

cd "$SRC/cineverse-bot"

npm ci --no-audit --no-fund
npm test
npm run typecheck
npm run bundle

# Keep a timestamped copy of the last known-good bundle before replacing it.
mkdir -p /root/cineverse-bot-backups
if [ -f "$DEPLOY/dist/worker.js" ]; then
  cp -a "$DEPLOY/dist/worker.js" "/root/cineverse-bot-backups/worker-$(date +%Y%m%d-%H%M%S).js"
fi

rm -rf "$DEPLOY"
mkdir -p "$DEPLOY"
cp -a "$SRC/cineverse-bot/." "$DEPLOY/"
rm -rf "$DEPLOY/node_modules"

/root/cineverse-bot-restart.sh
