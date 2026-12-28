# cli-harness: svelka vs claude vs opencode vs codex vs hermes

Goal: a numeric answer to **which CLI uses its model best**.

What is measured:

| axis | source |
|-------|--------|
| **quality** | case `expect` (substring or `/regex/`) |
| **speed** | wall-clock ms |
| **cost** | CLI-native `cost_usd` + token counts |

The comparison uses **your machine's default (or env-overridden) models**.
This is not a pure "same weights" test; it compares the **CLI + model +
harness** package.

## CLIs

| id | command | cost |
|----|--------|------|
| `svelka` | `svelka -p … --model tencent/hy3:free --output-format json …` | usage tokens; free hy3 usually has no cost. `is_error` fails. Note: bare `hy3` → hunyuan (HUNYUAN_API_KEY) |
| `claude` | `claude -p … --output-format json --permission-mode dontAsk` | `total_cost_usd` |
| `opencode` | `opencode run --format json -m …` + `opencode export` | `info.cost` (usually 0 on free models) |
| `codex` | `codex exec --json --ephemeral` | usually **n/a** (tokens present; subscription) |
| `hermes` | `hermes --oneshot …` | structured provider; one-shot stdout does not report tokens/cost |

Default: `svelka,claude,opencode,codex`.

Model override:

```bash
export CLI_HARNESS_SVELKA_MODEL=tencent/hy3:free   # default in harness
export CLI_HARNESS_OPENCODE_MODEL=opencode/big-pickle
export CLI_HARNESS_CODEX_MODEL=gpt-5.6-sol
export CLI_HARNESS_CLAUDE_MODEL=sonnet
export CLI_HARNESS_HERMES_MODEL=openrouter/deepseek/deepseek-chat-v3.1
export CLI_HARNESS_HERMES_PROVIDER=openrouter
export CLI_HARNESS_OPENCODE_BIN="$HOME/.opencode/bin/opencode"
```

## Usage

```bash
cd ~/Projects/nakata

# compare 4 CLIs
bun scripts/cli-harness.ts --cases scripts/cli-harness/cases/compare.jsonl

# without svelka
bun scripts/cli-harness.ts --cases scripts/cli-harness/cases/compare.jsonl --clis claude,opencode,codex

# including Hermes
bun scripts/cli-harness.ts --cases scripts/cli-harness/cases/compare.jsonl --clis svelka,opencode,hermes

# parallel CLIs per case (default 1 = sequential)
bun scripts/cli-harness.ts --cases scripts/cli-harness/cases/compare.jsonl --concurrency 4

# only some cases
bun scripts/cli-harness.ts --cases scripts/cli-harness/cases/compare.jsonl --only ping,arith

# dry-run
bun scripts/cli-harness.ts --cases scripts/cli-harness/cases/compare.jsonl --dry-run
```

## Output

```
cli-harness-results/<timestamp>/
  summary.md
  summary.json
  <case>/
    prompt.txt
    expect.txt
    svelka.stdout.txt  svelka.meta.json
    claude.*
    opencode.*
    codex.*
```

## Limitations

- Apples-to-oranges: each CLI uses a different default model.
- If svelka's provider has no balance/key (`402` / `401`) every case fails;
  that is a setup issue, not a harness bug.
- Codex cost is usually not in USD; look at tokens + time.
- OpenCode free-model `cost=0` can be genuinely 0; "cheap" ≠ "capable".
- Mini Q&A measures quality; extend the case set for agent (edit/test) tasks.

## Svelka slowness / tokens

Old default: every run connected ALL MCP servers (mnemonics ~107 tools +
playwright + …) → ~65k input, cache 0.

Now:
- Servers with `"lazy": true` in `.mcp.json` are **not connected at session start**.
- The model opens them via `EnableMcp` when needed; the tool schema arrives on
  the next turn.
- `SVELKA_MCP_LAZY=1` → everything lazy; `=0` → everything eager (old behavior).

### Why is cache 0?

| path | what happens |
|-----|-----------|
| Anthropic provider | `cache_control: ephemeral` is set; cache hit/read is reported |
| OpenAI-compatible (OpenRouter `tencent/hy3:free`) | only `prompt_cache_hit_tokens` in the response is read; **no cache_control on the request side** |
| Free OpenRouter hy3 | usually has **no** prompt cache / does not report it → `cacheHit: 0` |
| Harness case | every case is a **new process** → cold start; no multi-turn session cache |

So "no caching" is usually because the **provider/model does not support it**
(especially free hy3); svelka does not disable it on purpose. For a cached
comparison use the Anthropic path or a paid model with cache support.

## Clean comparison (`clean.ts`)

Same model for every CLI, isolated home/config, fresh workspace per run,
auto-approved tools, hidden verify, hard timeout:

```bash
OPENROUTER_API_KEY=… bun scripts/cli-harness/clean.ts \
  --cases scripts/cli-harness/cases/clean.jsonl \
  --model deepseek/deepseek-v4.1-flash-1214 \
  --concurrency 3 --timeout-ms 240000
```

Supported CLIs: `nakata` (installed binary, `--model orcache/<model>`),
`claude` (Anthropic endpoint → OpenRouter `/api/v1/messages`),
`codex` (`responses` wire API → OpenRouter `/api/v1`),
`opencode` (`openrouter/<model>`), `gemini` (Vertex endpoint → local
`gemini-openrouter-shim.ts` → OpenRouter chat completions). Results go to
`cli-harness-results/clean-<timestamp>/summary.{md,json}`.

`clean.ts` removes per-run temp dirs on success; pass `--keep-workdirs` to keep
them for debugging. `clean.jsonl` fails a run if a hidden `verify` exits non-zero,
the answer misses `expect`, or test files present after setup were tampered with.
