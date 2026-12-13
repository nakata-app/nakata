// Jail result: the observed outcome of one jailed execution.
// Statuses are mutually exclusive and set from real process state.

export type JailStatus = "ok" | "no-hit" | "timeout" | "killed" | "failed" | "denied";

export interface JailResult {
	status: JailStatus;
	/** Child exit code, null when killed by timeout or kill switch. */
	exitCode: number | null;
	elapsedMs: number;
	/** Truncated child stderr (bounded by policy). */
	stderr: string;
	/** Raw bytes read back through the evidence channel. */
	channelBytes: number;
	/** Set when the timeout fired (status timeout) or a kill landed. */
	timedOut: boolean;
	error?: string;
}
