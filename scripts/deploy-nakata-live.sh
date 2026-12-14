#!/bin/bash
# Explicit live deployment for the one shared Nakata entrypoint.
# Normal builds never call this unless NAKATA_PUBLISH_LIVE=1 is set explicitly.
set -euo pipefail

# Backward-compatible environment bridge for pre-rename automation.
while IFS='=' read -r _legacy_key _; do
  case "$_legacy_key" in
    SVELKA_*)
      _suffix="${_legacy_key#SVELKA_}"
      _new_key="NAKATA_${_suffix}"
      if [ -z "${!_new_key+x}" ]; then
        export "${_new_key}=${!_legacy_key}"
      fi
      ;;
  esac
done < <(env)
unset _legacy_key _suffix _new_key

migrate_nakata_home() {
  local primary="$HOME/.nakata"
  local legacy="$HOME/.svelka"
  if [ ! -e "$primary" ] && [ ! -L "$primary" ] && [ -d "$legacy" ] && [ ! -L "$legacy" ]; then
    mv "$legacy" "$primary"
    if ! ln -s ".nakata" "$legacy"; then
      mv "$primary" "$legacy"
      echo "Nakata storage migration failed: could not create ~/.svelka compatibility alias" >&2
      return 1
    fi
  elif [ -d "$primary" ] && [ ! -e "$legacy" ] && [ ! -L "$legacy" ]; then
    ln -s ".nakata" "$legacy" || true
  elif [ -d "$primary" ] && [ -d "$legacy" ] && [ ! -L "$legacy" ]; then
    echo "Nakata storage migration refused: both ~/.nakata and ~/.svelka are independent directories" >&2
    return 1
  fi
  mkdir -p "$primary"
}

migrate_nakata_home

ARTIFACT=""
BUILD_ARGS=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --artifact=*) ARTIFACT="${1#--artifact=}"; shift ;;
    --artifact)
      [ "$#" -ge 2 ] || { echo "deploy:live: --artifact requires a path" >&2; exit 40; }
      ARTIFACT="$2"; shift 2 ;;
    --strict) BUILD_ARGS+=("$1"); shift ;;
    # Live publication never skips the regression battery: an untested binary
    # must not become the shared entrypoint. Peer-local builds may still skip.
    --skip-tests|--no-tests) echo "deploy:live refuses skipped tests" >&2; exit 40 ;;
    *) echo "deploy:live: unknown argument: $1" >&2; exit 40 ;;
  esac
done
if [ "${NAKATA_BUILD_SKIP_TESTS:-0}" = "1" ]; then
  echo "deploy:live refuses NAKATA_BUILD_SKIP_TESTS=1" >&2
  exit 40
fi

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
cd "$ROOT"
DEPLOY_COMMIT="$(git rev-parse HEAD)"
# A dirty tree is always refused: the provenance check below cannot tie the
# bytes to a commit otherwise. NAKATA_DEPLOY_ALLOW_NONREMOTE only relaxes the
# remote-head comparison, never the clean-source requirement.
DEPLOY_STATUS="$(git status --porcelain=v1)"
if [ -n "$DEPLOY_STATUS" ]; then
  echo "deploy:live refused: worktree is dirty" >&2
  exit 41
fi

check_remote_head() {
  [ "${NAKATA_DEPLOY_ALLOW_NONREMOTE:-0}" != "1" ] || return 0
  git fetch origin main >/dev/null
  LOCAL_HEAD="$(git rev-parse HEAD)"
  REMOTE_HEAD="$(git rev-parse origin/main)"
  if [ "$LOCAL_HEAD" != "$REMOTE_HEAD" ]; then
    echo "deploy:live refused: HEAD $LOCAL_HEAD != origin/main $REMOTE_HEAD" >&2
    exit 42
  fi
}
check_remote_head
# A clean tree, a green battery and the remote head cannot notice a stale
# branch; refuse any build that would roll the live release back.
bash "$ROOT/scripts/live-release-guard.sh"

LOCK_ROOT="$HOME/.nakata/locks"
LOCK_DIR="$LOCK_ROOT/live-deploy.lock"
mkdir -p "$LOCK_ROOT"
chmod 700 "$HOME/.nakata" "$LOCK_ROOT" 2>/dev/null || true
if [ -L "$LOCK_DIR" ]; then
  echo "deploy:live refused: lock path is a symlink" >&2
  exit 43
fi
acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "$LOCK_DIR/pid"
    return 0
  fi
  # mkdir and the pid write are separate operations. Missing/unreadable pid
  # never proves the owner dead; concurrent stale recovery can steal a new
  # owner's lock too. Recovery therefore requires an explicit operator check.
  echo "deploy:live busy: existing lock requires owner/recovery check: $LOCK_DIR" >&2
  return 1
}
acquire_lock || exit 44
cleanup() {
  rm -rf "$LOCK_DIR"
}
trap cleanup EXIT INT TERM

if [ -z "$ARTIFACT" ]; then
  STAGE="$HOME/.nakata/deploy-staging/$(date -u +%Y%m%dT%H%M%SZ)-$$/nakata.bin"
  mkdir -p "$(dirname "$STAGE")"
  # NAKATA_PUBLISH_LIVE=0 on purpose: with it inherited as 1, build-nakata.sh
  # would call this script again with --artifact, and that nested deploy hits
  # the lock this one already holds (exit 44 after a fully green battery).
  # Clean env for deterministic test battery (SVELKA_LEAN/NAKATA_LEAN inherited
  # from operator shell breaks lean-path tests). Unset before build.
  unset SVELKA_LEAN NAKATA_LEAN
  if [ "${#BUILD_ARGS[@]}" -gt 0 ]; then
    NAKATA_BIN_OUT="$STAGE" NAKATA_BUILD_WIRE=0 NAKATA_PUBLISH_LIVE=0 \
      bash scripts/build-nakata.sh "${BUILD_ARGS[@]}"
  else
    NAKATA_BIN_OUT="$STAGE" NAKATA_BUILD_WIRE=0 NAKATA_PUBLISH_LIVE=0 \
      bash scripts/build-nakata.sh
  fi
  ARTIFACT="$STAGE"
fi

if [ ! -f "$ARTIFACT" ]; then
  echo "deploy:live refused: artifact not found: $ARTIFACT" >&2
  exit 45
fi
codesign -v --strict "$ARTIFACT"

REV="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
RELEASE_DIR="$HOME/.nakata/releases/${REV}-${STAMP}-$$"
RELEASE_BIN="$RELEASE_DIR/nakata.bin"
mkdir -p "$RELEASE_DIR"
TMP_RELEASE="$RELEASE_DIR/.nakata.bin.tmp"
cp -f "$ARTIFACT" "$TMP_RELEASE"
chmod +x "$TMP_RELEASE"
xattr -c "$TMP_RELEASE" 2>/dev/null || true
codesign -v --strict "$TMP_RELEASE"
# Validate the COPIED bytes, not an earlier read of a mutable input path.
python3 - "$ARTIFACT.provenance.json" "$TMP_RELEASE" "$DEPLOY_COMMIT" <<'PY'
import hashlib, json, sys
try:
    with open(sys.argv[1]) as f: provenance = json.load(f)
    with open(sys.argv[2], 'rb') as f:
        hasher = hashlib.sha256()
        for chunk in iter(lambda: f.read(1024 * 1024), b''): hasher.update(chunk)
        digest = hasher.hexdigest()
    if not (provenance.get('version') == 1 and provenance.get('commit') == sys.argv[3]
            and provenance.get('clean') is True and provenance.get('tests_passed') is True
            and provenance.get('test_command') == 'bun run test' and provenance.get('sha256') == digest):
        raise ValueError('artifact does not match tested clean source and bytes')
except (OSError, ValueError, TypeError, AttributeError) as error:
    print('deploy:live refused: invalid build provenance: ' + str(error), file=sys.stderr)
    sys.exit(46)
PY
# A build can outlive another peer's push. Re-fetch while holding the deploy
# lock immediately before publication, rather than trusting the entry check.
check_remote_head
# Fetch may overlap checkout edits; revalidate the source after it returns.
FINAL_COMMIT="$(git rev-parse HEAD)"
FINAL_STATUS="$(git status --porcelain=v1)"
if [ "$FINAL_COMMIT" != "$DEPLOY_COMMIT" ] || [ -n "$FINAL_STATUS" ]; then
  echo "deploy:live refused: source changed during deployment" >&2
  exit 47
fi
# Live may have moved during the build (another publish or a manual rollback).
bash "$ROOT/scripts/live-release-guard.sh"
mv -f "$TMP_RELEASE" "$RELEASE_BIN"

GUARD_SIBLING="$(dirname "$ARTIFACT")/nakata-execution-guard"
if [ -x "$GUARD_SIBLING" ]; then
  mkdir -p "$(dirname "$RELEASE_BIN")" "$HOME/bin"
  TMP_GUARD_REL="$(mktemp "$(dirname "$RELEASE_BIN")/.nakata-guard.XXXXXX")"
  cp "$GUARD_SIBLING" "$TMP_GUARD_REL"
  chmod +x "$TMP_GUARD_REL"
  codesign -s - -f "$TMP_GUARD_REL" 2>/dev/null || true
  mv -f "$TMP_GUARD_REL" "$(dirname "$RELEASE_BIN")/nakata-execution-guard"
  TMP_GUARD_LIVE="$(mktemp "$HOME/bin/.nakata-execution-guard.XXXXXX")"
  cp "$GUARD_SIBLING" "$TMP_GUARD_LIVE"
  chmod +x "$TMP_GUARD_LIVE"
  codesign -s - -f "$TMP_GUARD_LIVE" 2>/dev/null || true
  mv -f "$TMP_GUARD_LIVE" "$HOME/bin/nakata-execution-guard"
fi

CANONICAL="$HOME/bin/nakata.bin"
mkdir -p "$HOME/bin"
TMP_LINK="$HOME/bin/.nakata.bin.link.$$"
rm -f "$TMP_LINK"
ln -s "$RELEASE_BIN" "$TMP_LINK"
python3 - "$TMP_LINK" "$CANONICAL" <<'PY'
import os, sys
os.replace(sys.argv[1], sys.argv[2])
PY

LEGACY_CANONICAL="$HOME/bin/svelka.bin"
rm -f "$LEGACY_CANONICAL"
ln -s "$CANONICAL" "$LEGACY_CANONICAL"

link_entrypoint() {
  local link="$1"
  [ "$link" = "$CANONICAL" ] && return 0
  mkdir -p "$(dirname "$link")" 2>/dev/null || true
  rm -f "$link"
  ln -s "$CANONICAL" "$link"
}
link_entrypoint "$HOME/bin/nakata"
link_entrypoint "$HOME/.local/bin/nakata"
link_entrypoint "$HOME/bin/svelka"
link_entrypoint "$HOME/.local/bin/svelka"
link_entrypoint "$HOME/.local/lib/node_modules/svelka-cli/node_modules/svelka-darwin-arm64/svelka"

mkdir -p "$HOME/.nakata/releases"
python3 - "$HOME/.nakata/releases/current.json" "$REV" "$ROOT" "$RELEASE_BIN" "$ARTIFACT" <<'PY'
import json, os, sys, tempfile
path, rev, root, release_bin, artifact = sys.argv[1:]
data = {
    "rev": rev,
    "source_root": root,
    "release_bin": release_bin,
    "artifact": artifact,
}
fd, tmp = tempfile.mkstemp(prefix=".current.", dir=os.path.dirname(path), text=True)
try:
    with os.fdopen(fd, "w") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)
finally:
    if os.path.exists(tmp):
        os.unlink(tmp)
PY

# Old releases/staging dirs piled up (~70 MB per deploy each) until the disk
# filled. Prune after the new release is live; never fail a finished deploy.
# NAKATA_DEPLOY_PRUNE=0 opts out; see scripts/nakata-prune-releases.sh.
if [ "${NAKATA_DEPLOY_PRUNE:-1}" != "0" ]; then
  bash "$ROOT/scripts/nakata-prune-releases.sh" || echo "deploy:live: prune failed (non-fatal)" >&2
fi

echo "deploy:live OK"
echo "  canonical: $CANONICAL -> $RELEASE_BIN"
echo "  source:    $ROOT@$REV"
