---
name: conventional-commit
description: Write a Conventional Commits message from the currently staged changes.
---

# Conventional Commit

When invoked, produce a single Conventional Commits message for the staged changes.

Steps:
1. Run `git diff --cached --stat` and `git diff --cached` to see exactly what changed.
2. Choose the correct type: feat, fix, docs, refactor, test, chore, perf, build, ci.
3. Write the subject line `type(scope): summary`, imperative mood, no trailing
   period, and keep it at most 72 characters.
4. If the change is non-trivial, add a body that explains the WHY, not the what.
5. Output ONLY the commit message. No preamble, no code fences, no commentary.
