// Permanent sessionDiff catalog: compaction must not drop +X -Y totals.
import {
	countToolDiffLines,
	foldSessionDiffCatalog,
} from "../src/tui2/shared/App.tsx";
import type { DisplayMessage } from "../src/tui2/shared/types.ts";

let failed = 0;
function check(name: string, cond: boolean): void {
	if (cond) console.log(`  ok  ${name}`);
	else {
		console.error(`  FAIL ${name}`);
		failed++;
	}
}

const edit = (
	id: string,
	diff: string,
): DisplayMessage => ({
	kind: "tool",
	id,
	name: "Edit",
	status: "ok",
	preview: "f.ts",
	diff,
});

console.log("countToolDiffLines");
check("counts + and -", (() => {
	const c = countToolDiffLines("-a\n+b\n+c");
	return c.add === 2 && c.del === 1;
})());
check("empty diff is zero", (() => {
	const c = countToolDiffLines("");
	return c.add === 0 && c.del === 0;
})());

console.log("foldSessionDiffCatalog");
{
	let cat = new Map<string, { add: number; del: number }>();
	let key: string | null = null;

	// Turn 1: two edits land.
	let r = foldSessionDiffCatalog(
		cat,
		[edit("t1", "-a\n+b"), edit("t2", "+x\n+y\n+z")],
		key,
	);
	cat = r.catalog;
	key = r.resumeKey;
	check("accumulates visible tools", r.total.add === 4 && r.total.del === 1);
	check("catalog size 2", cat.size === 2);

	// Compaction: tool cards gone, only a summary system + user remain.
	r = foldSessionDiffCatalog(
		cat,
		[
			{ kind: "system", text: "Context compacted." },
			{ kind: "user", text: "continue" },
		],
		key,
	);
	cat = r.catalog;
	key = r.resumeKey;
	check(
		"compaction keeps lifetime total",
		r.total.add === 4 && r.total.del === 1,
	);
	check("catalog still holds old ids", cat.size === 2);

	// New edit after compaction adds on top.
	r = foldSessionDiffCatalog(cat, [edit("t3", "+only")], key);
	cat = r.catalog;
	key = r.resumeKey;
	check("post-compact edit adds", r.total.add === 5 && r.total.del === 1);

	// /clear
	r = foldSessionDiffCatalog(cat, [], key);
	cat = r.catalog;
	key = r.resumeKey;
	check("clear zeros total", r.total.add === 0 && r.total.del === 0);
	check("clear empties catalog", cat.size === 0);
	check("clear drops resume key", key === null);

	// /resume session A
	r = foldSessionDiffCatalog(
		cat,
		[
			{ kind: "system", text: "Resumed session aaa11111" },
			edit("ra1", "+1\n+2"),
		],
		key,
	);
	cat = r.catalog;
	key = r.resumeKey;
	check("resume recounts from history", r.total.add === 2 && r.total.del === 0);
	check("resume key set", key === "Resumed session aaa11111");

	// Same resume head on later updates must NOT re-zero.
	r = foldSessionDiffCatalog(
		cat,
		[
			{ kind: "system", text: "Resumed session aaa11111" },
			edit("ra1", "+1\n+2"),
			edit("ra2", "-z"),
		],
		key,
	);
	cat = r.catalog;
	key = r.resumeKey;
	check(
		"same resume key does not reset",
		r.total.add === 2 && r.total.del === 1,
	);

	// Resume a different session resets.
	r = foldSessionDiffCatalog(
		cat,
		[
			{ kind: "system", text: "Resumed session bbb22222" },
			edit("rb1", "+only"),
		],
		key,
	);
	check(
		"new resume key resets then recounts",
		r.total.add === 1 && r.total.del === 0,
	);
}

if (failed > 0) {
	console.error(`\n${failed} check(s) failed`);
	process.exit(1);
}
console.log("\nall sessionDiff checks passed");
