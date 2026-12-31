// Docker sandbox (plan §13.1 Level 2).
//
// Runs the command inside a throwaway container: the project dir is bind-mounted at
// the same absolute path, the working dir is set to it, network is dropped unless
// allowed, and the container is removed on exit. The host filesystem outside the
// bind mount is invisible to the command.

import { existsSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { findExecutable } from "../utils/executable.ts";

const DEFAULT_IMAGE = "node:20-slim";
const MAX_IMAGE_LENGTH = 512;
const REPOSITORY_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const REGISTRY =
	/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?$/i;
const TAG = /^[\w][\w.-]{0,127}$/;
const DIGEST =
	/^(?:sha256:[a-f0-9]{64}|sha384:[a-f0-9]{96}|sha512:[a-f0-9]{128})$/;
const INVALID_MOUNT_PATH = /[:,\p{Cc}\u2028\u2029]/u;

function dockerBinary(): string | null {
	const fromPath = findExecutable("docker");
	if (fromPath) return fromPath;
	for (const path of [
		"/usr/local/bin/docker",
		"/opt/homebrew/bin/docker",
		"/usr/bin/docker",
	]) {
		if (existsSync(path)) return path;
	}
	return null;
}

function validImage(image: string): boolean {
	if (
		typeof image !== "string" ||
		image.length > MAX_IMAGE_LENGTH ||
		!/^[a-z0-9]/i.test(image) ||
		/[^a-z0-9._/@:-]/i.test(image)
	) {
		return false;
	}

	const [nameAndTag, digest, extraDigest] = image.split("@");
	if (
		extraDigest !== undefined ||
		(digest !== undefined && !DIGEST.test(digest))
	) {
		return false;
	}
	const path = nameAndTag.split("/");
	const [name, tag, extraTag] = (path.pop() ?? "").split(":");
	if (
		!REPOSITORY_COMPONENT.test(name) ||
		extraTag !== undefined ||
		(tag !== undefined && !TAG.test(tag))
	) {
		return false;
	}

	// Docker only treats the first component as a registry when another
	// path component follows it and the first component looks like a host.
	const first = path[0];
	if (
		first &&
		(first.includes(".") ||
			first.includes(":") ||
			first === "localhost" ||
			first !== first.toLowerCase())
	) {
		if (!REGISTRY.test(first)) return false;
		path.shift();
	}
	return path.every((component) => REPOSITORY_COMPONENT.test(component));
}

/** Maximum cached availability entries across binaries/images. */
const MAX_AVAILABILITY_CACHE = 64;
const POSITIVE_CACHE_TTL_MS = 5_000;
const NEGATIVE_CACHE_TTL_MS = 5_000;

interface DockerAvailabilityCacheEntry {
	bin: string;
	stamp: string;
	reason: string | null;
	expiresAt: number;
}

const availabilityCache = new Map<string, DockerAvailabilityCacheEntry>();

export function resetDockerAvailabilityCacheForTest(): void {
	availabilityCache.clear();
}

function binaryStamp(bin: string): string | null {
	try {
		const st = statSync(bin, { bigint: true });
		return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
	} catch {
		return null;
	}
}

export function dockerUnavailableReason(
	image: string = DEFAULT_IMAGE,
): string | null {
	if (!validImage(image)) return "docker image name is invalid";
	const pathEnv = process.env.PATH ?? "";
	const lookupKey = `${pathEnv}\0${image}`;
	const now = Date.now();
	const hit = availabilityCache.get(lookupKey);
	if (hit && now < hit.expiresAt && binaryStamp(hit.bin) === hit.stamp) {
		return hit.reason;
	}

	const bin = dockerBinary();
	if (!bin) return "docker binary not found on PATH";
	const stamp = binaryStamp(bin);

	let reason: string | null = null;
	const info = spawnSync(bin, ["info"], { stdio: "ignore", timeout: 5_000 });
	if (info.status !== 0) {
		reason = "docker daemon is not running";
	} else {
		const img = spawnSync(bin, ["image", "inspect", image], {
			stdio: "ignore",
			timeout: 5_000,
		});
		if (img.status !== 0) {
			reason = `docker image ${image} is not available locally (hermetic run will not pull)`;
		}
	}

	if (stamp) {
		if (availabilityCache.size >= MAX_AVAILABILITY_CACHE) {
			const oldest = availabilityCache.keys().next().value;
			if (oldest !== undefined) availabilityCache.delete(oldest);
		}
		const settledAt = Date.now();
		availabilityCache.set(lookupKey, {
			bin,
			stamp,
			reason,
			expiresAt:
				settledAt +
				(reason === null ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
		});
	}
	return reason;
}

/**
 * Wrap a bash script into a `docker run` invocation. Capabilities are dropped,
 * privilege escalation is disabled, and on POSIX hosts the container runs as
 * the invoking uid/gid so project writes cannot leave root-owned files behind.
 */
export function dockerWrap(
	bashScript: string,
	cwd: string,
	allowNetwork: boolean,
	image: string = DEFAULT_IMAGE,
): { file: string; args: string[] } {
	if (!validImage(image)) throw new Error("invalid docker sandbox image");
	if (
		typeof cwd !== "string" ||
		!isAbsolute(cwd) ||
		INVALID_MOUNT_PATH.test(cwd)
	) {
		throw new Error(
			"Docker working directory must be absolute and contain no colons, commas, or control characters",
		);
	}
	const file = dockerBinary() ?? "docker";
	const args = [
		"run",
		"--rm",
		"-i",
		"--cap-drop",
		"ALL",
		"--security-opt",
		"no-new-privileges:true",
		"--pids-limit",
		"256",
	];
	const getuid = (process as NodeJS.Process & { getuid?: () => number }).getuid;
	const getgid = (process as NodeJS.Process & { getgid?: () => number }).getgid;
	if (typeof getuid === "function" && typeof getgid === "function") {
		args.push("--user", `${getuid.call(process)}:${getgid.call(process)}`);
	}
	args.push("-v", `${cwd}:${cwd}`, "-w", cwd);
	if (!allowNetwork) args.push("--network", "none");
	args.push(image, "/bin/bash", "-c", bashScript);
	return { file, args };
}
