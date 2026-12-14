import { describe, expect, it } from "bun:test";
import { processUserMessage, type ProcessResult } from "./orchestrator.ts";
import { newTaskState } from "./state.ts";
import type { AgentMemoryProvider, RawUserMessage } from "./state.ts";
import type { TaskState } from "./types.ts";

// End-to-end task-boundary regression suite. This is the structural guarantee
// that a casual/social/question turn can never drag stale task state into the
// model prompt or authorize autonomous work — enforced at the orchestrator,
// not in the model prompt. The original bug: "selam" resumed an abandoned disk
// scan. Each test proves the gate holds independent of model behavior.

function memWith(initial: TaskState | null): {
	mem: AgentMemoryProvider;
	get: () => TaskState | null;
} {
	let saved = initial;
	const log: RawUserMessage[] = [];
	const mem: AgentMemoryProvider = {
		getActiveTask: () => saved,
		saveTaskState: (_c, s) => {
			saved = s;
			return s;
		},
		appendRawMessage: (_c, m) => {
			log.push(m);
		},
		getRawMessages: () => log,
	};
	return { mem, get: () => saved };
}

const CWD = "/tmp/task-boundary-fixture";
const DISK_TASK = "Diskteki en büyük dosyaları bul (Downloads hariç)";

function leaksTask(r: ProcessResult): boolean {
	// Work leaked if the model prompt carries the stale goal or an execution order.
	return /dosya|disk|downloads|EXECUTION\b/i.test(r.compiledInstruction);
}

async function run(text: string, initial: TaskState | null) {
	const { mem, get } = memWith(initial);
	const r = await processUserMessage(CWD, text, { memory: mem, skipRepoContext: true });
	return { r, task: get() };
}

// --- The exact original reproduction ----------------------------------------

describe("E2E reproduction: seeded stale disk-scan task + 'selam'", () => {
	it("'selam' produces a conversational passthrough, zero work authority", async () => {
		const { r, task } = await run("selam", newTaskState(DISK_TASK));
		expect(r.authority.kind).toBe("SOCIAL");
		expect(r.authorizesWork).toBe(false);
		expect(r.conversational).toBe(true);
		expect(r.compiledInstruction).toBe("selam");
		expect(leaksTask(r)).toBe(false);
		// Stale task untouched: neither resumed nor destroyed.
		expect(task?.goalPrimary).toBe(DISK_TASK);
		expect(task?.status).toBe("active");
	});
});

describe("Greeting family cannot start stale work", () => {
	for (const msg of ["selam", "naber", "hey", "günaydın", "teşekkürler"]) {
		it(`"${msg}" → no work, no leak`, async () => {
			const { r } = await run(msg, newTaskState(DISK_TASK));
			expect(r.authorizesWork).toBe(false);
			expect(leaksTask(r)).toBe(false);
		});
	}
});

describe("Casual acknowledgement", () => {
	it("'tamam' does not create unrelated work", async () => {
		const { r } = await run("tamam", newTaskState(DISK_TASK));
		expect(r.authorizesWork).toBe(false);
		expect(leaksTask(r)).toBe(false);
	});
});

describe("Pre-task statement", () => {
	it("'bir şey soracağım' does not start a task", async () => {
		const { r } = await run("bir şey soracağım", newTaskState(DISK_TASK));
		expect(r.authorizesWork).toBe(false);
	});
});

describe("Question with an active task does not authorize work", () => {
	it("'ne durumda' → question, work not authorized", async () => {
		const { r } = await run("ne durumda", newTaskState(DISK_TASK));
		expect(r.authority.kind).toBe("QUESTION");
		expect(r.authorizesWork).toBe(false);
	});
	it("question with NO active task → pure passthrough", async () => {
		const { r } = await run("studio code sessionlarını peer olarak görebiliyor musun", null);
		expect(r.authorizesWork).toBe(false);
		expect(r.conversational).toBe(true);
	});
});

describe("Explicit task authorizes work", () => {
	it("'Downloads hariç diskteki en büyük dosyaları bul' → TASK, execution authorized", async () => {
		const { r } = await run("Downloads hariç diskteki en büyük dosyaları bul", null);
		expect(r.authority.kind).toBe("TASK");
		expect(r.authorizesWork).toBe(true);
		expect(r.compiledInstruction).toContain("EXECUTION");
	});
});

describe("Explicit continue resumes the correct task", () => {
	it("'devam et' with a resumable task → CONTINUE, work authorized", async () => {
		const { r } = await run("devam et", newTaskState(DISK_TASK));
		expect(r.authority.kind).toBe("CONTINUE");
		expect(r.authorizesWork).toBe(true);
		expect(r.authority.resumedTaskId).toBeDefined();
		expect(r.compiledInstruction).toContain(DISK_TASK);
	});
	it("'devam et' with NO resumable task → does not fabricate work", async () => {
		const { r } = await run("devam et", null);
		expect(r.authorizesWork).toBe(false);
	});
});

describe("Cancel then greeting: cancelled task must not restart", () => {
	it("'iptal' abandons the task; a later 'selam' cannot resume it", async () => {
		const { mem, get } = memWith(newTaskState(DISK_TASK));
		const cancel = await processUserMessage(CWD, "iptal", { memory: mem, skipRepoContext: true });
		expect(cancel.authority.kind).toBe("CANCEL");
		expect(get()?.status).toBe("abandoned");
		const hi = await processUserMessage(CWD, "selam", { memory: mem, skipRepoContext: true });
		expect(hi.authorizesWork).toBe(false);
		expect(leaksTask(hi)).toBe(false);
		// Abandoned task is never resumable again.
		expect(get()?.status).toBe("abandoned");
	});
});

describe("Completed task then greeting stays closed", () => {
	it("a succeeded task is not resumable; 'selam' stays conversational", async () => {
		const done: TaskState = { ...newTaskState(DISK_TASK), status: "succeeded" };
		const { r } = await run("selam", done);
		expect(r.authorizesWork).toBe(false);
		expect(leaksTask(r)).toBe(false);
	});
	it("'devam et' cannot resume a succeeded task", async () => {
		const done: TaskState = { ...newTaskState(DISK_TASK), status: "succeeded" };
		const { r } = await run("devam et", done);
		expect(r.authorizesWork).toBe(false);
	});
});

describe("Stale plan object does not imply execution authority", () => {
	it("an incomplete active task in state cannot restart from 'selam'", async () => {
		// Even with a fully populated active task, a greeting stays inert.
		const stale = newTaskState(DISK_TASK);
		const { r, task } = await run("selam", stale);
		expect(r.authorizesWork).toBe(false);
		expect(leaksTask(r)).toBe(false);
		expect(task?.status).toBe("active"); // preserved, not resumed
	});
});

describe("New task supersedes stale task", () => {
	it("unrelated question after a disk task does not authorize work", async () => {
		const { r } = await run("studio code sessionlarını peer olarak görebiliyor musun", newTaskState(DISK_TASK));
		expect(r.authorizesWork).toBe(false);
	});
	it("a fresh TASK turn renders the new request in the TASK header, not the stale goal", async () => {
		// Regression: the TASK header used to echo goalPrimary, so a new unrelated
		// request rendered under the old goal while the real words sat in
		// CURRENT USER REQUEST. The header must reflect THIS turn's request.
		const { r } = await run("refactor the session store", newTaskState(DISK_TASK));
		expect(r.authority.kind).toBe("TASK");
		expect(r.authorizesWork).toBe(true);
		expect(r.compiledInstruction).toContain("refactor the session store");
		// The stale disk goal must not leak into the TASK header.
		expect(r.compiledInstruction.split("CURRENT USER REQUEST")[0]).not.toContain("dosya");
	});
});

describe("Active-task correction attaches a constraint, not new work", () => {
	it("'Downloads'a dokunma' during an active task folds in a constraint", async () => {
		const { r, task } = await run("Downloads'a dokunma", newTaskState(DISK_TASK));
		expect(r.authority.kind).toBe("CORRECTION");
		expect(r.authorizesWork).toBe(false);
		const cons = (task?.constraints ?? []).filter((c) => !c.supersededBy).map((c) => c.value);
		expect(cons.join(" ").toLowerCase()).toContain("downloads");
	});
});

describe("Response-only directives stay conversational", () => {
	for (const msg of ["Reply exactly CACHE_OK.", "Answer exactly yes.", "Cevap ver: tamam."]) {
		it(`does not invoke work for ${msg}`, async () => {
			let modelCalls = 0;
			const { mem } = memWith(newTaskState(DISK_TASK));
			const r = await processUserMessage(CWD, msg, {
				memory: mem,
				skipRepoContext: true,
				complete: async () => { modelCalls++; return "{}"; },
			});
			expect(r.authorizesWork).toBe(false);
			expect(r.conversational).toBe(true);
			expect(modelCalls).toBe(0);
		});
	}
	it("real work plus response formatting remains a task", async () => {
		const { mem } = memWith(null);
		const r = await processUserMessage(CWD, "Fix the bug and reply exactly DONE", {
			memory: mem, skipRepoContext: true, complete: async () => "{}",
		});
		expect(r.authorizesWork).toBe(true);
	});
});
