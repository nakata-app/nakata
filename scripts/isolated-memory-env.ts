// Disposable test homes must never start a detached daemon on the operator's
// shared port or write to an inherited memory endpoint.
export function isolatedMemoryEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const isolated: NodeJS.ProcessEnv = { ...env,
		SVELKA_MEMORY_PER_TURN: "0",
		SVELKA_MEMORY_WRITEBACK: "0",
		SVELKA_MEMORY_FEEDBACK: "0",
	};
	delete isolated.SVELKA_MNEMONICS_URL;
	// Operator tuning must not decide deterministic test outcomes. nakataEnv()
	// prefers NAKATA_* over SVELKA_*, so an operator shell's NAKATA_RUNTIME_HOME
	// shadows every suite that isolates through SVELKA_RUNTIME_HOME (assertions
	// then read the live auth token, BYOK keys, provider-health account and
	// workstate), and an inherited instruction budget shrinks the AGENTS.md
	// fixture below its size assertions. Both prefixes and both keys go.
	for (const key of ["RUNTIME_HOME", "INSTRUCTION_BUDGET"]) {
		delete isolated[`SVELKA_${key}`];
		delete isolated[`NAKATA_${key}`];
	}
	return isolated;
}
