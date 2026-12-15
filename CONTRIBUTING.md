# Contributing to Nakata CLI

Thank you for helping improve Nakata CLI!

## Prerequisites

- [Bun](https://bun.sh) (`1.4.4`, matching `packageManager` in `package.json`)
- Optional: Go (if modifying the `guard/` execution sandbox)

## Local Setup

```bash
bun install --frozen-lockfile
bun run bin/nakata.ts --help
```

## Verification Before Opening a PR

Run the hermetic checks locally:

```bash
bun run typecheck
bun run lint
bun run test
```

If you change packaging or version manifests (`src/version.ts`, `package.json`, `npm/package.json`), run:

```bash
bun run scripts/sync-version.ts --check
bun run test:build-isolation
```

## Pull Request Guidelines

- Keep PRs focused on one clear bug fix, feature, or documentation improvement.
- Add or update tests under `src/` or `scripts/` when changing runtime behavior.
- Never commit API keys, tokens, `.env` files, or personal local paths (`/Users/...`, `/home/...`). Run `gitleaks detect --source . --redact` if installed.
- By contributing, you agree that your contributions will be licensed under [Apache-2.0](LICENSE).
