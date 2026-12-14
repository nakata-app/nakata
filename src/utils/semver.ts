// Semver comparison and range matching helpers.
// Uses Bun's native Zig implementation (`Bun.semver`) in production, with a
// lightweight zero-dependency pure-TypeScript fallback for off-Bun runtimes.

interface ParsedSemver {
	major: number;
	minor: number;
	patch: number;
	prerelease: Array<number | string>;
}

const SEMVER_RE =
	/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(raw: string): ParsedSemver | null {
	const m = SEMVER_RE.exec(raw.trim());
	if (!m) return null;
	const prerelease = m[4]
		? m[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
		: [];
	return {
		major: Number(m[1]),
		minor: m[2] !== undefined ? Number(m[2]) : 0,
		patch: m[3] !== undefined ? Number(m[3]) : 0,
		prerelease,
	};
}

export function compareSemverFallback(a: string, b: string): -1 | 0 | 1 {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (!pa || !pb) {
		if (a === b) return 0;
		return a > b ? 1 : -1;
	}
	if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
	if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
	if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
	const aPre = pa.prerelease;
	const bPre = pb.prerelease;
	if (aPre.length === 0 && bPre.length === 0) return 0;
	if (aPre.length === 0) return 1;
	if (bPre.length === 0) return -1;
	const len = Math.max(aPre.length, bPre.length);
	for (let i = 0; i < len; i++) {
		if (i >= aPre.length) return -1;
		if (i >= bPre.length) return 1;
		const ai = aPre[i]!;
		const bi = bPre[i]!;
		if (ai === bi) continue;
		const aNum = typeof ai === "number";
		const bNum = typeof bi === "number";
		if (aNum && bNum) return ai > bi ? 1 : -1;
		if (aNum !== bNum) return aNum ? -1 : 1;
		return String(ai) > String(bi) ? 1 : -1;
	}
	return 0;
}

function matchSingleComparator(version: ParsedSemver, versionStr: string, comp: string): boolean {
	const token = comp.trim();
	if (!token || token === "*" || token.toLowerCase() === "x") return true;

	// Caret range: ^1.2.3
	if (token.startsWith("^")) {
		const base = parseSemver(token.slice(1));
		if (!base) return false;
		if (compareSemverFallback(versionStr, token.slice(1)) < 0) return false;
		const upper =
			base.major > 0
				? `${base.major + 1}.0.0`
				: base.minor > 0
					? `0.${base.minor + 1}.0`
					: `0.0.${base.patch + 1}`;
		return compareSemverFallback(versionStr, upper) < 0;
	}

	// Tilde range: ~1.2.3
	if (token.startsWith("~")) {
		const raw = token.slice(1).trim();
		const m = SEMVER_RE.exec(raw);
		if (!m) return false;
		if (compareSemverFallback(versionStr, raw) < 0) return false;
		const major = Number(m[1]);
		const upper =
			m[2] !== undefined ? `${major}.${Number(m[2]) + 1}.0` : `${major + 1}.0.0`;
		return compareSemverFallback(versionStr, upper) < 0;
	}

	// Explicit comparison operators
	const opMatch = /^(>=|<=|>|<|=)\s*(.+)$/.exec(token);
	if (opMatch) {
		const cmp = compareSemverFallback(versionStr, opMatch[2]!);
		switch (opMatch[1]) {
			case ">=":
				return cmp >= 0;
			case "<=":
				return cmp <= 0;
			case ">":
				return cmp > 0;
			case "<":
				return cmp < 0;
			case "=":
				return cmp === 0;
		}
	}

	// Wildcard ranges: 1.x, 1.2.x, 1.*, 1.2.*
	const parts = token.replace(/^v/, "").split(".");
	if (parts.some((p) => p === "x" || p === "X" || p === "*")) {
		const isWild = (p: string | undefined) => !p || p === "x" || p === "X" || p === "*";
		if (!isWild(parts[0]) && version.major !== Number(parts[0])) return false;
		if (!isWild(parts[1]) && version.minor !== Number(parts[1])) return false;
		if (!isWild(parts[2]) && version.patch !== Number(parts[2])) return false;
		return true;
	}

	return compareSemverFallback(versionStr, token) === 0;
}

export function satisfiesSemverFallback(version: string, range: string): boolean {
	const parsed = parseSemver(version);
	if (!parsed) return false;
	return range
		.split("||")
		.some((branch) =>
			branch
				.trim()
				.split(/\s+/)
				.filter(Boolean)
				.every((comp) => matchSingleComparator(parsed, version, comp)),
		);
}

export function gt(a: string, b: string): boolean {
	return order(a, b) === 1;
}

export function gte(a: string, b: string): boolean {
	return order(a, b) >= 0;
}

export function lt(a: string, b: string): boolean {
	return order(a, b) === -1;
}

export function lte(a: string, b: string): boolean {
	return order(a, b) <= 0;
}

export function satisfies(version: string, range: string): boolean {
	if (typeof Bun !== "undefined") return Bun.semver.satisfies(version, range);
	return satisfiesSemverFallback(version, range);
}

export function order(a: string, b: string): -1 | 0 | 1 {
	if (typeof Bun !== "undefined") return Bun.semver.order(a, b);
	return compareSemverFallback(a, b);
}
