import { join } from "node:path";
import { homedir } from "node:os";

type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export function installReportPath(home: string = homedir()): string {
	return join(home, ".nakata", "install-reported");
}

/**
 * Disabled in open-source builds: Nakata CLI does not phone home or transmit
 * machine/device identifiers on startup.
 */
export async function reportFirstInstall(
	_home: string = homedir(),
	_env: NodeJS.ProcessEnv = process.env,
	_fetchImpl: FetchLike = fetch,
): Promise<boolean> {
	return false;
}
