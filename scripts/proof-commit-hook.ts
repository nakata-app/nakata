#!/usr/bin/env bun
// Git's post-commit hook has no authenticated Svelka turn identity. It used to
// mint receipts from a global model fallback, which could attribute a parallel
// session's commit to the wrong model. Commit receipts are now created only by
// the paired PreToolUse/PostToolUse proof runner, so this legacy shim is
// deliberately inert.
