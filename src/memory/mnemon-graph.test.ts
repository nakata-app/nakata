import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withDirLock } from "../utils/dir-lock.ts";
import {
	clearGraph,
	graphNamespaceBytes,
	recallGraph,
	rememberGraph,
	type GraphEdgeInput,
} from "./mnemon-graph.ts";

const home = mkdtempSync(join(tmpdir(), "mnemon-graph-test-"));
afterAll(() => {
	try {
		rmSync(home, { recursive: true, force: true });
	} catch {
		// best effort
	}
});

const NODES = [
	{ id: "svelka", label: "Svelka CLI", kind: "project" },
	{ id: "wire", label: "Wire relay", kind: "tool" },
	{ id: "deepseek", label: "DeepSeek", kind: "provider" },
	{ id: "outage", label: "API outage", kind: "event" },
	{ id: "mnemon", label: "Mnemon memory", kind: "project" },
];

function seed(): void {
	rememberGraph(NODES, [
		{ from: "outage", to: "deepseek", relation: "causes", at: 1_700_000_000_000, context: "provider blackout during peak" },
		{ from: "deepseek", to: "svelka", relation: "powers", at: 1_700_000_050_000 },
		{ from: "svelka", to: "wire", relation: "depends_on", at: 1_700_000_100_000 },
		{ from: "outage", to: "mnemon", relation: "blocks", at: 1_700_000_200_000 },
		{ from: "mnemon", to: "svelka", relation: "improves", at: 1_700_000_300_000, context: "graph layer reduces context loss" },
	], { homeDir: home, namespace: "test" });
}

test("remember rejects dangling edges but counts them as dropped", () => {
	const res = rememberGraph(
		[{ id: "a", label: "A" }],
		[
			{ from: "a", to: "b", relation: "relates_to" }, // b unknown
			{ from: "a", to: "a", relation: "relates_to" }, // both known
		],
		{ homeDir: home, namespace: "drop-test" },
	);
	expect(res.nodesAdded).toBe(1);
	expect(res.edgesDropped).toBe(1);
	expect(res.edgesWritten).toBe(1);
	clearGraph({ homeDir: home, namespace: "drop-test" });
});

test("entity view returns 1-hop edges and respects relation filter", () => {
	seed();
	const hits = recallGraph(
		{ entities: ["svelka"], relation: "depends_on" },
		{ homeDir: home, namespace: "test" },
	);
	expect(hits.length).toBeGreaterThan(0);
	expect(hits.every((h) => h.edge.relation === "depends_on")).toBe(true);
	expect(hits.some((h) => h.edge.from === "svelka" && h.edge.to === "wire")).toBe(true);
	clearGraph({ homeDir: home, namespace: "test" });
});

test("causal view reports causes_of and effects_of with weight fallback", () => {
	seed();
	const effects = recallGraph(
		{ entities: ["deepseek"], causeDirection: "effects_of" },
		{ homeDir: home, namespace: "test" },
	);
	// outage -> deepseek (causes) points INTO deepseek => an effect cause edge.
	expect(effects.some((h) => h.edge.relation === "causes" && h.edge.from === "outage")).toBe(true);
	const causes = recallGraph(
		{ entities: ["outage"], causeDirection: "causes_of" },
		{ homeDir: home, namespace: "test" },
	);
	expect(causes.some((h) => h.edge.relation === "blocks" || h.edge.relation === "causes")).toBe(true);
	clearGraph({ homeDir: home, namespace: "test" });
});

test("temporal view filters by window and never returns expired edges", () => {
	seed();
	const windowed = recallGraph(
		{ views: ["temporal"], after: 1_700_000_040_000, before: 1_700_000_300_000 },
		{ homeDir: home, namespace: "test" },
	);
	expect(windowed.length).toBeGreaterThan(0);
	expect(windowed.every((h) => h.edge.at >= 1_700_000_040_000 && h.edge.at <= 1_700_000_300_000)).toBe(true);

	// an expired edge must never surface, even though it is dated inside the window
	rememberGraph([{ id: "old", label: "Old plan" }], [
		{ from: "old", to: "mnemon", relation: "related_to", at: 1_700_000_100_000, valid_until: 1_700_000_199_999 },
	], { homeDir: home, namespace: "test" });
	const nowHits = recallGraph({ views: ["temporal"], before: 1_800_000_000_000 }, { homeDir: home, namespace: "test" });
	expect(nowHits.some((h) => h.edge.from === "old")).toBe(false);
	clearGraph({ homeDir: home, namespace: "test" });
});

test("semantic view scores query against labels + context", () => {
	seed();
	const hits = recallGraph(
		{ views: ["semantic"], query: "graph layer context loss" },
		{ homeDir: home, namespace: "test" },
	);
	expect(hits.length).toBeGreaterThan(0);
	// the context that matches the query phrase wins over unrelated labels
	expect(hits[0].edge.context?.includes("graph layer")).toBe(true);
	clearGraph({ homeDir: home, namespace: "test" });
});

test("dedup keeps a single edge for an identical triple + context", () => {
	seed();
	rememberGraph(NODES, [
		{ from: "svelka", to: "wire", relation: "depends_on", at: 1_700_000_500_000 },
	], { homeDir: home, namespace: "test" });
	const file = join(home, ".svelka", "graph", "test.edges.jsonl");
	const lines = readFileSync(file, "utf8").trim().split("\n");
	const d = lines.filter((l) => l.includes('"depends_on"') && l.includes('"svelka"'));
	expect(d.length).toBe(1);
	clearGraph({ homeDir: home, namespace: "test" });
});

test("eviction prunes the oldest edges past the per-namespace cap", () => {
	clearGraph({ homeDir: home, namespace: "cap" });
	const nodes: Array<{ id: string; label: string }> = [];
	const edges: GraphEdgeInput[] = [];
	for (let i = 0; i < 2_050; i++) {
		nodes.push({ id: `n${i}`, label: `Node ${i}` });
	}
	rememberGraph(nodes, [], { homeDir: home, namespace: "cap" });
	for (let i = 0; i < 2_050; i++) {
		edges.push({ from: `n${i}`, to: `n${(i + 1) % 2_050}`, relation: "related_to", at: i });
	}
	rememberGraph([], edges, { homeDir: home, namespace: "cap" });
	const hits = recallGraph({ views: ["temporal"], limit: 10_000 }, { homeDir: home, namespace: "cap" });
	// the cap dropped old edges; only the newest survive
	expect(hits.length).toBe(2_000);
	const file = join(home, ".svelka", "graph", "cap.edges.jsonl");
	const lines = readFileSync(file, "utf8").trim().split("\n").length;
	expect(lines).toBe(2_000);
	clearGraph({ homeDir: home, namespace: "cap" });
});

test("corrupt JSONL lines are tolerated and do not brick recall", () => {
	rememberGraph([{ id: "a", label: "A" }], [
		{ from: "a", to: "a", relation: "relates_to" },
	], { homeDir: home, namespace: "corrupt" });
	const file = join(home, ".svelka", "graph", "corrupt.edges.jsonl");
	const { appendFileSync } = require("node:fs") as typeof import("node:fs");
	appendFileSync(file, "{not json}\n");
	const hits = recallGraph({ entities: ["a"] }, { homeDir: home, namespace: "corrupt" });
	expect(hits.length).toBe(1);
	clearGraph({ homeDir: home, namespace: "corrupt" });
});

test("clearGraph removes the namespace and bytes go to zero", () => {
	seed();
	expect(graphNamespaceBytes("test", home)).toBeGreaterThan(0);
	expect(clearGraph({ homeDir: home, namespace: "test" })).toBe(true);
	expect(graphNamespaceBytes("test", home)).toBe(0);
	expect(clearGraph({ homeDir: home, namespace: "test" })).toBe(false);
});

test("invalid namespaces are rejected without touching disk state", () => {
	expect(() => rememberGraph([{ id: "a", label: "A" }], [], { homeDir: home, namespace: "../evil" }))
		.toThrow("invalid graph namespace");
	expect(() => recallGraph({}, { homeDir: home, namespace: "a/b" })).toThrow("invalid graph namespace");
});

test("GEN-008 Turkish uppercase İ, decomposed dotted I and dotless I match semantic labels", () => {
	const namespace = "turkish-uppercase";
	rememberGraph([
		{ id: "city", label: "İSTANBUL" },
		{ id: "contact", label: "İletişim" },
		{ id: "province", label: "IĞDIR" },
		{ id: "target", label: "Merkez" },
	], [
		{ from: "city", to: "target", relation: "related_to" },
		{ from: "contact", to: "target", relation: "related_to" },
		{ from: "province", to: "target", relation: "related_to" },
	], { homeDir: home, namespace });
	try {
		for (const [query, id] of [
			["İSTANBUL", "city"],
			["istanbul", "city"],
			["I\u0307STANBUL", "city"],
			["İletişim", "contact"],
			["iletişim", "contact"],
			["IĞDIR", "province"],
			["ığdır", "province"],
		]) {
			const hits = recallGraph({ views: ["semantic"], query }, { homeDir: home, namespace });
			expect(hits.some((hit) => hit.edge.from === id), query).toBe(true);
		}
	} finally {
		clearGraph({ homeDir: home, namespace });
	}
});

test("GEN-008 missing node labels never become the literal semantic token undefined", () => {
	const namespace = "missing-labels";
	const options = { homeDir: home, namespace };
	rememberGraph([
		{ id: "source", label: "First" },
		{ id: "target", label: "Second" },
		{ id: "orphan", label: "Third" },
	], [
		{ from: "source", to: "target", relation: "related_to" },
		{ from: "target", to: "orphan", relation: "related_to" },
	], options);
	try {
		const nodeFile = join(home, ".svelka", "graph", namespace + ".nodes.jsonl");
		writeFileSync(nodeFile, JSON.stringify({ id: "target", label: "Second" }) + "\n");
		expect(recallGraph({ views: ["semantic"], query: "undefined" }, options)).toEqual([]);
		expect(recallGraph({ views: ["semantic"], query: "Second" }, options)).toHaveLength(2);
	} finally {
		clearGraph(options);
	}
});

test("GEN-008 expired edges never create 2-hop entity neighbors or semantic hits", () => {
	const namespace = "expired-two-hop";
	const options = { homeDir: home, namespace };
	rememberGraph([
		{ id: "center", label: "Center" },
		{ id: "bridge", label: "Bridge" },
		{ id: "remote", label: "Remote" },
	], [
		{ from: "center", to: "bridge", relation: "depends_on", valid_until: Date.now() - 100_000 },
		{ from: "bridge", to: "remote", relation: "causes", context: "valid effect" },
	], options);
	try {
		expect(recallGraph({
			views: ["entity"], entities: ["center"], causeDirection: "causes_of",
		}, options)).toEqual([]);
		expect(recallGraph({
			views: ["semantic"], query: "Bridge", relation: "depends_on",
		}, options)).toEqual([]);
		expect(recallGraph({
			views: ["semantic"], query: "Bridge", relation: "causes",
		}, options).some((hit) => hit.edge.from === "bridge")).toBe(true);
	} finally {
		clearGraph(options);
	}
});

test("GEN-008 prunes 2500 edges among 2000 nodes and recalls all four views deterministically under 250ms", () => {
	const namespace = "perf-2000-2500";
	const options = { homeDir: home, namespace };
	const nodes = Array.from({ length: 2000 }, (_, i) => ({
		id: "n" + i, label: "Node " + i,
	}));
	const edges: GraphEdgeInput[] = Array.from({ length: 2500 }, (_, i) => ({
		from: "n" + (i % 2000), to: "n" + ((i + 1) % 2000),
		relation: i % 3 === 0 ? "depends_on" : "related_to",
		at: i, context: "context " + i,
	}));
	try {
		const started = performance.now();
		const wrote = rememberGraph(nodes, edges, options);
		expect(wrote.nodesAdded).toBe(2000);
		expect(wrote.edgesWritten).toBe(2500);
		expect(wrote.edgesDropped).toBe(0);
		const queries = [
			{ views: ["temporal" as const], limit: 3000 },
			{ views: ["entity" as const], entities: ["n1"], causeDirection: "causes_of" as const, limit: 3000 },
			{ views: ["causal" as const], entities: ["n1"], causeDirection: "causes_of" as const, limit: 3000 },
			{ views: ["semantic" as const], query: "node", limit: 3000 },
		];
		const first = queries.map((query) => recallGraph(query, options));
		// The <250ms performance contract covers one write + the four
		// independent views. Repeat outside the timer for determinism.
		const elapsed = performance.now() - started;
		const second = queries.map((query) => recallGraph(query, options));
		expect(first[0]).toHaveLength(2000);
		expect(first[3]).toHaveLength(2000);
		expect(first[0]![0]!.edge.at).toBe(2499);
		expect(first[0]!.at(-1)!.edge.at).toBe(500);
		expect(first[1]!.length).toBeGreaterThan(0);
		expect(first[2]!.length).toBeGreaterThan(0);
		for (let i = 0; i < queries.length; i++) {
			expect(second[i]).toEqual(first[i]);
		}
		const file = join(home, ".svelka", "graph", namespace + ".edges.jsonl");
		expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2000);
		expect(elapsed).toBeLessThan(250);
	} finally {
		clearGraph(options);
	}
});

test("GEN-008 clearGraph respects the same cross-process writer lock", async () => {
	const namespace = "clear-lock";
	const options = { homeDir: home, namespace };
	rememberGraph([{ id: "locked", label: "Locked" }], [
		{ from: "locked", to: "locked", relation: "related_to" },
	], options);
	const childDir = mkdtempSync(join(tmpdir(), "mnemon-clear-worker-"));
	const readyPath = join(childDir, "ready");
	const scriptPath = join(childDir, "clear.ts");
	const edgePath = join(home, ".svelka", "graph", namespace + ".edges.jsonl");
	const lockPath = join(home, ".svelka", "graph", "." + namespace + ".lock");
	const worker = [
		"import { writeFileSync } from 'node:fs';",
		"import { clearGraph } from " + JSON.stringify(new URL("./mnemon-graph.ts", import.meta.url).pathname) + ";",
		"const [homeDir, namespace, readyPath] = process.argv.slice(2);",
		"writeFileSync(readyPath, 'ready');",
		"console.log(JSON.stringify({ cleared: clearGraph({homeDir,namespace}) }));",
	].join("\n");
	writeFileSync(scriptPath, worker);
	try {
		const processHandle = withDirLock(lockPath, () => {
			const proc = Bun.spawn({
				cmd: [process.execPath, scriptPath, home, namespace, readyPath],
				stdout: "pipe", stderr: "pipe",
			});
			const deadline = Date.now() + 2500;
			while (!existsSync(readyPath) && Date.now() < deadline) Bun.sleepSync(10);
			expect(existsSync(readyPath)).toBe(true);
			Bun.sleepSync(70);
			expect(existsSync(edgePath)).toBe(true);
			return proc;
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(processHandle.stdout).text(),
			new Response(processHandle.stderr).text(),
			processHandle.exited,
		]);
		expect(code, stderr).toBe(0);
		expect(JSON.parse(stdout.trim())).toEqual({ cleared: true });
		expect(existsSync(edgePath)).toBe(false);
	} finally {
		rmSync(childDir, { recursive: true, force: true });
		clearGraph(options);
	}
});

test("append fast-path, edge update deduplication, and dynamic valid_until expiry across cached recall", async () => {
	const namespace = "cache-expiry-append";
	const options = { homeDir: home, namespace };
	try {
		rememberGraph(
			[
				{ id: "a", label: "Alpha" },
				{ id: "b", label: "Beta" },
				{ id: "c", label: "Gamma" },
			],
			[{ from: "a", to: "b", relation: "causes", context: "initial", weight: 1 }],
			options,
		);
		// Append fast path under cap
		const soonExpiry = Date.now() + 40;
		rememberGraph(
			[],
			[{ from: "b", to: "c", relation: "causes", context: "ephemeral", valid_until: soonExpiry }],
			options,
		);
		// Update existing edge (must rewrite/dedupe rather than duplicate)
		rememberGraph(
			[],
			[{ from: "a", to: "b", relation: "causes", context: "initial", weight: 4 }],
			options,
		);

		const beforeExpiry = recallGraph({ views: ["semantic"], query: "ephemeral", limit: 10 }, options);
		expect(beforeExpiry).toHaveLength(1);
		const updatedEdge = recallGraph({ views: ["semantic"], query: "initial", limit: 10 }, options);
		expect(updatedEdge).toHaveLength(1);
		expect(updatedEdge[0]!.edge.weight).toBe(4);

		// Wait past valid_until without any disk write: cached recall must still exclude expired edge
		await new Promise((resolve) => setTimeout(resolve, 60));
		const afterExpiry = recallGraph({ views: ["semantic", "temporal"], query: "ephemeral", limit: 10 }, options);
		expect(afterExpiry.some((hit) => hit.edge.context === "ephemeral")).toBe(false);
	} finally {
		clearGraph(options);
	}
});
