import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { dockerUnavailableReason, dockerWrap } from "./docker.ts";
import { resolveSandbox, type SandboxSettings } from "./index.ts";
import {
	seatbeltProfile,
	seatbeltUnavailableReason,
	seatbeltWrap,
} from "./seatbelt.ts";

const CWD = "/workspace/project with space";
const SCRIPT = "printf '%s' 'hello world'";
const LIVE_SEATBELT = seatbeltUnavailableReason() === null;

function profileWithTemp(path: string): string {
	const previous = process.env.TMPDIR;
	try {
		process.env.TMPDIR = path;
		return seatbeltProfile(CWD, false);
	} finally {
		if (previous === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previous;
	}
}

describe("Seatbelt profile", () => {
	test("limits writes to cwd and approved roots", () => {
		const profile = seatbeltProfile(CWD, false);
		expect(profile).toContain("(deny file-write*)");
		expect(profile).toContain(`(subpath "${CWD}")`);
		expect(profile).toContain('(subpath "/private/tmp")');
		expect(profile).not.toContain('(subpath "/private/var/folders")');
		expect(profile).not.toContain('(subpath "/var/folders")');
	});

	test("denies network by default", () => {
		expect(seatbeltProfile(CWD, false)).toContain("(deny network*)");
	});

	test("omits the network deny when explicitly allowed", () => {
		expect(seatbeltProfile(CWD, true)).not.toContain("(deny network*)");
	});

	test("retains the sandbox-exec argv contract", () => {
		const wrapped = seatbeltWrap(SCRIPT, CWD, false);
		expect(wrapped).toEqual({
			file: "/usr/bin/sandbox-exec",
			args: ["-p", seatbeltProfile(CWD, false), "/bin/bash", "-c", SCRIPT],
		});
		expect(seatbeltWrap(SCRIPT, CWD, true).args[1]).not.toContain(
			"(deny network*)",
		);
	});

	test("escapes quotes and backslashes in ordinary directory names", () => {
		const cwd = '/workspace/quoted"directory\\path';
		const profile = seatbeltProfile(cwd, false);
		expect(profile).toContain(
			'(subpath "/workspace/quoted\\"directory\\\\path")',
		);
		expect(profile).not.toContain(`(subpath "${cwd}")`);
	});

	const invalidPaths = [
		["empty", ""],
		["relative", "relative/work"],
		["newline", "/workspace/first\nsecond"],
		["carriage return", "/workspace/first\rsecond"],
		["NUL", "/workspace/first\0second"],
		["other control character", "/workspace/first\tsecond"],
	];
	for (const [description, path] of invalidPaths) {
		test(`rejects working directory with ${description}`, () => {
			expect(() => seatbeltProfile(path, false)).toThrow(
				/Seatbelt working directory/,
			);
			expect(() => seatbeltWrap(SCRIPT, path, false)).toThrow(
				/Seatbelt working directory/,
			);
		});
	}

	test("validates the resolved path of a working-directory symlink", () => {
		const root = mkdtempSync("/tmp/nakata-seatbelt-cwd-");
		try {
			const target = join(root, "directory\nname");
			const link = join(root, "directory");
			mkdirSync(target);
			symlinkSync(target, link);
			expect(() => seatbeltProfile(link, false)).toThrow(
				"Seatbelt path contains control characters",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	for (const path of [
		"/",
		"/Users/victim",
		"/private/var/folders",
		"/var/folders",
	]) {
		test(`does not grant ${path} selected via TMPDIR`, () => {
			const profile = profileWithTemp(path);
			expect(profile).not.toContain(`(subpath "${path}")`);
			expect(profile).not.toContain('(subpath "/private/var/folders")');
			expect(profile).toContain('(subpath "/private/tmp")');
		});
	}

	test("ignores an existing temp candidate whose canonical path is outside the allowlist", () => {
		const root = mkdtempSync("/tmp/nakata-seatbelt-temp-");
		try {
			// Use an OS directory guaranteed outside /tmp and DARWIN_USER_TEMP even
			// under hermetic test harnesses that place HOME inside /var/folders/.../T/.
			const outside = realpathSync("/usr");
			const link = join(root, "directory");
			symlinkSync(outside, link);
			const profile = profileWithTemp(link);
			expect(profile).not.toContain(`(subpath "${outside}")`);
			expect(profile).not.toContain(`(subpath "${link}")`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("grants an existing standard temporary subdirectory", () => {
		const root = mkdtempSync("/tmp/nakata-seatbelt-approved-");
		try {
			expect(profileWithTemp(root)).toContain(
				`(subpath "${realpathSync(root)}")`,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test.skipIf(process.platform !== "darwin")(
		"grants the Darwin per-user temp directory without granting its parent",
		() => {
			const info = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
				timeout: 3_000,
				encoding: "utf8",
			});
			expect(info.status).toBe(0);
			const userTemp = realpathSync(info.stdout.trim());
			const profile = profileWithTemp(userTemp);
			expect(profile).toContain(`(subpath "${userTemp}")`);
			expect(profile).not.toContain('(subpath "/private/var/folders")');
			expect(profile).not.toContain(`(subpath "${join(userTemp, "..")}")`);
		},
	);
});

describe("Docker wrapper", () => {
	test("retains capability, privilege, process, network, and mount restrictions", () => {
		const { file, args } = dockerWrap(SCRIPT, CWD, false);
		expect(file.endsWith("docker")).toBe(true);
		expect(args).toEqual([
			"run",
			"--rm",
			"-i",
			"--cap-drop",
			"ALL",
			"--security-opt",
			"no-new-privileges:true",
			"--pids-limit",
			"256",
			...(typeof process.getuid === "function" &&
			typeof process.getgid === "function"
				? ["--user", `${process.getuid()}:${process.getgid()}`]
				: []),
			"-v",
			`${CWD}:${CWD}`,
			"-w",
			CWD,
			"--network",
			"none",
			"node:20-slim",
			"/bin/bash",
			"-c",
			SCRIPT,
		]);
	});

	test("honors the explicit network opt-in", () => {
		expect(dockerWrap(SCRIPT, CWD, true).args).not.toContain("--network");
	});

	for (const image of [
		"alpine",
		"org/tool__suite:Edge-2",
		"registry.example:5000/team/alpine:3.20",
		`registry.example/team/alpine:3.20@sha256:${"ab".repeat(32)}`,
	]) {
		test(`accepts the valid image reference ${image}`, () => {
			expect(dockerWrap(SCRIPT, CWD, false, image).args.at(-4)).toBe(image);
		});
	}

	const invalidImages = [
		["leading flag", "--help"],
		["leading flag with whitespace", "-x sample"],
		["embedded newline", "alpine\nsample"],
		["trailing newline", "alpine\n"],
		["embedded whitespace", "alpine sample"],
		["NUL", "alpine\0sample"],
		["empty name", ""],
		["overlong name", "a".repeat(513)],
		["parent path component", "org/../alpine"],
		["consecutive separators", "org//alpine"],
		["invalid repository separator", "org/al..pine"],
		["empty image after registry", "registry.example/"],
		["missing tag", "alpine:"],
		["missing tag after second colon", "alpine:3:"],
		["invalid registry port", "registry.example:bad/alpine"],
		["invalid digest", "alpine@sha256:abcd"],
	];
	for (const [description, image] of invalidImages) {
		test(`refuses an image with ${description}`, () => {
			expect(dockerUnavailableReason(image)).toBe(
				"docker image name is invalid",
			);
			expect(() => dockerWrap(SCRIPT, CWD, false, image)).toThrow(
				"invalid docker sandbox image",
			);
		});
	}

	const invalidMounts = [
		["colon", "/workspace/project:other"],
		["comma", "/workspace/project,other"],
		["newline", "/workspace/project\nother"],
		["NUL", "/workspace/project\0other"],
		["tab", "/workspace/project\tother"],
		["relative", "project/other"],
		["empty", ""],
	];
	for (const [description, path] of invalidMounts) {
		test(`refuses a working directory with ${description}`, () => {
			expect(() => dockerWrap(SCRIPT, path, false)).toThrow(
				/Docker working directory/,
			);
		});
	}
});

describe("sandbox type resolution", () => {
	test("returns null for disabled or absent settings", () => {
		expect(resolveSandbox(undefined)).toBeNull();
		expect(
			resolveSandbox({ sandbox: { enabled: false, type: "dockr" } }),
		).toBeNull();
	});

	for (const type of [undefined, "", "auto"]) {
		test(`uses the platform default for ${JSON.stringify(type)}`, () => {
			const spec = resolveSandbox({
				sandbox:
					type === undefined ? { enabled: true } : { enabled: true, type },
			});
			expect(spec?.kind).toBe(
				process.platform === "darwin" ? "seatbelt" : "docker",
			);
		});
	}

	test("uses explicitly selected Seatbelt", () => {
		const spec = resolveSandbox({
			sandbox: { enabled: true, type: "seatbelt" },
		});
		expect(spec?.kind).toBe("seatbelt");
		expect(spec?.wrap(SCRIPT, CWD)).toEqual(seatbeltWrap(SCRIPT, CWD, false));
	});

	test("uses explicitly selected Docker with configured image and network", () => {
		const spec = resolveSandbox({
			sandbox: {
				enabled: true,
				type: "docker",
				allowNetwork: true,
				image: "alpine:3.20",
			},
		});
		expect(spec?.kind).toBe("docker");
		expect(spec?.wrap(SCRIPT, CWD)).toEqual(
			dockerWrap(SCRIPT, CWD, true, "alpine:3.20"),
		);
	});

	for (const type of [
		"firejail",
		"dockr",
		"none",
		"Docker",
		" docker",
		42,
		null,
	]) {
		test(`fails closed for unsupported type ${JSON.stringify(type)}`, () => {
			const spec = resolveSandbox({
				sandbox: { enabled: true, type } as SandboxSettings,
			});
			expect(spec).not.toBeNull();
			const reason = spec?.unavailableReason();
			expect(reason).toContain("Unsupported sandbox type");
			if (typeof type === "string")
				expect(reason).toContain(JSON.stringify(type));
			expect(() => spec?.wrap(SCRIPT, CWD)).toThrow(
				reason ?? "Unsupported sandbox type",
			);
		});
	}
});

function runSeatbelt(script: string, cwd: string, allowNetwork: boolean) {
	const { file, args } = seatbeltWrap(script, cwd, allowNetwork);
	return spawnSync(file, args, {
		cwd,
		timeout: 4_000,
		encoding: "utf8",
		env: { PATH: "/usr/bin:/bin", HOME: userInfo().homedir },
	});
}

test.skipIf(!LIVE_SEATBELT)(
	"macOS Seatbelt allows cwd writes and denies a sibling write",
	() => {
		const root = mkdtempSync(join(userInfo().homedir, "nakata-seatbelt-live-"));
		try {
			const work = join(root, "work");
			const sibling = join(root, "sibling.txt");
			mkdirSync(work);
			writeFileSync(sibling, "original");

			const inside = runSeatbelt("printf inside > ./inside.txt", work, false);
			expect(inside.error).toBeUndefined();
			expect(inside.stderr).toBe("");
			expect(inside.status).toBe(0);
			expect(readFileSync(join(work, "inside.txt"), "utf8")).toBe("inside");

			const outside = runSeatbelt(
				"printf outside > ../sibling.txt",
				work,
				false,
			);
			expect(outside.error).toBeUndefined();
			expect(outside.status).toBe(1);
			expect(outside.stderr).toMatch(
				/operation not permitted|permission denied/i,
			);
			expect(readFileSync(sibling, "utf8")).toBe("original");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	},
);

test.skipIf(!LIVE_SEATBELT)(
	"macOS Seatbelt denies TCP to a ready loopback listener",
	async () => {
		const server = createServer((socket) => socket.destroy());
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		try {
			const address = server.address();
			if (typeof address !== "object" || address === null)
				throw new Error("loopback port unavailable");
			const script = `exec /usr/bin/nc -n -v -z -G 1 127.0.0.1 ${address.port}`;
			const allowed = runSeatbelt(script, userInfo().homedir, true);
			expect(allowed.error).toBeUndefined();
			expect(allowed.status).toBe(0);

			const denied = runSeatbelt(script, userInfo().homedir, false);
			expect(denied.error).toBeUndefined();
			expect(denied.status).toBe(1);
			expect(denied.stderr).toMatch(
				/operation not permitted|permission denied/i,
			);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	},
	10_000,
);
