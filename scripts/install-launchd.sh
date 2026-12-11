#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_DIR="${HOME}/.config/luvus-tg-bridge"
ENV_FILE="${CONFIG_DIR}/.env"
LOG_DIR="${CONFIG_DIR}/logs"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_SRC="${PROJECT_DIR}/deploy/com.lutv.luvus-tg-bridge.plist"
PLIST_DST="${LAUNCH_AGENTS_DIR}/com.lutv.luvus-tg-bridge.plist"
NODE_BIN="$(command -v node)"
ENTRYPOINT="${PROJECT_DIR}/bin/luvus-tg-bridge.mjs"

mkdir -p "$CONFIG_DIR" "$LOG_DIR" "$LAUNCH_AGENTS_DIR"
chmod 700 "$CONFIG_DIR" "$LOG_DIR"

if [[ ! -f "$ENV_FILE" ]]; then
  cp "${PROJECT_DIR}/.env.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "[CREATED] $ENV_FILE (fill in TELEGRAM_BOT_TOKEN & TELEGRAM_ALLOWED_USER_ID)"
else
  chmod 600 "$ENV_FILE"
  echo "[EXISTS] $ENV_FILE (preserved)"
fi

sed \
  -e "s|__NODE_BIN__|${NODE_BIN}|g" \
  -e "s|__ENTRYPOINT__|${ENTRYPOINT}|g" \
  -e "s|__WORKDIR__|${PROJECT_DIR}|g" \
  -e "s|__HOME__|${HOME}|g" \
  -e "s|__LOG_DIR__|${LOG_DIR}|g" \
  "$PLIST_SRC" > "$PLIST_DST"
echo "[INSTALLED] $PLIST_DST"

echo ""
echo "Next steps (macOS launchd):"
echo "  1. Edit $ENV_FILE (set TELEGRAM_BOT_TOKEN & TELEGRAM_ALLOWED_USER_ID)"
echo "  2. Check Luvus connection: $NODE_BIN $ENTRYPOINT --check"
echo "  3. Load & start service:   launchctl bootstrap gui/\$(id -u) $PLIST_DST"
echo "  4. Restart anytime:        launchctl kickstart -k gui/\$(id -u)/com.lutv.luvus-tg-bridge"
echo "  5. Stop & unload:          launchctl bootout gui/\$(id -u)/com.lutv.luvus-tg-bridge"
echo "  6. Follow logs:            tail -f $LOG_DIR/stdout.log $LOG_DIR/stderr.log"
