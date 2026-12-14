#!/usr/bin/env bun
// Smoke test for src/tasks/store.ts: the in-process task store (a pure in-memory
// Map, no disk). Hermetic. The store is a module singleton with no reset, so this
// test asserts on the specific tasks it creates (by their unique ids) rather than
// global counts. 0 coverage before this. Every pinned value was captured with a
// bun probe first, then frozen. Pins: createTask assigns a uuid + defaults status
// to "pending", includes optional fields only when given, and DEEP-copies array
// fields; getTask/listTasks/createTask all hand back COPIES (mutating a result
// never touches the store); updateTask patches, keeps id immutable, replaces
// array fields wholesale, preserves omitted ones, and returns undefined for an
// unknown id; stopTask sets status "cancelled" (true) or returns false if absent;
// listTasks preserves insertion order.

import {
	createTask,
	getTask,
	listTasks,
	stopTask,
	updateTask,
} from "../src/tasks/store.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function main(): void {
	// ── createTask: id + defaults + optional-field inclusion ─────────────────
	{
		const t = createTask({ subject: "S" });
		check("createTask assigns a uuid id", typeof t.id === "string" && t.id.length === 36);
		check("createTask defaults status to 'pending'", t.status === "pending");
		check("createTask omits optional fields when not given", eq(Object.keys(t).sort(), ["id", "status", "subject"]));
	}
	{
		const t = createTask({ subject: "F", description: "d", owner: "o", status: "in_progress", blockedBy: ["b1"], comments: ["c1"] });
		check("createTask honours an explicit status", t.status === "in_progress");
		check("createTask includes all provided optional fields", eq(Object.keys(t).sort(), ["blockedBy", "comments", "description", "id", "owner", "status", "subject"]));
		check("createTask round-trips via getTask", eq(getTask(t.id), t));
	}

	// ── copy semantics: results are detached from the store ──────────────────
	{
		const t = createTask({ subject: "orig" });
		t.subject = "mutated";
		check("createTask returns a copy (store keeps the original)", getTask(t.id)?.subject === "orig");
		const got = getTask(t.id)!;
		got.subject = "mutated2";
		check("getTask returns a copy (store keeps the original)", getTask(t.id)?.subject === "orig");
	}
	{
		const arr = ["x"];
		const t = createTask({ subject: "A", blockedBy: arr });
		arr.push("y");
		check("createTask deep-copies array fields (input mutation does not leak)", eq(getTask(t.id)?.blockedBy, ["x"]));
	}

	// ── getTask unknown id ───────────────────────────────────────────────────
	check("getTask returns undefined for an unknown id", getTask("no-such-id") === undefined);

	// ── updateTask ───────────────────────────────────────────────────────────
	{
		const t = createTask({ subject: "U", owner: "o", blockedBy: ["b1"] });
		const u = updateTask(t.id, { status: "completed", owner: "o2" });
		check("updateTask applies the patch", u?.status === "completed" && u?.owner === "o2");
		check("updateTask keeps the id immutable", u?.id === t.id);
		check("updateTask preserves array fields omitted from the patch", eq(getTask(t.id)?.blockedBy, ["b1"]));
		const u2 = updateTask(t.id, { blockedBy: ["nb"] });
		check("updateTask replaces an array field wholesale", eq(u2?.blockedBy, ["nb"]));
		check("updateTask returns undefined for an unknown id", updateTask("no-such-id", { owner: "x" }) === undefined);
	}
	{
		// returned update is a copy, and array fields are detached
		const t = createTask({ subject: "U2", comments: ["a"] });
		const arr = ["b"];
		updateTask(t.id, { comments: arr });
		arr.push("c");
		check("updateTask deep-copies the replacement array", eq(getTask(t.id)?.comments, ["b"]));
	}

	// ── stopTask ─────────────────────────────────────────────────────────────
	{
		const t = createTask({ subject: "X" });
		check("stopTask returns true for an existing task", stopTask(t.id) === true);
		check("stopTask sets status to 'cancelled'", getTask(t.id)?.status === "cancelled");
		check("stopTask returns false for an unknown id", stopTask("no-such-id") === false);
	}

	// ── listTasks preserves insertion order ──────────────────────────────────
	{
		const a = createTask({ subject: "L1" });
		const b = createTask({ subject: "L2" });
		const c = createTask({ subject: "L3" });
		const ids = listTasks().map((t) => t.id);
		const ia = ids.indexOf(a.id);
		const ib = ids.indexOf(b.id);
		const ic = ids.indexOf(c.id);
		check("listTasks returns our tasks in insertion order", ia >= 0 && ia < ib && ib < ic);
		check("listTasks returns copies (mutation does not leak)", (() => { const l = listTasks().find((t) => t.id === a.id)!; l.subject = "z"; return getTask(a.id)?.subject === "L1"; })());
	}

	console.error(`\nsmoke-tasks-store: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
