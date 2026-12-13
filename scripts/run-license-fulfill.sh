#!/bin/bash
set -euo pipefail
export HOME=/Users/macmini
export PATH="/Users/macmini/.bun/bin:/Users/macmini/.nvm/versions/node/v20.20.1/bin:/opt/homebrew/bin:/usr/bin:/bin"
SECRET_FILE="${HOME}/.svelka/keys/fulfill-secret"
export SVELKA_FULFILL_SECRET="$(tr -d '\n\r' < "$SECRET_FILE")"
# Optional: license emails via Resend (same domain as worker)
if [ -f "${HOME}/.svelka/keys/resend-api-key" ]; then
  export RESEND_API_KEY="$(tr -d '\n\r' < "${HOME}/.svelka/keys/resend-api-key")"
fi
if [ -f "${HOME}/Projects/Database/.dev.vars" ]; then
  # shellcheck disable=SC1091
  set -a
  # only export RESEND lines if present
  while IFS= read -r line; do
    case "$line" in
      RESEND_API_KEY=*|RESEND_FROM=*) export "$line" ;;
    esac
  done < "${HOME}/Projects/Database/.dev.vars"
  set +a
fi
export RESEND_FROM="${RESEND_FROM:-Nakata <licenses@nakata.app>}"
cd /Users/macmini/Projects/svelka-work
exec /Users/macmini/.bun/bin/bun run scripts/license-fulfillment-server.ts
