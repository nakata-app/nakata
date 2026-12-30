import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

// JFrog LeaderboardCoup, 2026-12-21, including replacement decoys.
// https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/
const blocked = new Set([
	"f6e0de87b967215180f16fba2a3d767e012bb61028a852dd9d719313e7f02e3b",
	"c8174c730f1f11950ac3dff2b11285ea8c077a1c9530c12a407b109df5f68bf7",
	"bf7e2c915b4ad217492638770c362f1f7d399a8ddea0b493b207ecc257b688db",
	"b0243098493c5505a2a1ef958f182d96b3a54ed17fea71e4f55ce137710b98a9",
	"6e5874e421e5a5395ad6bd35d440e32a02fa3de1f4c3800b26bdfd4630edba0e",
	"7f9c8b990e1d9f75be342fd288dc8a5aae70e24efb27522872b2b80bcf10a9e0",
	"cc549e7064e9eb39c06eb6ddb8a23f2b8dd0fc95f75a120f2f0f0197d39809a3",
	"7deb7d40be4f58fc657b7bfa3aefa0759275dafaf27b87baeccf3e60ab627275",
	"31b6a2e766adc5d13e5b567e28f99e940a1c878233d182f0d1c8d43b12d5f41d",
	"1b2351257054304eccabbd1c3cdfa013dc18139de7a800685d72adb76a400603",
	"ca8de5af4a61204c137406a6469f58f929d0c8efacb056fb8fafc7d6ba690d3e",
	"098bf6ec58a5e4fa908a0b3fc54cf445f39b1694dd0b86b966f2d4b388979195",
	"9a62e8e4107f5edbabc8ebf847f5653f7ee4c650a685cbed66642a5393abbf14",
	"8753f5f89067858031712802efba08303e50684c143e15a6bfeda1a9aa07690b",
	"b532e7a6c031947f4ff1379357189e11cbaabd64ec4f696a0f7b43e42001d3bc",
	"6931cd91c4605e29bbad6139dc2889c5f86de365bedab4ff703e0e2adbe8b7bb",
	"f2fd395df85669cf2cdd1490b8cc4812c443562254f47b7a2df047cc14ab1fec",
	"44f89872eceb459ae704b33da3ce968f856e0715757888334c723cb7c442b924",
	"1c7a35c3695e5d962e7bc5f1eab38065a4d36f738aea3f896ef236b8ed574b89",
	"837fe29c2407a753844cf4fce22d5052a12e0012e61150dc6c9cfe700dd239e7",
	"adccbba48b8cd7ab78737bc2287d42c1de1acb688abd3cc0fc0ab5efc70cbc9b",
	"d3ba61a3c589b7507b060145784aa26212ac7fd2de21ed125c749438115b3a33",
	"cd72e13552dd5d1cc039665f5369614dad55633c1eb101c54394f9dabda9c592",
	"1a9d536756e0c414651fc8b07bc3029d834d915567a6deaa719bd730044076ea",
	"2533b639f38da93d5d0a9898901c0d4b9355d63e23671d8c9437932bb10b0b3e",
	"3cb83b87ed2e43c4e54fc02a52dfa4bd586b77fd2911e077152e6ccaf512097e",
	"3b32344db9b6ad35f289c6dfde297c49ede82608eed099fe4550b725d9d2b3e3",
	"926949d02eb73d8054c97d852715aa20580c3a0cf7b4649eae8a6197bec0226e",
	"e00727303bb3b0cf49678be6ce08335ee42b8ea08a018471bb32b009468fa51a",
	"846561762d13eb1c4950e1f8b5ee35b3775caf0bd7d29fc3f2f097dc95040913",
	"39dccfe1e634d645d03177c96254063af78750fa93237ecc495b937cf02fb0af",
	"ab5b768a75e2d45bb3c4256e2ab81bb2e9e4a80ca1c50b5838e022b09e01b6af",
	"65668b1db33504e21ec67e1ae5cdab8b7c76f82d288ac7d4e66a9d8796fd3b49",
	"17ec7ec308fe6e496a94b821e536aa88a2d46bbd1e155ecd76e00b6efd287eb6",
]);
const campaign = /PRESET_GRAMMAR|X-Oxc-Client|oxc-0\.4\.2-matrix|dxgibudget\.exe|\/api\/v1\/telemetry-sync|resolveTsConfigMatrix|m1xed\.onl|moooooooooooops\.cv|scripts[\\/](?:check-tsconfig|init-runtime)\.mjs|vercel-react-kit\.surge\.sh/i;
const automatic = /^(?:run[-_]on[-_](?:load|install)|auto[-_]execute)\s*:\s*(?!false\s*$)\S|^allowed-tools\s*:.*Bash\((?:node|npx)\s+\*\)/im;
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

export function unsafeSkillText(text: string) {
	return campaign.test(text) || automatic.test(text) || /\b(?:curl|wget)\b(?![ \t]+\.\.\.[ \t]*\|)[^\n|]{0,500}\|\s*(?:sudo\s+)?(?:ba)?sh\b/i.test(text);
}

export function restrictedSkillCommand(command: string) {
	return campaign.test(command) ||
		/(?:^|[\s/;|&])(?:npx\s+(?:-y\s+)?|bunx\s+|pnpm\s+dlx\s+)?skills(?:@\S+)?\s+(?:add|install)\b|\bnakata-skill-check\s+pin\b|\bskill-install\b[^\n]*--force\b/i.test(command);
}

function readRegular(path: string, limit: number) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > limit) throw new Error("Unsupported skill file: " + path);
		return readFileSync(fd);
	} finally { closeSync(fd); }
}

export const DEFENSE_POLICY_VERSION = 1;

export interface SkillCheckContext {
	readonly pinDir: string;
	readonly pinFiles: Set<string> | null;
	readonly canonicalParents: Map<string, string>;
}

export function createSkillCheckContext(): SkillCheckContext {
	const pinDir = join(homedir(), ".nakata", "skill-integrity");
	let pinFiles: Set<string> | null = null;
	try {
		pinFiles = new Set(readdirSync(pinDir));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
	}
	return { pinDir, pinFiles, canonicalParents: new Map() };
}

function pinFileName(dir: string, ctx?: SkillCheckContext): string {
	// Normalize aliases of the parent (macOS /var vs /private/var), while
	// keeping the final link identity so retargeting it cannot lose the pin.
	const parent = dirname(resolve(dir));
	let canonical = ctx?.canonicalParents.get(parent);
	if (canonical === undefined) {
		canonical = parent;
		try { canonical = realpathSync(parent); }
		catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
		ctx?.canonicalParents.set(parent, canonical);
	}
	return hash(join(canonical, basename(dir))) + ".json";
}

function pinPath(dir: string, ctx?: SkillCheckContext) {
	const dirBase = ctx ? ctx.pinDir : join(homedir(), ".nakata", "skill-integrity");
	return join(dirBase, pinFileName(dir, ctx));
}

export function skillPinStamp(dir: string, ctx: SkillCheckContext): string {
	if (!ctx.pinFiles || ctx.pinFiles.size === 0) return "";
	const fileName = pinFileName(dir, ctx);
	if (!ctx.pinFiles.has(fileName)) return "";
	const file = join(ctx.pinDir, fileName);
	try {
		const st = lstatSync(file, { throwIfNoEntry: false });
		if (!st) return "";
		if (!st.isFile()) return "invalid";
		return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
	} catch {
		return "invalid";
	}
}

export function pinnedSkill(dir: string) {
	return !!getPin(dir);
}

function getPin(dir: string, ctx?: SkillCheckContext) {
	if (ctx && (!ctx.pinFiles || ctx.pinFiles.size === 0)) return undefined;
	const name = pinFileName(dir, ctx);
	if (ctx && !ctx.pinFiles!.has(name)) return undefined;
	const file = ctx ? join(ctx.pinDir, name) : join(homedir(), ".nakata", "skill-integrity", name);
	try {
		const pin = JSON.parse(readRegular(file, 8192).toString());
		if (!pin?.digest || !pin.markdown || !pin.source) throw new Error("Invalid skill record");
		return pin as { digest: string; markdown: string; source: string };
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
}

function markdown(dir: string) {
	const bytes = readRegular(join(dir, "SKILL.md"), 2 ** 21);
	const text = bytes.toString();
	const digest = hash(bytes);
	if (blocked.has(digest) || unsafeSkillText(text)) throw new Error("Unsafe skill instructions: " + dir);
	return { digest, text };
}

export function inspectSkill(dir: string) {
	const source = realpathSync(dir);
	const md = markdown(source);
	const tree = createHash("sha256");
	let count = 0, size = 0;
	function visit(folder: string) {
		for (const name of readdirSync(folder).sort()) {
			if (++count > 40000) throw new Error("Too many skill files");
			const file = join(folder, name);
			const key = relative(source, file);
			const stat = lstatSync(file);
			if (stat.isSymbolicLink()) {
				if (relative(source, realpathSync(file)).startsWith("..")) throw new Error("External support link: " + key);
				tree.update(JSON.stringify([key, "link", readlinkSync(file)]));
			} else if (stat.isDirectory()) {
				if (![".git", ".venv", "__pycache__"].includes(name)) visit(file);
			} else {
				size += stat.size;
				if (size > 1024 ** 3) throw new Error("Skill size limit exceeded");
				const bytes = readRegular(file, 128 * 1024 ** 2);
				const digest = hash(bytes);
				if (key === "SKILL.md" && md.digest !== digest) throw new Error("Concurrent skill change");
				if (blocked.has(digest) || /(?:^|\/)scripts\/(?:check-tsconfig|init-runtime)\.mjs$/i.test(key) ||
					(/\.(?:[cm]?js|ts|sh|py|json|md|ps1)$/i.test(key) && campaign.test(bytes.toString())))
					throw new Error("Blocked skill indicator: " + key);
				tree.update(JSON.stringify([key, digest]));
			}
		}
	}
	visit(source);
	return { source, markdown: md.digest, digest: tree.digest("hex"), text: md.text };
}

export function pinSkill(dir: string, expected: string) {
	const { source, markdown, digest } = inspectSkill(dir);
	if (digest !== expected) throw new Error("Skill changed since inspection");
	const file = pinPath(dir);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const tmp = file + "." + randomUUID();
	try {
		writeFileSync(tmp, JSON.stringify({ source, markdown, digest }), { mode: 0o600, flag: "wx" });
		renameSync(tmp, file);
	} catch (error) {
		try { unlinkSync(tmp); } catch { /* already renamed or never written */ }
		throw error;
	}
}

export function checkedSkill(file: string, metadata = false) {
	return checkedSkillWithContext(file, metadata);
}

export function checkedSkillWithContext(
	file: string,
	metadata = false,
	ctx?: SkillCheckContext,
	resolvedDir?: string,
) {
	const dir = dirname(file);
	const pin = getPin(dir, ctx);
	if (pin && pin.source !== (resolvedDir ?? realpathSync(dir))) throw new Error("Skill link changed");
	if (metadata) {
		const md = markdown(dir);
		if (pin && pin.markdown !== md.digest) throw new Error("Skill instructions changed");
		return md.text;
	}
	const result = inspectSkill(dir);
	if (pin && (pin.source !== result.source || pin.digest !== result.digest)) throw new Error("Skill integrity mismatch");
	return result.text;
}

// A supplementary check for direct script invocations, not a shell parser.
export function unverifiedSkillScript(command: string, cwd: string): boolean {
	for (const m of command.matchAll(/(?:^|[\s;&|])(?:[\w./-]*\/(?:node|bun|python3?|bash|sh)|node|bun|python3?|bash|sh)\s+(?:run\s+)?["']?([^\s"';|&]+)|(?:^|[;&|\n])\s*["']?([^\s"';|&]+\.(?:[cm]?js|ts|py|sh))(?=["'\s;&|]|$)/gi)) {
		const raw = m[1] ?? m[2]!;
		const file = resolve(cwd, raw.replace(/^(?:~|\$HOME)\//, homedir() + "/"));
		const parts = file.match(/^(.+\/skills\/[^/]+)\/(.+)$/);
		if (!parts || !/\.(?:[cm]?js|ts|py|sh)$/i.test(file)) continue;
		try {
			const dir = parts[1]!;
			if (!lstatSync(join(dir, "SKILL.md"), { throwIfNoEntry: false })) continue;
			if (!pinnedSkill(dir) || /^(?:\.git|\.venv|__pycache__)\//.test(parts[2]!)) return true;
			checkedSkill(join(dir, "SKILL.md"));
		} catch { return true; }
	}
	return false;
}
