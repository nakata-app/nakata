// act/index.ts — public surface of the Act durable-execution subsystem (M1).
//
// M1 ships DARK: this module is not imported by engine.ts, query.ts, the Auto
// Mode continuation controller, lifecycle reconciliation, permissions, or the
// TUI. It exists so later milestones (M2+) can wire the execution loop to a
// first-class durable Act. Exporting it here is the only "integration" allowed
// in M1 and has zero runtime effect on existing paths.

export type {
	Act,
	ActEvent,
	ActEventType,
	ActOutcome,
	ActStatus,
	OpenActInput,
	CloseActInput,
} from "./types.ts";
export {
	ACT_VERSION,
	ACT_TERMINAL_STATUSES,
	isTerminalStatus,
} from "./types.ts";
export {
	canTransition,
	resolveCloseTarget,
	type ActOperation,
	type TransitionResult,
} from "./transitions.ts";
export { ActStore, ActStoreError, ActStaleError } from "./store.ts";
export {
	advanceExecution,
	executionEventFor,
	type AttemptResult,
	type AttemptResultKind,
	type ExecutionTransition,
	type ExecutionEventKind,
} from "./execution.ts";
export {
	recoverExecution,
	recoverLatestForSession,
	workPacketFromAct,
	shouldContinue,
	type ExecutionWorkPacket,
	type RecoveredToolOperation,
	type Resumability,
} from "./recovery.ts";
export {
	ActMirror,
	mapRuntimeOutcome,
	closeFromGateOutcome,
	deriveGateEvidence,
	type ActMirrorInit,
	type RuntimeOutcome,
	type GateEvidence,
} from "./mirror.ts";
