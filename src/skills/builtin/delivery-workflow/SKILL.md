---
name: delivery-workflow
description: Execute an evidence-driven spec, plan, TDD, review, and verification workflow for complex, multi-file, risky, or behavior-changing code tasks. Use automatically for substantial features, bug fixes, refactors, migrations, or cross-component changes where regressions matter. Do not use for simple edits, read-only questions, status checks, routine formatting, or work already covered by a more specific workflow.
---

# Delivery Workflow

Own the workflow. Do not ask the user to invoke `/plan`, `/test`, another skill,
or the next phase. Ask only when missing authority or information would materially
change the result.

## 1. Define the outcome

- Restate the requested behavior as a verifiable outcome.
- List success criteria and the smallest ordered task list.
- Identify constraints, existing user changes, and irreversible operations.
- Keep scope to the requested outcome.

## 2. Establish current behavior

- Inspect the relevant implementation, tests, configuration, and recent diff.
- Reproduce bugs before changing code when reproduction is possible.
- Explicitly ask: **What is the code doing that it should not be doing?**
- Trace redundant work, hidden side effects, unintended network or disk activity,
  duplicate loops, and code running at the wrong time.
- Form one evidence-backed root-cause hypothesis before fixing a bug.

## 3. Deliver with RED-GREEN-REFACTOR

1. Write the smallest test that expresses the missing or broken behavior.
2. Run it and confirm it fails for the expected reason.
3. Implement the minimum change that makes it pass.
4. Run the focused test and confirm it passes.
5. Refactor only the changed area while keeping tests green.

For configuration or documentation-only work where an automated failing test is
not meaningful, define a deterministic before/after check instead.

## 4. Review the actual diff

- Check correctness, security, permissions, compatibility, and failure paths.
- Check that no unrelated code, formatting, or user-owned change was altered.
- Remove placeholders, debug output, speculative abstractions, and dead code
  introduced by the change.
- Do not expand scope during review.

## 5. Verify and report

- Run focused tests, then the proportionate broader suite and static checks.
- Independently read the resulting file, process, state, commit, or deployment.
- Compare the final state with every success criterion.
- Report only observed facts. State any untested behavior or remaining blocker.
- Do not claim completion from a command exit code alone.

Do not delegate by default. Use parallel agents only when the user requests them
or the task has genuinely independent workstreams and the active instructions
permit delegation.
