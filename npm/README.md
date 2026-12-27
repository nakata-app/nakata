# Nakata

**An open-source terminal coding agent (Apache-2.0).**

You type what you want in plain language. It can:

- investigate codebases with parallel read-only workers, edit files, and run tests
- build full websites and workflows from a short description
- connect to MCP servers, hooks, skills, and local or cloud models

Bring your own AI key (OpenRouter, DeepSeek, Anthropic, OpenAI, Gemini, Ollama, ...).
Completely free and open source under Apache-2.0 — no subscription,
no trial expiration, no email gate, and no hidden telemetry.

## Install

```bash
npm install -g nakata-cli
```

Coming from the old `svelka-cli` package? Run `npm uninstall -g svelka-cli` first.

Works on macOS, Linux, and Windows (64-bit).

## Start in 2 steps

**Option A — Nakata Go ($10/month, no API key needed):**

Subscribe at [nakata.app/pricing](https://nakata.app/pricing) for hosted **DeepSeek V4.1 Flash** (1M context, sticky KV-cache, ~1B cached tokens/month), then run:

```bash
nakata
/login go
```

Check your 5h / weekly / monthly usage anytime with `/login usage`.

**Option B — Bring Your Own Key (free forever, Apache-2.0):**

```bash
export OPENROUTER_API_KEY=sk-or-...
# or DEEPSEEK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / OLLAMA_BASE_URL
nakata
```

## Source Code & Issues

- Repository: https://github.com/nakata-app/nakata
- Issues & Releases: https://github.com/nakata-app/nakata/releases

## License

Apache License 2.0. See `LICENSE` for full terms.
