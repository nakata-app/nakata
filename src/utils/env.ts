// Shim for the ink fork. ink reads terminal-detection env vars off `env`
// (e.g. env.KITTY_WINDOW_ID, env.ConEmuANSI, env.NODE_ENV) and uses isEnvTruthy
// for boolean flags. Svelka has no parsed env layer, so `env` is process.env.
export const env: NodeJS.ProcessEnv = process.env;

export function isEnvTruthy(value: string | undefined): boolean {
	if (!value) return false;
	const v = value.trim().toLowerCase();
	return v === "1" || v === "true" || v === "yes" || v === "on";
}
