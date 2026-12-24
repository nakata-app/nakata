---
name: verify
description: Verify Nakata CLI changes locally through real terminal interactions, request capture and installation checks.
---
## Launch
Run `.agents/skills/verify-nakata/drive all` from the Nakata repository. Each case owns a temporary home. Terminal cases use a private PTY and a local HTTP stand-in on a random loopback port. Wait for a captured request and rendered reply before counting a journey as successful.

## Doctor
Run `.agents/skills/verify-nakata/drive doctor` to check the selected binary, integrity record and offline dependencies. Each terminal case forks its own CLI process and only connects to its own server. No existing process or account is needed.

## Drive
Use `.agents/skills/verify-nakata/drive context`, `.agents/skills/verify-nakata/drive panel` or `.agents/skills/verify-nakata/drive install` for a single case. Read features/README.md. The all mode also tests the current source. If a change falls outside these checks, run a relevant test and describe the coverage gap.

## Evidence
Open the created directory under ~/.nakata/evals/results/verify-nakata and inspect each log. Require the scope update, independent restriction, intact draft, correct report and rejection of changed content. Report the binary version and any failure. The local HTTP stand-in proves request construction and terminal behavior. It cannot measure a remote model's compliance.

## Cleanup
The drivers own teardown of their child PID, server and temporary home. Keep the logs. Never terminate another Nakata process.
