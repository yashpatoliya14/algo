#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# deploy.sh — runs ON THE VPS.
#   • GitHub Actions calls it over SSH after every push to main
#   • or run it by hand:   cd ~/algo && bash deploy.sh
#
# Steps: pull latest main → npm ci → typecheck + tests → (re)start bot with pm2
#        → health check → automatic rollback to the previous commit on failure.
#
# Never touches .env or data/ (both git-ignored): API keys, bot state and
# open-position info survive every deploy.
#
# Options (env vars):
#   BRANCH=main            branch to deploy
#   FORCE_RESTART=1        restart even if the commit did not change
#   SKIP_TESTS=1           skip typecheck + unit tests (not recommended)
#   SKIP_CONNECTION_TEST=1 skip the read-only Delta connection test
# ─────────────────────────────────────────────────────────────────────────────
set -Eeuo pipefail

APP_NAME="ema-spread-bot"
BRANCH="${BRANCH:-main}"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log()  { printf '\033[1;34m[deploy %s]\033[0m %s\n' "$(date '+%F %T')" "$*"; }
warn() { printf '\033[1;33m[deploy] WARN:\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[deploy] ERROR:\033[0m %s\n' "$*" >&2; exit 1; }

is_online() {
  pm2 jlist 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      const p = JSON.parse(s || "[]").find(a => a.name === process.argv[1]);
      process.exit(p && p.pm2_env.status === "online" ? 0 : 1);
    });' "$APP_NAME"
}

# NOTE: these run inside `if !`, where `set -e` is disabled — hence the explicit `|| return 1`.
install_and_check() {
  log "Installing dependencies (npm ci)"
  npm ci --no-audit --no-fund || return 1
  if [[ "${SKIP_TESTS:-0}" != "1" ]]; then
    log "Type check"
    npm run --silent typecheck || return 1
    log "Unit tests"
    npm test --silent || return 1
  fi
}

start_bot() {
  pm2 startOrReload ecosystem.config.cjs --update-env || return 1
  pm2 save >/dev/null || return 1
  log "Waiting 15s for the bot to settle…"
  sleep 15
  is_online
}

rollback() {
  local prev="$1"
  warn "Rolling back to ${prev:0:7}"
  git reset --hard "$prev"
  npm ci --no-audit --no-fund
  pm2 startOrReload ecosystem.config.cjs --update-env && pm2 save >/dev/null || true
  fail "Deploy failed — rolled back to ${prev:0:7}. Check: pm2 logs $APP_NAME --lines 100"
}

main() {
  cd "$APP_DIR"

  # One deploy at a time.
  exec 9>"$APP_DIR/.deploy.lock"
  flock -n 9 || fail "Another deploy is already running."

  # ── 1. Prerequisites ──────────────────────────────────────────────────────
  command -v git  >/dev/null || fail "git is not installed (apt install -y git)"
  command -v node >/dev/null || fail "Node.js is not installed. Install Node 20+ (https://github.com/nodesource/distributions)"
  local node_major
  node_major="$(node -p 'process.versions.node.split(".")[0]')"
  (( node_major >= 18 )) || fail "Node $(node -v) is too old — need >= 18."
  if ! command -v pm2 >/dev/null; then
    log "pm2 not found — installing globally"
    npm install -g pm2 || fail "Could not install pm2. Run once as root: npm install -g pm2"
  fi

  # ── 2. Get the latest code ────────────────────────────────────────────────
  local prev new
  prev="${DEPLOY_PREV_COMMIT:-$(git rev-parse HEAD)}"
  if [[ -z "${DEPLOY_REEXEC:-}" ]]; then
    log "Fetching origin/$BRANCH"
    git fetch --prune origin "$BRANCH"
    git reset --hard "origin/$BRANCH"   # untracked/ignored files (.env, data/) are kept
    # If this script itself changed, re-run the NEW version.
    if ! git diff --quiet "$prev" HEAD -- deploy.sh 2>/dev/null; then
      log "deploy.sh changed — re-running the new version"
      DEPLOY_REEXEC=1 DEPLOY_PREV_COMMIT="$prev" exec bash "$APP_DIR/deploy.sh"
    fi
  fi
  new="$(git rev-parse HEAD)"
  log "Commit ${prev:0:7} → ${new:0:7}: $(git log -1 --pretty=%s)"

  # ── 3. .env must exist (never in git) ─────────────────────────────────────
  if [[ ! -f .env ]]; then
    cp .env.example .env
    chmod 600 .env
    fail ".env was missing — created it from .env.example. Edit it (nano $APP_DIR/.env), then run deploy again."
  fi
  chmod 600 .env
  mkdir -p data

  # Nothing new and bot already running → done.
  if [[ "$prev" == "$new" && "${FORCE_RESTART:-0}" != "1" ]] && is_online; then
    log "Already on ${new:0:7} and $APP_NAME is online — nothing to do (FORCE_RESTART=1 to restart)."
    exit 0
  fi

  # ── 4. Install + verify (bot keeps running on the old code meanwhile) ─────
  if ! install_and_check; then
    [[ "$prev" != "$new" ]] && rollback "$prev"
    fail "Install/tests failed."
  fi

  # ── 5. Read-only connection check (does not block the deploy) ─────────────
  if [[ "${SKIP_CONNECTION_TEST:-0}" != "1" ]]; then
    log "Delta connection test (read-only)"
    npm run --silent test:connection || warn "Connection test reported failures — see output above."
  fi

  # ── 6. Restart the bot ────────────────────────────────────────────────────
  # The bot handles SIGINT gracefully: it finishes any in-flight order before exiting,
  # and its open position is restored from data/state.json on start.
  log "Starting/reloading $APP_NAME with pm2"
  if ! start_bot; then
    pm2 logs "$APP_NAME" --lines 40 --nostream || true
    [[ "$prev" != "$new" ]] && rollback "$prev"
    fail "$APP_NAME is not online."
  fi

  pm2 logs "$APP_NAME" --lines 15 --nostream || true

  if [[ ! -f "/etc/systemd/system/pm2-$(whoami).service" ]]; then
    warn "pm2 is not set to start on reboot. One-time fix: run 'pm2 startup' and execute the command it prints."
  fi
  log "✅ Deployed ${new:0:7} — $APP_NAME is online."
}

# Everything is inside main() so bash reads the whole file before running it —
# safe even though `git reset` rewrites this file mid-run.
main "$@"
exit 0
