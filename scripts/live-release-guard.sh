#!/bin/bash
# Refuse to publish a build whose source commit no ref holds.
# A detached worktree can be ahead of live and pass every other check, yet the
# commit lives only in that directory: no branch, no tag, no remote. Fixes that
# landed on the named branches then never reach live, and every following build
# resurrects the old behaviour (2026-11-04: the `-r` startup-picker guard was in
# release/live-merge, live shipped from a ref-less tree without it, twice).
# NAKATA_DEPLOY_ALLOW_NONREMOTE does not relax this check.
# Deliberate one-off publish from a throwaway tree: NAKATA_DEPLOY_ALLOW_DETACHED=1.
#
# Refuse to publish a build that does not contain the release that is live now.
# A clean tree, a green battery and the remote-head check cannot notice a stale
# branch: a worktree forked weeks behind main passes all of them (the remote
# comparison via NAKATA_DEPLOY_ALLOW_NONREMOTE) and silently rolls live back.
# NAKATA_DEPLOY_ALLOW_NONREMOTE does not relax this check.
# Run from the source checkout. Exit 0 = safe, 48 = refused.
# Deliberate rollback: NAKATA_DEPLOY_ALLOW_DOWNGRADE=1.
# Test: node --test scripts/live-release-guard.test.mjs
set -euo pipefail

[ "${NAKATA_DEPLOY_ALLOW_DOWNGRADE:-0}" != "1" ] || exit 0

CURRENT="$HOME/.nakata/releases/current.json"
[ -f "$CURRENT" ] || exit 0
LIVE="$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1])).get("rev") or "")' "$CURRENT" 2>/dev/null || true)"
case "$LIVE" in "" | unknown) exit 0 ;; esac

HEAD_REV="$(git rev-parse HEAD)"
HEAD_SHORT="$(git rev-parse --short HEAD)"

# Full rev, not the abbreviation: an 8-character id can be ambiguous in a repo
# this size, and `for-each-ref --contains` would then match the wrong commit and
# let a ref-less tree through.
if [ "${NAKATA_DEPLOY_ALLOW_DETACHED:-0}" != "1" ] && [ -z "$(git for-each-ref --contains "$HEAD_REV" --format='%(refname)' 2>/dev/null | head -1)" ]; then
  echo "deploy:live refused: no branch or tag contains $HEAD_SHORT, so publishing it would put a commit that exists only in this worktree on live and later builds would not contain it (check out a named branch, or NAKATA_DEPLOY_ALLOW_DETACHED=1 for a deliberate one-off)" >&2
  exit 49
fi

if ! git cat-file -e "${LIVE}^{commit}" 2>/dev/null; then
  echo "deploy:live refused: live release $LIVE is not in this repository, so $HEAD_SHORT cannot be shown to contain it (NAKATA_DEPLOY_ALLOW_DOWNGRADE=1 for a deliberate replacement)" >&2
  exit 48
fi
if ! git merge-base --is-ancestor "$LIVE" HEAD; then
  echo "deploy:live refused: $HEAD_SHORT does not contain live release $LIVE; publishing it would roll live back (NAKATA_DEPLOY_ALLOW_DOWNGRADE=1 for a deliberate rollback)" >&2
  exit 48
fi
