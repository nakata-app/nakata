// Disposable test homes must never start a detached daemon on the operator's
// shared port, hit live operator-configured model routes, or write to an
// inherited memory endpoint.
const ISOLATED_OPERATOR_TUNING_KEYS = [
	"RUNTIME_HOME",
	"INSTRUCTION_BUDGET",
	"MNEMONICS_URL",
	"FLEET_ROUTER_MODEL",
	"ZEUS_MODEL",
	"SMALL_FAST_MODEL",
	"FALLBACK_MODELS",
	"SHADOW_MODEL",
	"PROVIDER",
	"EFFORT",
	// Operator shells often export SVELKA_LEAN=1; lean mode strips the
	// "Using your tools" guidance section, failing the task/todo prompt tests
	// (system-todo-guidance.test.ts) on an otherwise clean tree.
	"LEAN",
	"PROVIDER_HEALTH_LOG",
	"PROVIDER_HEALTH_STORE",
] as const;

export function isolatedMemoryEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const isolated: NodeJS.ProcessEnv = { ...env,
		SVELKA_MEMORY_PER_TURN: "0",
		SVELKA_MEMORY_WRITEBACK: "0",
		SVELKA_MEMORY_FEEDBACK: "0",
		NAKATA_MEMORY_PER_TURN: "0",
		NAKATA_MEMORY_WRITEBACK: "0",
		NAKATA_MEMORY_FEEDBACK: "0",
	};
	// Operator tuning must not decide deterministic test outcomes. nakataEnv()
	// prefers NAKATA_* over SVELKA_*, so an operator shell's NAKATA_* settings
	// (runtime home, instruction budget, fleet/zeus/fallback model overrides,
	// memory endpoints, provider/effort pins) shadow hermetic suites unless
	// both namespaces are scrubbed before spawning child test runners.
	for (const key of ISOLATED_OPERATOR_TUNING_KEYS) {
		delete isolated[`SVELKA_${key}`];
		delete isolated[`NAKATA_${key}`];
	}
	return isolated;
}
