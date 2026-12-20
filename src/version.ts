// Single source of truth for the svelka version. A require("../package.json")
// does not survive `bun build --compile` reliably (the path resolves to a file
// that isn't bundled), so the version lives here as a constant. The package
// manifests (package.json + npm/package.json, incl. its svelka-* native deps)
// are kept in sync by scripts/sync-version.ts: bump this constant, then run
// `bun run scripts/sync-version.ts --write`. test-all runs it in --check mode,
// so any future drift fails the suite instead of shipping silently.
export const SVELKA_VERSION = "0.1.41";
