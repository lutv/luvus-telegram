#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_DIR="${HOME}/.config/luvus-tg-bridge"
ENV_FILE="${CONFIG_DIR}/.env"
SYSTEMD_USER_DIR="${HOME}/.config/systemd/user"
UNIT_SRC="${PROJECT_DIR}/deploy/luvus-tg-bridge.service"
UNIT_DST="${SYSTEMD_USER_DIR}/luvus-tg-bridge.service"
NODE_BIN="$(command -v node)"
ENTRYPOINT="${PROJECT_DIR}/bin/luvus-tg-bridge.mjs"

mkdir -p "$CONFIG_DIR" "$SYSTEMD_USER_DIR"
chmod 700 "$CONFIG_DIR"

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
  -e "s|__WORKDIR__|${PROJECT_DIR}|g" \
  -e "s|__ENTRYPOINT__|${ENTRYPOINT}|g" \
  "$UNIT_SRC" > "$UNIT_DST"
echo "[INSTALLED] $UNIT_DST"

systemctl --user daemon-reload
echo ""
echo "Next steps:"
echo "  1. Edit $ENV_FILE (set TELEGRAM_BOT_TOKEN & TELEGRAM_ALLOWED_USER_ID)"
echo "  2. Check Luvus connection: $NODE_BIN $ENTRYPOINT --check"
echo "  3. Start service:          systemctl --user enable --now luvus-tg-bridge"
echo "  4. Follow logs:            journalctl --user -u luvus-tg-bridge -f"
