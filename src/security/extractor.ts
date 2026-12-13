// Security scanner, source code route & auth extractor.
// Reads a project directory and extracts API routes, auth patterns,
// and framework type. Output feeds Hermes scope + hint generation.

import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
} from "node:fs";
import { join, relative } from "node:path";

export interface RouteInfo {
	method: string;
	path: string;
	file: string;
	authHint?: string;
}

export interface ExtractResult {
	framework: string;
	routes: RouteInfo[];
	authPatterns: string[];
	vulnHints: string[];
	baseUrl?: string;
	devPort?: number;
}

export const MAX_FILE_BYTES = 100_000;
export const MAX_FILES = 200;
export const MAX_ROUTES = 500;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;

function isRealDirectory(dir: string): boolean {
	try {
		const stat = lstatSync(dir);
		return !stat.isSymbolicLink() && stat.isDirectory();
	} catch {
		return false;
	}
}

export function readFileSafe(p: string): string {
	let fd: number | undefined;
	try {
		const stat = lstatSync(p);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_FILE_BYTES) {
			return "";
		}
		const openFlags =
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(p, openFlags);
		const fstat = fstatSync(fd);
		if (!fstat.isFile() || fstat.size > MAX_FILE_BYTES) {
			return "";
		}
		const chunks: Buffer[] = [];
		const scratch = Buffer.allocUnsafe(8192);
		let total = 0;
		for (
			let bytesRead = readSync(fd, scratch, 0, scratch.length, null);
			bytesRead > 0;
			bytesRead = readSync(fd, scratch, 0, scratch.length, null)
		) {
			total += bytesRead;
			if (total > MAX_FILE_BYTES) return "";
			chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
		}
		return Buffer.concat(chunks, total).toString("utf8");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore close errors */
			}
		}
	}
}

// Directories a source/route/auth scan never lives in. node_modules alone was
// not enough: a Python .venv / site-packages tree holds hundreds of thousands
// of .py files that match no `exts` here, so the match cap (`max`) never trips
// and the SYNCHRONOUS walk kept the main thread busy for an hour, freezing the
// TUI (root cause of the "svelka donuyor / 137" reports: /security run from a
// dir that has a .venv). Prune the big language caches/venvs up front.
const WALK_SKIP_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	".wrangler",
	".next",
	"build",
	"out",
	".venv",
	"venv",
	"__pycache__",
	"site-packages",
	".tox",
	".mypy_cache",
	".pytest_cache",
	".ruff_cache",
	".cache",
	"target",
	"vendor",
	".gradle",
	".terraform",
	"Pods",
	".svelka",
	".bun",
]);
// Hard ceiling on directories descended, independent of `max` (which only caps
// MATCHES). A pathological tree that yields zero matches can no longer spin the
// walk unbounded.
const WALK_MAX_DIRS = 20_000;

function walk(dir: string, exts: string[], max: number): string[] {
	if (!isRealDirectory(dir)) return [];
	const out: string[] = [];
	let visited = 0;
	function recurse(d: string): void {
		if (out.length >= max || visited >= WALK_MAX_DIRS) return;
		visited++;
		let entries: string[];
		try {
			entries = readdirSync(d);
		} catch {
			return;
		}
		for (const e of entries) {
			if (WALK_SKIP_DIRS.has(e)) continue;
			const full = join(d, e);
			try {
				const s = lstatSync(full);
				if (s.isSymbolicLink()) continue;
				if (s.isDirectory()) recurse(full);
				else if (s.isFile() && exts.some((x) => e.endsWith(x))) out.push(full);
			} catch {
				/* ignore unreadable or vanished entries */
			}
			if (out.length >= max || visited >= WALK_MAX_DIRS) return;
		}
	}
	recurse(dir);
	return out;
}

function detectFramework(dir: string): { framework: string; devPort: number } {
	const pkg = join(dir, "package.json");
	const raw = readFileSafe(pkg);
	if (raw) {
		if (raw.includes('"wrangler"') || raw.includes("wrangler dev")) {
			return { framework: "cloudflare-worker", devPort: 8787 };
		}
		if (raw.includes('"next"')) return { framework: "nextjs", devPort: 3000 };
		if (raw.includes('"fastify"')) return { framework: "fastify", devPort: 3000 };
		if (raw.includes('"express"')) return { framework: "express", devPort: 3000 };
		if (raw.includes('"hono"')) return { framework: "hono", devPort: 8787 };
	}
	return { framework: "unknown", devPort: 3000 };
}

// ── Route extractors ──────────────────────────────────────────────────────────

const HONO_ROUTE_RE =
	/app\.(get|post|put|delete|patch|all)\s*\(\s*(?:'([^']+)'|"([^"]+)"|`([^`]+)`)/g;
const EXPRESS_ROUTE_RE =
	/(?:router|app)\.(get|post|put|delete|patch)\s*\(\s*(?:'([^']+)'|"([^"]+)"|`([^`]+)`)/g;
const NEXTJS_ROUTE_RE = /export\s+(?:async\s+)?function\s+(GET|POST|PUT|DELETE|PATCH)\b/g;
// Vanilla CF Worker / fetch handler: path === '/foo' or path.startsWith('/foo')
const CF_PATH_EQ_RE = /path\s*===\s*(?:'(\/[^']*)'|"(\/[^"]*)"|`(\/[^`]*)`)/g;
const CF_PATH_SW_RE = /path\.startsWith\s*\(\s*(?:'(\/[^']*)'|"(\/[^"]*)"|`(\/[^`]*)`)/g;

function extractHonoRoutes(content: string, file: string): RouteInfo[] {
	const routes: RouteInfo[] = [];
	let m: RegExpExecArray | null;
	HONO_ROUTE_RE.lastIndex = 0;
	while ((m = HONO_ROUTE_RE.exec(content)) !== null) {
		const path = m[2] ?? m[3] ?? m[4];
		if (path !== undefined) {
			routes.push({ method: m[1]!.toUpperCase(), path, file });
		}
	}
	return routes;
}

function extractCFWorkerRoutes(content: string, file: string): RouteInfo[] {
	const routes: RouteInfo[] = [];
	const seen = new Set<string>();
	let m: RegExpExecArray | null;
	CF_PATH_EQ_RE.lastIndex = 0;
	while ((m = CF_PATH_EQ_RE.exec(content)) !== null) {
		const path = m[1] ?? m[2] ?? m[3];
		if (path !== undefined && !seen.has(path)) {
			seen.add(path);
			routes.push({ method: "GET", path, file });
		}
	}
	CF_PATH_SW_RE.lastIndex = 0;
	while ((m = CF_PATH_SW_RE.exec(content)) !== null) {
		const rawPath = m[1] ?? m[2] ?? m[3];
		if (rawPath !== undefined) {
			const p = `${rawPath}*`;
			if (!seen.has(p)) {
				seen.add(p);
				routes.push({ method: "GET", path: p, file });
			}
		}
	}
	return routes;
}

function extractExpressRoutes(content: string, file: string): RouteInfo[] {
	const routes: RouteInfo[] = [];
	let m: RegExpExecArray | null;
	EXPRESS_ROUTE_RE.lastIndex = 0;
	while ((m = EXPRESS_ROUTE_RE.exec(content)) !== null) {
		const path = m[2] ?? m[3] ?? m[4];
		if (path !== undefined) {
			routes.push({ method: m[1]!.toUpperCase(), path, file });
		}
	}
	return routes;
}

function extractNextjsRoutes(content: string, file: string, dir: string): RouteInfo[] {
	const routes: RouteInfo[] = [];
	// Derive path from file location (pages/api/foo.ts → /api/foo)
	const rel = relative(dir, file).replace(/\\/g, "/");
	const pathMatch = rel.match(/(?:^|\/)(?:pages|app)\/(api\/.+?)(?:\/route)?(?:\.tsx?|\.jsx?)$/);
	const routePath = pathMatch ? `/${pathMatch[1]}` : file;
	let m: RegExpExecArray | null;
	NEXTJS_ROUTE_RE.lastIndex = 0;
	while ((m = NEXTJS_ROUTE_RE.exec(content)) !== null) {
		routes.push({ method: m[1]!, path: routePath, file });
	}
	return routes;
}

// ── Auth pattern detection ────────────────────────────────────────────────────

const AUTH_PATTERNS = [
	{ re: /jwt\.sign|jsonwebtoken/i, label: "jwt" },
	{ re: /session\s*\[|req\.session|cookie-session/i, label: "session-cookie" },
	{ re: /Bearer\s+token|Authorization.*Bearer/i, label: "bearer-token" },
	{ re: /\.verify\s*\(|verifyToken|checkAuth/i, label: "token-verify" },
	{ re: /bcrypt|argon2|scrypt/i, label: "password-hash" },
	{ re: /CORS|cors\(/i, label: "cors" },
	{ re: /csrf|xsrf/i, label: "csrf" },
	{ re: /sql|knex|prisma|drizzle/i, label: "database" },
];

function detectAuthPatterns(contents: readonly string[]): string[] {
	const found = new Set<string>();
	for (const c of contents) {
		for (const { re, label } of AUTH_PATTERNS) {
			if (re.test(c)) found.add(label);
		}
	}
	return [...found];
}

// ── Vuln hint derivation ──────────────────────────────────────────────────────

function deriveVulnHints(
	authPatterns: string[],
	routes: RouteInfo[],
	framework: string,
): string[] {
	const hints = new Set<string>(["xss", "idor"]);
	if (authPatterns.includes("jwt")) hints.add("jwt-none-alg");
	if (authPatterns.includes("session-cookie")) hints.add("session-fixation");
	if (authPatterns.includes("bearer-token")) hints.add("ssrf");
	if (authPatterns.includes("database")) {
		hints.add("sqli");
		hints.add("nosqli");
	}
	if (authPatterns.includes("cors")) hints.add("cors-misconfiguration");
	if (authPatterns.includes("csrf")) hints.add("csrf");
	if (framework === "cloudflare-worker" || framework === "hono") hints.add("ssrf");
	const hasFileRoute = routes.some((r) => /file|upload|path|dir/i.test(r.path));
	if (hasFileRoute) hints.add("lfi");
	return [...hints];
}

// ── Main export ───────────────────────────────────────────────────────────────

export function extractProject(dir: string): ExtractResult {
	if (!isRealDirectory(dir)) {
		return {
			framework: "unknown",
			routes: [],
			authPatterns: [],
			vulnHints: [],
			devPort: 3000,
		};
	}

	const { framework, devPort } = detectFramework(dir);
	const files = walk(dir, [".ts", ".tsx", ".js", ".jsx", ".mjs"], MAX_FILES);

	const routes: RouteInfo[] = [];
	const fileContents: string[] = [];
	for (const f of files) {
		const content = readFileSafe(f);
		if (!content) continue;
		fileContents.push(content);
		if (framework === "hono" || framework === "cloudflare-worker") {
			routes.push(...extractHonoRoutes(content, f));
			routes.push(...extractCFWorkerRoutes(content, f));
		} else if (framework === "express" || framework === "fastify") {
			routes.push(...extractExpressRoutes(content, f));
		} else if (framework === "nextjs") {
			const rel = relative(dir, f).replace(/\\/g, "/");
			if (/(?:^|\/)(?:pages|app)\/api\//.test(rel)) {
				routes.push(...extractNextjsRoutes(content, f, dir));
			}
		} else {
			// Unknown: try both
			routes.push(...extractHonoRoutes(content, f));
			routes.push(...extractExpressRoutes(content, f));
		}
	}

	// Sanitize, deduplicate (by method+path), and cap routes
	const seen = new Set<string>();
	const uniqueRoutes: RouteInfo[] = [];
	for (const r of routes) {
		if (!r.path || CONTROL_CHAR_RE.test(r.path)) continue;
		const key = `${r.method}:${r.path}`;
		if (seen.has(key)) continue;
		seen.add(key);
		uniqueRoutes.push(r);
		if (uniqueRoutes.length >= MAX_ROUTES) break;
	}

	const authPatterns = detectAuthPatterns(fileContents);
	const vulnHints = deriveVulnHints(authPatterns, uniqueRoutes, framework);

	return { framework, routes: uniqueRoutes, authPatterns, vulnHints, devPort };
}
