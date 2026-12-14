#!/bin/bash
# Build a peer-local Nakata artifact: compile -> sign -> strict verify.
# Live publication is a separate, locked operation (deploy-nakata-live.sh).
# This prevents concurrent worktrees from clobbering the one shared live binary.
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

# Default artifacts have unique paths; explicit CI/staging outputs may be reused.
# A failed new attempt must not leave an older passing record publishable.
if [ -n "${NAKATA_BIN_OUT:-}" ]; then
  rm -f "$NAKATA_BIN_OUT.provenance.json"
fi

# Pre-build regression gate (regression güvencesi): every local build runs the
# full hermetic smoke battery + bun unit tests BEFORE it compiles, so a change
# that breaks an already-"PASS" behaviour cannot silently ship behind a rebuild.
# This closes the gap where "Verified · PASS" work shipped as a half build
# because tests were never bound to the build command.
# A failing battery aborts the build; the result is recorded in the artifact's
# provenance, which live deploy verifies. --strict remains a compatible no-op.
# Escape hatch for fast local iterations:  --skip-tests  (or NAKATA_BUILD_SKIP_TESTS=1)
# A skipped build is still usable locally but can never be published live.
SKIP_TESTS="0"
SOURCE_COMMIT="$(git rev-parse HEAD)"
# Provenance must describe the compiled CONTENT, not a commit id that peers keep
# moving while the ~3 minute battery runs. A concurrent commit that leaves the
# tracked tree identical does not change the bytes we compiled, so bind the
# artifact to the tree and to a clean worktree instead of to HEAD's identity.
SOURCE_TREE="$(git rev-parse HEAD^{tree})"
SOURCE_STATUS="$(git status --porcelain)"
SOURCE_CLEAN="$(test -z "$SOURCE_STATUS" && echo true || echo false)"
TESTS_PASSED="false"
for arg in "$@"; do
  case "$arg" in
    --skip-tests|--no-tests) SKIP_TESTS="1" ;;
    --strict) : ;;
  esac
done
[ "${NAKATA_BUILD_SKIP_TESTS:-0}" = "1" ] && SKIP_TESTS="1"
if [ "$SKIP_TESTS" = "1" ]; then
  echo "pre-build tests: SKIPPED (NAKATA_BUILD_SKIP_TESTS/--skip-tests)"
else
  echo "pre-build tests: running 'bun run test' (full regression battery)..."
  # The build may be invoked by the full verify command after this battery has
  # already run once. Reusing HOME/TMP makes stateful tests see artifacts from
  # the first pass. Keep the second pass complete, but give it fresh private
  # runtime state so repeated verification stays hermetic.
  # Strip the trailing slash: macOS sets TMPDIR with one (".../T/"), and
  # "${TMPDIR:-/tmp}/..." then produced a HOME containing "//". Two
  # environment-sensitive tests fail on a malformed HOME without the tree being
  # broken: update-workstate's guard joins HOME (join() collapses "//", so the
  # result no longer contains HOME) and the tui2 full-frame snapshot drops the
  # "~/Projects/..." row when the cwd cannot live under HOME. Verified
  # 2026-09-22 against a clean HEAD checkout: the same 9 tests fail with the
  # double-slash HOME and all 13 pass once it is normalized, so this is a
  # harness bug, not a regression signal.
  PRETEST_BASE="${TMPDIR:-/tmp}"
  PRETEST_BASE="${PRETEST_BASE%/}"
  PRETEST_ROOT="$(mktemp -d "$PRETEST_BASE/nakata-prebuild-test.XXXXXX")"
  PRETEST_HOME="$PRETEST_ROOT/home"
  PRETEST_TMP="$PRETEST_ROOT/tmp"
  mkdir -p "$PRETEST_HOME" "$PRETEST_TMP"
  chmod 700 "$PRETEST_ROOT" "$PRETEST_HOME" "$PRETEST_TMP"
  # The hermetic HOME has no wire binary, so wire suites (lifecycle smoke,
  # correlation e2e) failed here unless the worktree happened to sit next to
  # ~/Projects/wire. Resolve it against the REAL home now, in the same order
  # src/tools/wire.ts uses, and hand it down explicitly.
  # A stale binary at the first path silently shadows a working one: a Rust
  # build from before the `--json` contract made every wire listener die with
  # "unexpected argument '--json'" and loop on reconnect. Only accept a
  # candidate that advertises the flag the listener spawns with.
  if [ -z "${SVELKA_WIRE_BIN:-}" ]; then
    for _wire_candidate in \
      "$HOME/.nakata/wire/wire" \
      "$HOME/.svelka/wire/wire" \
      "$HOME/bin/wire" \
      "$HOME/Projects/wire/target/release/wire" \
      "$(cd "$(dirname "$0")/../.." && pwd)/wire/target/release/wire"; do
      # Durable delivery uses both listen --json and post. Older bundled Rust
      # binaries expose the former but not the latter; require the full contract.
      if [ -x "$_wire_candidate" ] \
        && "$_wire_candidate" listen --help 2>&1 | grep -q -- "--json" \
        && "$_wire_candidate" post --help >/dev/null 2>&1; then
        export SVELKA_WIRE_BIN="$_wire_candidate"
        break
      fi
    done
    unset _wire_candidate
  fi
  if [ -z "${NAKATA_EXECUTION_GUARD_BIN:-}" ] && [ -x "$HOME/bin/nakata-execution-guard" ]; then
    export NAKATA_EXECUTION_GUARD_BIN="$HOME/bin/nakata-execution-guard"
  fi
  # Keep the suite output: a bare exit code hides which suite failed and the
  # temp root is removed below, so the evidence would be gone.
  PRETEST_LOG="$HOME/.nakata/logs/prebuild-pretest.log"
  mkdir -p "$(dirname "$PRETEST_LOG")"
  PRETEST_STATUS=0
  # The gate must not inherit the operator's session prompt mode: a running TUI
  # exports SVELKA_LEAN=1, this script bridges it to NAKATA_LEAN, and the smoke
  # battery then assembles a lean prompt and fails its format assertions
  # (5 passed / 12 failed inside the gate, 17/17 from a clean shell).
  HOME="$PRETEST_HOME" TMPDIR="$PRETEST_TMP" \
    env -u NAKATA_LEAN -u SVELKA_LEAN -u NAKATA_SIMPLE -u SVELKA_SIMPLE \
        -u NAKATA_INSTRUCTION_BUDGET -u SVELKA_INSTRUCTION_BUDGET \
    bun run test >"$PRETEST_LOG" 2>&1 || PRETEST_STATUS=$?
  rm -rf "$PRETEST_ROOT"
  if [ "$PRETEST_STATUS" -ne 0 ]; then
    echo "pre-build tests FAILED — refusing to build. Full suite log: $PRETEST_LOG" >&2
    grep -E "✗" "$PRETEST_LOG" | head -5 >&2 || true
    echo "Fix, or use --skip-tests for a local-only artifact." >&2
    exit 1
  else
    echo "pre-build tests: PASS"
    TESTS_PASSED="true"
  fi
fi

# Build artifacts are peer-local by default. A normal build MUST NOT publish
# to the shared live entrypoint: many peers/worktrees compile concurrently on
# this machine and historically clobbered $HOME/bin/nakata.bin.
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
BUILD_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
BUILD_DIRTY="$(test -n "$(git status --porcelain 2>/dev/null)" && echo '-dirty' || echo '')"
BUILD_REV="${BUILD_COMMIT}${BUILD_DIRTY}"
SOURCE_ROOT="$(pwd)"
WORKTREE_ID="$(basename "$SOURCE_ROOT" | tr -cs 'A-Za-z0-9._-' '-')"
WORKTREE_ID="${WORKTREE_ID%-}"
ARTIFACT_ROOT="${NAKATA_ARTIFACT_ROOT:-$HOME/.nakata/bin/builds}"
BUILD_INSTANCE="$(date -u +%Y%m%dT%H%M%SZ)-$$"
OUT="${NAKATA_BIN_OUT:-$ARTIFACT_ROOT/$WORKTREE_ID/$BUILD_REV-$BUILD_INSTANCE/nakata.bin}"
TMP="$(mktemp /tmp/.nakata.bin.XXXXXX)"
trap 'rm -f "$TMP"' EXIT

bun build --compile --minify --bytecode --format=esm \
  --define "process.env.NAKATA_BUILD_TIME='${BUILD_TIME}'" \
  --define "process.env.NAKATA_BUILD_REV='${BUILD_REV}'" \
  --define "process.env.NAKATA_SOURCE_ROOT='${SOURCE_ROOT}'" \
  --outfile "$TMP" bin/nakata.ts
chmod +x "$TMP"
xattr -c "$TMP" 2>/dev/null || true

# A local development certificate can verify while the file still has its
# mktemp name, then fail trust validation after the atomic rename. This binary
# is distributed locally, so use a deterministic ad-hoc signature and verify
# both the staged and installed path instead of reporting a false cert success.
codesign -s - -f "$TMP"
SIGNER="ad-hoc"
codesign -v --strict "$TMP"
mkdir -p "$(dirname "$OUT")"
mv -f "$TMP" "$OUT"
codesign -v --strict "$OUT"

if [ "${NAKATA_BUILD_SKIP_GUARD:-0}" != "1" ] && [ -f "$SOURCE_ROOT/guard/go.mod" ] && command -v go >/dev/null 2>&1; then
  TMP_GUARD="$(mktemp /tmp/.nakata-guard.XXXXXX)"
  (cd "$SOURCE_ROOT/guard" && go build -o "$TMP_GUARD" ./cmd/nakata-execution-guard)
  chmod +x "$TMP_GUARD"
  xattr -c "$TMP_GUARD" 2>/dev/null || true
  codesign -s - -f "$TMP_GUARD"
  mv -f "$TMP_GUARD" "$(dirname "$OUT")/nakata-execution-guard"
fi

# Local provenance ties the signed bytes to the exact tested clean source.
# This is an accidental-mismatch guard, not a signature against a hostile host.
FINAL_TREE="$(git rev-parse HEAD^{tree})"
FINAL_STATUS="$(git status --porcelain)"
if [ "$FINAL_TREE" != "$SOURCE_TREE" ] || [ -n "$FINAL_STATUS" ] || [ -n "$SOURCE_STATUS" ]; then
  SOURCE_CLEAN="false"
fi
python3 - "$OUT" "$SOURCE_COMMIT" "$SOURCE_CLEAN" "$TESTS_PASSED" <<'PY'
import hashlib, json, os, sys, tempfile
artifact, commit, clean, tested = sys.argv[1:]
with open(artifact, 'rb') as f:
    hasher = hashlib.sha256()
    for chunk in iter(lambda: f.read(1024 * 1024), b''): hasher.update(chunk)
    digest = hasher.hexdigest()
metadata = {'version': 1, 'commit': commit, 'clean': clean == 'true',
            'tests_passed': tested == 'true', 'test_command': 'bun run test', 'sha256': digest}
fd, temp = tempfile.mkstemp(prefix='.provenance.', dir=os.path.dirname(os.path.abspath(artifact)))
try:
    with os.fdopen(fd, 'w') as f:
        json.dump(metadata, f)
        f.write('\n')
    os.replace(temp, artifact + '.provenance.json')
finally:
    if os.path.exists(temp): os.unlink(temp)
PY

# Build and publish are intentionally separate operations. The artifact above
# is immutable for this build instance and safe for the peer to execute directly.
# Live publication requires the explicit deploy script, which owns the shared
# deploy lock and atomically switches the canonical symlink.
echo "  artifact: $OUT"
if [ "${NAKATA_PUBLISH_LIVE:-0}" = "1" ]; then
  bash scripts/deploy-nakata-live.sh --artifact "$OUT"
fi

# Wire: svelka'nın peer mesajlaşma bağımlılığı. Nakata build edilince wire da
# derlenip ~/.nakata/wire/ altına yerleştirilir, böylece ayrı repo/derleme adımı
# gerekmez. Wire repo'su yoksa sessizce atlanır (wire opsiyonel bağımlılık).
echo "build OK (compiled, signed [$SIGNER], verified -> $OUT; live binary untouched)"
