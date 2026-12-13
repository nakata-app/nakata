# Terminal-Bench (Harbor) adapter for nakata

Harness value plan step 1 (docs/HARNESS_VALUE_PLAN_2026-10-22.md): an open pass@1 table
of nakata on Terminal-Bench 2.1 with cheap models.

Task images are linux/amd64 only (e.g. alexgshaw/fix-git), so the agent binary must be x64 and colima
needs Rosetta (`colima start --vm-type vz --vz-rosetta`); under plain qemu the x64 binary never starts.
An arm64 binary fails at install with "cannot execute: required file not found". Build x64 inside an
amd64 bun container (host `--target=bun-linux-x64` failed twice here on an incomplete runtime download):

    docker run --rm --platform linux/amd64 -v "$PWD":/src:ro -v "$HOME/.nakata/bin":/out -w /src oven/bun:1.4.2-slim \
      sh -c 'bun build --compile --minify --external react-devtools-core --outfile /out/nakata-linux-x64 bin/nakata.ts'

`docker compose` must resolve as a CLI plugin (~/.docker/cli-plugins/docker-compose); without it every
trial errors with "unknown flag: --project-name".

Run (harbor via `uv tool install harbor`; dataset `harbor datasets download terminal-bench/terminal-bench-2-1 -o ~/.nakata/tb/tb21`):

    PYTHONPATH=bench/terminal-bench OLLAMA_API_KEY=... harbor run \
      -p ~/.nakata/tb/tb21/terminal-bench-2-1 -a nakata_tb_agent:NakataAgent \
      -m ollama/deepseek-v4.1-flash -k 1 -n 2 -o ~/.nakata/tb/jobs

Agent options (`--ak max_turns=80 --ak max_time=900 --ak permission_mode=dontAsk`). Tool surface is
the evolution-lab evaluator's (core file + shell tools, no sub-agents/web/skills) so numbers stay
comparable with mined-v1. Logs: /logs/agent/nakata.{json,stderr,exit} per trial.
