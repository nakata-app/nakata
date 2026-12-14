// Compatibility bridge for the Svelka -> Nakata rename.
// New NAKATA_* names are authoritative; SVELKA_* remains a legacy fallback
// until the internal namespace migration is complete.
export function nakataEnv(
	suffix: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return env[`NAKATA_${suffix}`] ?? env[`SVELKA_${suffix}`];
}

export function setNakataEnv(
	suffix: string,
	value: string | undefined,
	env: NodeJS.ProcessEnv = process.env,
): void {
	const current = `NAKATA_${suffix}`;
	const legacy = `SVELKA_${suffix}`;
	if (value === undefined) {
		delete env[current];
		delete env[legacy];
		return;
	}
	env[current] = value;
	env[legacy] = value;
}

export function installNakataEnvAliases(env: NodeJS.ProcessEnv = process.env): void {
	for (const [key, value] of Object.entries(env)) {
		if (!key.startsWith("NAKATA_") || value === undefined) continue;
		const legacyKey = `SVELKA_${key.slice("NAKATA_".length)}`;
		env[legacyKey] = value;
	}
}
