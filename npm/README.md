# Nakata

**An open-source terminal coding agent (Apache-2.0).**

You type what you want in plain language. It can:

- investigate codebases with parallel read-only workers, edit files, and run tests
- build full websites and workflows from a short description
- connect to MCP servers, hooks, skills, and local or cloud models

Bring your own AI key (OpenRouter, DeepSeek, Anthropic, OpenAI, Gemini, Ollama, ...).
Local coding is completely free and open source under Apache-2.0 — no subscription,
no trial expiration, and no hidden telemetry.

Optional managed cloud credits and hosted gateway access are available at https://nakata.app/pricing.

## Install

```bash
npm install -g nakata-cli
```

Coming from the old `svelka-cli` package? Run `npm uninstall -g svelka-cli` first.

Works on macOS, Linux, and Windows (64-bit).

## Start in 2 steps

```bash
export OPENROUTER_API_KEY=sk-or-...
# or DEEPSEEK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / ...
nakata
```

## Source Code & Issues

- Repository: https://github.com/nakata-app/nakata
- Issues & Releases: https://github.com/nakata-app/nakata/releases

## License

Apache License 2.0. See `LICENSE` for full terms.
