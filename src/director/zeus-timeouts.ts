export const DEFAULT_ZEUS_WORKER_TIMEOUT_MS = 600_000;
export const DEFAULT_ZEUS_DISPATCH_TIMEOUT_MS = 1_800_000;

const PROFILE_TIMEOUT_MULTIPLIER: Record<string, number> = {
	editor: 3, tester: 2, linter: 2, verifier: 2,
};

export function zeusWorkerTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.SVELKA_ZEUS_WORKER_TIMEOUT_MS?.trim();
	if (raw && Number.isFinite(Number(raw)) && Number(raw) >= 5_000) return Math.floor(Number(raw));
	return DEFAULT_ZEUS_WORKER_TIMEOUT_MS;
}

export function zeusProfileTimeoutMs(profileName: string, env: NodeJS.ProcessEnv = process.env): number {
	return zeusWorkerTimeoutMs(env) * (PROFILE_TIMEOUT_MULTIPLIER[profileName] ?? 1);
}

export function zeusDispatchTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env.SVELKA_ZEUS_DISPATCH_TIMEOUT_MS?.trim();
	if (raw && Number.isFinite(Number(raw)) && Number(raw) >= 50) return Math.floor(Number(raw));
	return DEFAULT_ZEUS_DISPATCH_TIMEOUT_MS;
}
