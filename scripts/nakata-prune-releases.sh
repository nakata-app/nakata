#!/bin/bash
# Prune old Nakata release and staging directories left behind by deploy:live.
#
# Every deploy writes ~70 MB to ~/.nakata/deploy-staging and another ~70 MB to
# ~/.nakata/releases and nothing removed them, which filled the disk. This keeps
# what a rollback or a running session can still need and drops the rest.
#
# Kept (releases): the live release (current.json), the canonical symlink
#   target, any release a running process holds open, and the newest
#   NAKATA_KEEP_RELEASES (default 6, minimum 2) by modification time.
# Kept (staging): the newest NAKATA_KEEP_STAGING (default 2).
# Only directories whose names match the exact layout deploy writes are ever
# removed. NAKATA_PRUNE_DRY_RUN=1 prints what would go and deletes nothing.
set -euo pipefail

NAKATA_DIR="${NAKATA_HOME:-$HOME/.nakata}"
CANONICAL="${NAKATA_CANONICAL_BIN:-$HOME/bin/nakata.bin}"
KEEP_RELEASES="${NAKATA_KEEP_RELEASES:-6}"
KEEP_STAGING="${NAKATA_KEEP_STAGING:-2}"
DRY_RUN="${NAKATA_PRUNE_DRY_RUN:-0}"
RELEASES="$NAKATA_DIR/releases"
STAGING="$NAKATA_DIR/deploy-staging"

case "$KEEP_RELEASES" in ''|*[!0-9]*) echo "prune: NAKATA_KEEP_RELEASES must be a number" >&2; exit 2 ;; esac
case "$KEEP_STAGING" in ''|*[!0-9]*) echo "prune: NAKATA_KEEP_STAGING must be a number" >&2; exit 2 ;; esac
[ "$KEEP_RELEASES" -ge 2 ] || KEEP_RELEASES=2

protected=""
protect() { [ -n "$1" ] && protected="$protected"$'\n'"$1"; return 0; }

if [ -f "$RELEASES/current.json" ]; then
  protect "$(python3 - "$RELEASES/current.json" <<'PY'
import json, os, sys
try:
    print(os.path.dirname(json.load(open(sys.argv[1]))["release_bin"]))
except Exception:
    pass
PY
)"
fi
if [ -L "$CANONICAL" ]; then
  protect "$(dirname "$(readlink "$CANONICAL")")"
fi
if [ -d "$RELEASES" ] && command -v lsof >/dev/null 2>&1; then
  # Scope to $RELEASES (+D) and disable name/port resolution (-nP) so lsof
  # never stalls scanning unrelated sockets or cloud mounts across the host.
  while IFS= read -r held; do
    protect "$held"
  done < <(lsof -nP -F n +D "$RELEASES" 2>/dev/null \
    | awk -v p="$RELEASES/" 'substr($0, 1, 1) == "n" && index(substr($0, 2), p) == 1 {
        rest = substr($0, length(p) + 2)
        sub(/\/.*/, "", rest)
        if (rest != "") print p rest
      }' \
    | sort -u)
fi

removed=0
remove_dir() {
  local dir="$1"
  if [ "$DRY_RUN" = "1" ]; then
    echo "prune: would remove $dir"
  else
    rm -rf "$dir"
    echo "prune: removed $dir"
  fi
  removed=$((removed + 1))
}

# $1 = parent dir, $2 = name regex, $3 = how many newest to keep
prune_dir() {
  local parent="$1" pattern="$2" keep="$3" kept=0 dir name
  [ -d "$parent" ] || return 0
  while IFS= read -r dir; do
    dir="${dir%/}"
    name="$(basename "$dir")"
    [[ "$name" =~ $pattern ]] || continue
    if [ "$kept" -lt "$keep" ]; then kept=$((kept + 1)); continue; fi
    if printf '%s\n' "$protected" | grep -qxF "$dir"; then continue; fi
    remove_dir "$dir"
  done < <(ls -dt "$parent"/*/ 2>/dev/null)
}

prune_dir "$RELEASES" '^[0-9a-f]+-[0-9]{8}T[0-9]{6}Z-[0-9]+$' "$KEEP_RELEASES"
prune_dir "$STAGING" '^[0-9]{8}T[0-9]{6}Z-[0-9]+$' "$KEEP_STAGING"
echo "prune: $removed director$([ "$removed" = 1 ] && echo y || echo ies) $([ "$DRY_RUN" = 1 ] && echo "would be " )removed"
