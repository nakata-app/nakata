import { existsSync, statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";

interface ExecutableLookupOptions {
	platform?: NodeJS.Platform;
	pathValue?: string;
	pathExtValue?: string;
}

function isFile(path: string): boolean {
	try {
		return existsSync(path) && statSync(path).isFile();
	} catch {
		return false;
	}
}

/**
 * Resolve an executable from PATH without spawning `which`/`where`.
 * This keeps TUI startup synchronous only for cheap filesystem metadata and
 * works before the Windows event loop is fully running.
 */
export function findExecutable(
	name: string,
	options: ExecutableLookupOptions = {},
): string | null {
	const platform = options.platform ?? process.platform;
	const pathValue = options.pathValue ?? process.env.PATH ?? "";
	const separator = platform === "win32" ? ";" : delimiter;
	const directories = pathValue
		.split(separator)
		.map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
		.filter(Boolean);

	if (platform !== "win32" || extname(name)) {
		for (const directory of directories) {
			const candidate = join(directory, name);
			if (isFile(candidate)) return candidate;
		}
		return null;
	}

	const extensions = (
		options.pathExtValue ??
		process.env.PATHEXT ??
		".COM;.EXE;.BAT;.CMD"
	)
		.split(";")
		.map((extension) => extension.trim())
		.filter(Boolean);
	for (const directory of directories) {
		for (const extension of extensions) {
			const candidate = join(directory, `${name}${extension}`);
			if (isFile(candidate)) return candidate;
		}
	}
	return null;
}
