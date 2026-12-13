#!/bin/zsh
set -euo pipefail

usage() {
  echo 'Usage: install-nakata-peer-tunnel-macos.sh --tunnel-id tunnel_... [--profile name] [--root path] [--no-start]'
}

PROFILE=svelka-peer
ROOT=
TUNNEL_ID=
START=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      [[ $# -ge 2 ]] || { echo 'Missing --profile value' >&2; exit 2; }
      PROFILE="$2"; shift 2 ;;
    --root)
      [[ $# -ge 2 ]] || { echo 'Missing --root value' >&2; exit 2; }
      ROOT="$2"; shift 2 ;;
    --tunnel-id)
      [[ $# -ge 2 ]] || { echo 'Missing --tunnel-id value' >&2; exit 2; }
      TUNNEL_ID="$2"; shift 2 ;;
    --no-start) START=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

[[ "$(uname -s)" == Darwin ]] || { echo 'macOS only' >&2; exit 2; }
printf '%s' "$PROFILE" | /usr/bin/grep -Eq '^[A-Za-z0-9._-]{1,64}$' || { echo 'Invalid profile' >&2; exit 2; }
printf '%s' "$TUNNEL_ID" | /usr/bin/grep -Eq '^tunnel_[A-Za-z0-9]{16,128}$' || { echo 'Invalid --tunnel-id' >&2; exit 2; }

if [[ -z "$ROOT" ]]; then
  ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
fi
ROOT="$(cd "$ROOT" && pwd -P)"
[[ -f "$ROOT/bin/nakata-peer-mcp.ts" ]] || { echo 'Nakata peer MCP entrypoint missing' >&2; exit 2; }

TUNNEL_BIN="$(command -v tunnel-client || true)"
BUN_BIN="$(command -v bun || true)"
[[ -n "$TUNNEL_BIN" && -x "$TUNNEL_BIN" ]] || { echo 'tunnel-client not found' >&2; exit 2; }
[[ -n "$BUN_BIN" && -x "$BUN_BIN" ]] || { echo 'bun not found' >&2; exit 2; }

BASE="$HOME/.nakata"
BIN_DIR="$BASE/bin"
LOG_DIR="$BASE/logs"
AGENT_DIR="$HOME/Library/LaunchAgents"
mkdir -p "$BIN_DIR" "$LOG_DIR" "$AGENT_DIR"
chmod 700 "$BASE" "$BIN_DIR" "$LOG_DIR"

KEYCHAIN_SERVICE="com.nakata.tunnel.$PROFILE"
KEY="${CONTROL_PLANE_API_KEY:-}"
if [[ -z "$KEY" ]]; then
  KEY="$(/usr/bin/security find-generic-password -a "$(/usr/bin/id -un)" -s "$KEYCHAIN_SERVICE" -w 2>/dev/null || true)"
fi
if [[ -z "$KEY" ]]; then
  [[ -t 0 ]] || { echo 'CONTROL_PLANE_API_KEY required on first install' >&2; exit 2; }
  printf 'OpenAI tunnel runtime API key: ' >&2
  IFS= read -r -s KEY
  printf '\n' >&2
fi
[[ "$KEY" == sk-* ]] || { echo 'Invalid OpenAI API key format' >&2; exit 2; }
/usr/bin/security add-generic-password -U -a "$(/usr/bin/id -un)" -s "$KEYCHAIN_SERVICE" -w "$KEY" >/dev/null

SAFE_PROFILE="$(printf '%s' "$PROFILE" | /usr/bin/tr -c 'A-Za-z0-9._-' '-')"
PEER_WRAPPER="$BIN_DIR/svelka-peer-mcp-$SAFE_PROFILE.sh"
TUNNEL_WRAPPER="$BIN_DIR/svelka-tunnel-$SAFE_PROFILE.sh"
PLIST="$AGENT_DIR/com.nakata.peer-tunnel.$SAFE_PROFILE.plist"

cat > "$PEER_WRAPPER" <<EOF
#!/bin/zsh
set -euo pipefail
export NAKATA_PEER_ROOT="$ROOT"
export NAKATA_PEER_ISOLATION=worktree
export NAKATA_PEER_AUTO=1
exec "$BUN_BIN" run "$ROOT/bin/nakata-peer-mcp.ts"
EOF
chmod 700 "$PEER_WRAPPER"

if ! CONTROL_PLANE_API_KEY="$KEY" "$TUNNEL_BIN" doctor --profile "$PROFILE" --explain >/dev/null 2>&1; then
  CONTROL_PLANE_API_KEY="$KEY" "$TUNNEL_BIN" init \
    --sample sample_mcp_stdio_local \
    --profile "$PROFILE" \
    --tunnel-id "$TUNNEL_ID" \
    --mcp-command "$PEER_WRAPPER"
fi
CONTROL_PLANE_API_KEY="$KEY" "$TUNNEL_BIN" doctor --profile "$PROFILE" --explain

cat > "$TUNNEL_WRAPPER" <<EOF
#!/bin/zsh
set -euo pipefail
KEY="\$(/usr/bin/security find-generic-password -a \"\$(/usr/bin/id -un)\" -s \"$KEYCHAIN_SERVICE\" -w)"
[[ -n "\$KEY" ]] || { echo 'Missing tunnel credential in Keychain' >&2; exit 78; }
export CONTROL_PLANE_API_KEY="\$KEY"
exec "$TUNNEL_BIN" run --profile "$PROFILE"
EOF
chmod 700 "$TUNNEL_WRAPPER"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.nakata.peer-tunnel.$SAFE_PROFILE</string>
<key>ProgramArguments</key><array><string>/bin/zsh</string><string>$TUNNEL_WRAPPER</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>$LOG_DIR/peer-tunnel-$SAFE_PROFILE.log</string>
<key>StandardErrorPath</key><string>$LOG_DIR/peer-tunnel-$SAFE_PROFILE.log</string>
</dict></plist>
EOF
chmod 600 "$PLIST"
/usr/bin/plutil -lint "$PLIST" >/dev/null

if [[ "$START" -eq 1 ]]; then
  /bin/launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
  /bin/launchctl bootstrap "gui/$(id -u)" "$PLIST"
  /bin/launchctl enable "gui/$(id -u)/com.nakata.peer-tunnel.$SAFE_PROFILE"
  /bin/launchctl kickstart -k "gui/$(id -u)/com.nakata.peer-tunnel.$SAFE_PROFILE"
fi

unset KEY CONTROL_PLANE_API_KEY
echo "Installed Nakata Secure MCP Tunnel profile=$PROFILE plist=$PLIST"
