// Mnemon knowledge-graph layer: one typed triple store, four recall views.
//
// The diagram's Temporal / Entity / Causal / Semantic graphs are not four
// separate databases; they are four access paths over edges that carry time
// (at / valid_until), a typed relation, and free-text evidence:
//   - temporal  → edges ordered/filtered by time
//   - entity    → edges touching a given node (1-hop, optionally 2-hop)
//   - causal    → edges whose relation belongs to the causal taxonomy
//   - semantic  → lexical overlap scoring over labels + relation + context
//
// Persistence is append-only JSONL under ~/.svelka/graph/<namespace>. The
// store is bounded per namespace (deliberate forgetting): when the edge cap is
// exceeded the oldest edges are pruned, and recall never returns edges whose
// valid_until has passed. Writes take the same cross-process dir lock as the
// rest of svelka's state, so concurrent agents cannot clobber each other.

import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runtimeHome, profileMemoryNamespace } from "../profile/runtime.ts";
import { atomicWriteFile } from "../utils/atomic-write.ts";
import { withDirLock } from "../utils/dir-lock.ts";

/** Edge relations carrying causal meaning. "next" and "after" are temporal,
 * not causal: order does not imply cause. */
export const CAUSAL_RELATIONS = new Set([
	"causes",
	"leads_to",
	"prevents",
	"blocks",
	"enables",
	"requires",
	"depends_on",
	"fixes",
	"breaks",
]);

export interface GraphNode {
	id: string;
	label: string;
	kind?: string;
}

export interface GraphEdgeInput {
	from: string;
	to: string;
	relation: string;
	at?: number;
	valid_until?: number;
	context?: string;
	weight?: number;
}

export interface StoredGraphEdge extends GraphEdgeInput {
	id: string;
	at: number;
	weight: number;
	source?: string;
}

export interface GraphRememberResult {
	nodesAdded: number;
	edgesWritten: number;
	edgesDropped: number;
}

export interface GraphRecallQuery {
	/** Restrict recall to the given views. Default: semantics used in all. */
	views?: Array<"temporal" | "entity" | "causal" | "semantic">;
	entities?: string[];
	relation?: string;
	/** temporal view */
	before?: number;
	after?: number;
	/** causal view: follow causal edges into (true) or out of (false) `entity` */
	causeDirection?: "effects_of" | "causes_of";
	/** free-match text for the semantic view */
	query?: string;
	limit?: number;
}

export interface GraphRecallHit {
	edge: StoredGraphEdge;
	view: "temporal" | "entity" | "causal" | "semantic";
	score: number;
}

export interface MnemonGraphOptions {
	homeDir?: string;
	namespace?: string;
}

const DEFAULT_LIMIT = 8;
const MAX_EDGES_PER_NAMESPACE = 2_000;
const EDGE_ID_SALT = "mnemon-graph-v1";

function namespaceFile(
	dir: string,
	namespace: string,
): { nodes: string; edges: string } {
	return {
		nodes: join(dir, `${namespace}.nodes.jsonl`),
		edges: join(dir, `${namespace}.edges.jsonl`),
	};
}

export function graphDir(homeDir: string = runtimeHome()): string {
	return join(homeDir, ".svelka", "graph");
}

/** Namespace the harness should read/write by default — aligned with the
 * mnemonics profile namespace so turn-memory recall and the Mnemon tool share
 * one store (sessions / sessions:<profile> → graph default/profile). */
export function graphDefaultNamespace(): string {
	const name = profileMemoryNamespace().replace(/^sessions:?/, "").trim();
	return name || "default";
}

/** Public node accessor so callers (tools, formatting) can resolve labels. */
export function graphNodes(
	namespace: string,
	homeDir: string = runtimeHome(),
): GraphNode[] {
	const files = namespaceFile(graphDir(homeDir), sanitizeNamespace(namespace));
	return parseLines<GraphNode>(readLines(files.nodes));
}
function sanitizeNamespace(namespace: string): string {
	const slug = namespace.trim();
	if (!slug || slug.length > 100 || !/^[a-zA-Z0-9._-]+$/.test(slug) || slug.includes("..")) {
		throw new Error(`invalid graph namespace '${namespace}'`);
	}
	return slug;
}

function edgeId(from: string, relation: string, to: string, context: string): string {
	return createHash("sha1")
		.update(`${EDGE_ID_SALT}|${from}|${relation}|${to}|${context}`)
		.digest("hex")
		.slice(0, 20);
}

function readLines(path: string): string[] {
	if (!existsSync(path)) return [];
	try {
		const raw = readFileSync(path, "utf8");
		return raw.split("\n").filter((line) => line.length > 0);
	} catch {
		return [];
	}
}

function parseLines<T>(lines: string[]): T[] {
	const out: T[] = [];
	for (const line of lines) {
		try {
			out.push(JSON.parse(line) as T);
		} catch {
			// A single corrupt line must not brick the whole store.
		}
	}
	return out;
}

function writeJsonlSync(path: string, lines: string[]): void {
	mkdirSync(join(path, ".."), { recursive: true });
	atomicWriteFile(path, `${lines.join("\n")}${lines.length ? "\n" : ""}`);
}

function now(): number {
	return Date.now();
}

/** Persist nodes + edges for one namespace. The youngest MAX_EDGES_PER_NAMESPACE
 * edges survive (measured by `at`); everything older is dropped. Nodes are
 * deduplicated by id. Returns counts. */
export function rememberGraph(
	nodes: GraphNode[],
	edges: GraphEdgeInput[],
	options: MnemonGraphOptions = {},
): GraphRememberResult {
	const homeDir = options.homeDir ?? runtimeHome();
	const namespace = sanitizeNamespace(options.namespace ?? "default");
	const dir = graphDir(homeDir);
	const files = namespaceFile(dir, namespace);
	mkdirSync(dir, { recursive: true });

	const lock = join(dir, `.${namespace}.lock`);
	let result: GraphRememberResult = {
		nodesAdded: 0,
		edgesWritten: 0,
		edgesDropped: 0,
	};

	withDirLock(lock, () => {
		// Fast path: when the edges file is under the cap, append-only is safe
		// because every edge is self-contained and recall reads everything.
		const existingNodes = new Map<string, GraphNode>(
			parseLines<GraphNode>(readLines(files.nodes)).map((n) => [n.id, n]),
		);
		const existingEdges = new Map<string, StoredGraphEdge>(
			parseLines<StoredGraphEdge>(readLines(files.edges)).map((e) => [e.id, e]),
		);

		let nodesAdded = 0;
		const createdIds = new Set<string>();
		const timestamp = now();
		for (const node of nodes) {
			const id = node.id.trim();
			if (!id) continue;
			const prior = existingNodes.get(id);
			if (!prior) {
				existingNodes.set(id, {
					id,
					label: node.label.trim() || id,
					kind: node.kind?.trim() || undefined,
					first_seen: timestamp,
				} as GraphNode & { first_seen?: number });
				createdIds.add(id);
				nodesAdded += 1;
			} else if (node.label.trim() && node.label.trim() !== prior.label) {
				// Keep the first label; relations are the durable part of the graph.
			}
		}

		let edgesWritten = 0;
		let edgesDropped = 0;
		for (const edge of edges) {
			const from = edge.from.trim();
			const to = edge.to.trim();
			const relation = edge.relation.trim().toLowerCase();
			if (!from || !to || !relation || !existingNodes.has(from) || !existingNodes.has(to)) {
				edgesDropped += 1;
				continue;
			}
			const context = edge.context?.trim() ?? "";
			const id = edgeId(from, relation, to, context);
			const stored: StoredGraphEdge = {
				id,
				from,
				to,
				relation,
				at: edge.at ?? timestamp,
				valid_until: edge.valid_until,
				context: context || undefined,
				weight: clampWeight(edge.weight),
				source: undefined,
			};
			existingEdges.set(id, stored);
			edgesWritten += 1;
		}

		// Deliberate forgetting: keep the youngest edges and their nodes.
		const sorted = [...existingEdges.values()].sort((a, b) => a.at - b.at);
		const ordered = sorted.length > MAX_EDGES_PER_NAMESPACE
			? sorted.slice(sorted.length - MAX_EDGES_PER_NAMESPACE)
			: sorted;
		const referencedNodeIds = new Set<string>();
		for (const edge of ordered) {
			referencedNodeIds.add(edge.from);
			referencedNodeIds.add(edge.to);
		}
		const keptNodes = [...existingNodes.values()].filter(
			(node) => createdIds.has(node.id) || referencedNodeIds.has(node.id),
		);

		writeJsonlSync(files.edges, ordered.map((e) => JSON.stringify(e)));
		writeJsonlSync(files.nodes, keptNodes.map((n) => JSON.stringify(n)));

		result = {
			nodesAdded,
			edgesWritten,
			edgesDropped,
		};
	});

	return result;
}

function clampWeight(weight: number | undefined): number {
	// Corroboration counts (e.g. weight 3) must survive persistence.
	if (weight === undefined || !Number.isFinite(weight)) return 1;
	return Math.min(10, Math.max(0, weight));
}

function nodeIndex(dir: string, namespace: string, files: { nodes: string }): Map<string, GraphNode> {
	return new Map(
		parseLines<GraphNode>(readLines(files.nodes)).map((n) => [n.id, n]),
	);
}

function aliveAt(edge: StoredGraphEdge, at: number): boolean {
	return edge.valid_until === undefined || at <= edge.valid_until;
}

function onTime(edge: StoredGraphEdge, q: GraphRecallQuery): boolean {
	if (q.after !== undefined && edge.at < q.after) return false;
	if (q.before !== undefined && edge.at > q.before) return false;
	return true;
}

function tokenize(text: string): Set<string> {
	const tokens = new Set<string>();
	const add = (raw: string): void => {
		// Preserve Turkish dotless-I casing, including decomposed dotted-I.
		const normalized = raw
			.replace(/I\u0307/g, "İ")
			.replace(/İ/g, "i")
			.replace(/I/g, "ı")
			.toLowerCase()
			.replace(/\u0307/g, "");
		if (normalized.length < 2) return;
		tokens.add(normalized);
		if (/^[\x00-\x7F]+$/.test(raw)) {
			// English acronyms/identifiers: API -> api, URI -> uri.
			tokens.add(raw.toLowerCase());
		} else if (!(/I/.test(raw) && /[ĞÜŞİÖÇğüşıöç]/.test(raw))) {
			// Never fold mixed Turkish-uppercase words like IŞIK -> "isik".
			tokens.add(normalized
				.replace(/ı/g, "i")
				.replace(/ğ/g, "g")
				.replace(/ü/g, "u")
				.replace(/ş/g, "s")
				.replace(/ö/g, "o")
				.replace(/ç/g, "c"));
		}
	};
	const words = text.match(/[A-Za-z0-9_çğıöşüÇĞİÖŞÜ\u0307]+/g) ?? [];
	for (const word of words) {
		for (const segment of word.split(/_+/)) {
			if (!segment) continue;
			add(segment);
			// Keep compound + camelCase/PascalCase/ACRONYMWord sub-tokens.
			const parts = segment
				.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
				.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
				.split(" ");
			if (parts.length > 1) for (const part of parts) add(part);
			// Also keep the original camel boundary: SQLiteStore -> SQLite, Store.
			// Acronym splitting alone would incorrectly produce SQ + Lite.
			const camelParts = segment.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(" ");
			if (camelParts.length > 1) for (const part of camelParts) add(part);
		}
	}
	return tokens;
}

/** Preserve the former two-field scoring (label+relation and context) while
 * reusing token sets for nodes, relations and the original query. */
function ngramScore(
	queryTokens: ReadonlySet<string>,
	fromTokens: ReadonlySet<string>,
	relationTokens: ReadonlySet<string>,
	toTokens: ReadonlySet<string>,
	context?: string,
): number {
	let hits = 0;
	const contextTokens = context ? tokenize(context) : undefined;
	for (const token of queryTokens) {
		if (fromTokens.has(token) || relationTokens.has(token) || toTokens.has(token)) hits++;
		if (contextTokens?.has(token)) hits++;
	}
	return hits / queryTokens.size;
}

/** Recall across the four graph views. Edges outside their validity window are
 * never returned. Results are merged, de-duplicated by edge id and ranked by
 * view-specific score. */
export function recallGraph(
	query: GraphRecallQuery,
	options: MnemonGraphOptions = {},
): GraphRecallHit[] {
	const homeDir = options.homeDir ?? runtimeHome();
	const namespace = sanitizeNamespace(options.namespace ?? "default");
	const dir = graphDir(homeDir);
	const files = namespaceFile(dir, namespace);
	if (!existsSync(files.edges)) return [];

	const nodes = nodeIndex(dir, namespace, files);
	const timestamp = now();
	// Filter before scoring; expired edges must not seed 2-hop neighbors.
	const edges = parseLines<StoredGraphEdge>(readLines(files.edges)).filter(
		(edge) => aliveAt(edge, timestamp) && (query.relation === undefined || edge.relation === query.relation),
	);
	if (edges.length === 0) return [];

	const views = query.views?.length ? new Set(query.views) : null;
	const results = new Map<string, GraphRecallHit>();

	const push = (edge: StoredGraphEdge, view: GraphRecallHit["view"], score: number): void => {
		if (!aliveAt(edge, timestamp)) return;
		if (query.relation !== undefined && edge.relation !== query.relation) return;
		if (score <= 0) return;
		const prior = results.get(edge.id);
		if (!prior || prior.score < score) {
			results.set(edge.id, { edge, view, score });
		}
	};

	// entity view: 1-hop, upgraded to 2-hop for a small cause/effect sensemaking.
	if (!views || views.has("entity")) {
		const targets = new Set((query.entities ?? []).map((e) => e.trim()).filter(Boolean));
		if (query.causeDirection && query.entities?.length === 1) {
			const center = query.entities[0].trim();
			const direct = edges.filter((e) => e.from === center || e.to === center);
			const neighbors = new Set<string>();
			for (const e of direct) {
				neighbors.add(e.from);
				neighbors.add(e.to);
			}
			for (const e of edges) {
				if (targets.has(e.from) || targets.has(e.to)) {
					push(e, "entity", query.causeDirection === "causes_of" ? (e.from === center ? 1 : 0.5) : (e.to === center ? 1 : 0.5));
				} else if (neighbors.has(e.from) || neighbors.has(e.to)) {
					// 2-hop: weaker, only when on the causal direction axes.
					if (CAUSAL_RELATIONS.has(e.relation)) push(e, "entity", 0.3);
				}
			}
		} else {
			for (const e of edges) {
				if (targets.has(e.from) || targets.has(e.to)) {
					push(e, "entity", 1);
				}
			}
		}
	}

	// temporal view: newest-first for the window.
	if (!views || views.has("temporal")) {
		const windowed = edges.filter((e) => onTime(e, query)).sort((a, b) => b.at - a.at);
		for (const e of windowed) {
			push(e, "temporal", 1 - Math.min(0.5, (timestamp - e.at) / (30 * 24 * 3600 * 1_000)));
		}
	}

	// semantic view: lexical overlap on node labels + relation + context.
	if (!views || views.has("semantic")) {
		const qTokens = query.query?.trim() ? tokenize(query.query) : undefined;
		if (qTokens?.size) {
			const labelTokens = new Map<string, Set<string>>();
			const relationTokens = new Map<string, Set<string>>();
			const tokensForNode = (id: string): Set<string> => {
				let tokens = labelTokens.get(id);
				if (tokens) return tokens;
				const label = nodes.get(id)?.label;
				// IDs/slugs are searchable even when their display labels differ.
				tokens = tokenize(id + (typeof label === "string" ? " " + label : ""));
				labelTokens.set(id, tokens);
				return tokens;
			};
			const tokensForRelation = (relation: string): Set<string> => {
				let tokens = relationTokens.get(relation);
				if (!tokens) {
					tokens = tokenize(relation);
					relationTokens.set(relation, tokens);
				}
				return tokens;
			};
			for (const e of edges) {
				const score = ngramScore(
					qTokens,
					tokensForNode(e.from),
					tokensForRelation(e.relation),
					tokensForNode(e.to),
					e.context,
				);
				if (score >= 0.15) {
					// Bounded bonus resolves near-equal lexical overlap; coverage dominates.
					push(e, "semantic", score + Math.min(0.025, Math.max(0, e.weight - 1) * 0.01));
				}
			}
		}
	}

	// causal view: follow causal relations in the requested direction.
	if ((!views || views.has("causal")) && query.causeDirection) {
		const [center] = query.entities ?? [];
		if (center) {
			for (const e of edges) {
				if (!CAUSAL_RELATIONS.has(e.relation)) continue;
				if (query.causeDirection === "effects_of" && e.to === center) {
					push(e, "causal", e.weight * 1);
				} else if (query.causeDirection === "causes_of" && e.from === center) {
					push(e, "causal", e.weight * 1);
				}
			}
		}
	}

	const limit = query.limit ?? DEFAULT_LIMIT;
	return [...results.values()]
		.sort((a, b) => b.score - a.score
			|| b.edge.weight - a.edge.weight
			|| b.edge.at - a.edge.at
			|| a.edge.id.localeCompare(b.edge.id))
		.slice(0, limit);
}

/** Bounded causal traversal: "causes" propagates across hops; prevention
 * stays separate so mitigations are never misclassified as causes. */
export function causalTrace(
	entity: string,
	options: MnemonGraphOptions & { maxDepth?: number } = {},
): { causes: StoredGraphEdge[]; effects: StoredGraphEdge[]; mitigations: StoredGraphEdge[] } {
	const empty = { causes: [], effects: [], mitigations: [] };
	const homeDir = options.homeDir ?? runtimeHome();
	const namespace = sanitizeNamespace(options.namespace ?? "default");
	const files = namespaceFile(graphDir(homeDir), namespace);
	if (!existsSync(files.edges)) return empty;

	const timestamp = now();
	const edges = parseLines<StoredGraphEdge>(readLines(files.edges))
		.filter((edge) => aliveAt(edge, timestamp));
	const ids = new Set<string>(parseLines<GraphNode>(readLines(files.nodes)).map((n) => n.id));
	for (const edge of edges) {
		ids.add(edge.from);
		ids.add(edge.to);
	}
	const slug = entity.trim().toLowerCase().replace(/[^a-z0-9çğıöşü]+/g, "-").replace(/^-|-$/g, "");
	const target = ids.has(entity) ? entity : ids.has(slug) ? slug : entity;
	const depth = Math.max(1, Math.min(5, Number.isFinite(options.maxDepth)
		? Math.trunc(options.maxDepth!) : 3));
	const rank = (a: StoredGraphEdge, b: StoredGraphEdge): number =>
		b.weight - a.weight || b.at - a.at || a.id.localeCompare(b.id);

	const traverse = (upstream: boolean): { found: StoredGraphEdge[]; entities: Set<string> } => {
		const adjacency = new Map<string, StoredGraphEdge[]>();
		for (const e of edges) {
			if (e.relation !== "causes") continue;
			const key = upstream ? e.to : e.from;
			const list = adjacency.get(key);
			if (list) list.push(e);
			else adjacency.set(key, [e]);
		}
		const visitedNodes = new Set([target]);
		const found = new Map<string, { edge: StoredGraphEdge; hop: number }>();
		const queue: Array<{ id: string; hop: number }> = [{ id: target, hop: 0 }];
		for (let i = 0; i < queue.length; i++) {
			const current = queue[i]!;
			if (current.hop >= depth) continue;
			for (const e of adjacency.get(current.id) ?? []) {
				const next = upstream ? e.from : e.to;
				// Do not interpret a cycle back into the starting point as a cause.
				if (next === target) continue;
				if (!found.has(e.id)) found.set(e.id, { edge: e, hop: current.hop + 1 });
				if (!visitedNodes.has(next)) {
					visitedNodes.add(next);
					queue.push({ id: next, hop: current.hop + 1 });
				}
			}
		}
		const ordered = [...found.values()]
			.sort((a, b) => a.hop - b.hop || rank(a.edge, b.edge))
			.map(({ edge }) => edge);
		return { found: ordered, entities: visitedNodes };
	};
	const upstream = traverse(true);
	const downstream = traverse(false);
	const mitigations = edges.filter((e) => e.relation === "prevents"
		&& (e.from === target || e.to === target || upstream.entities.has(e.to)));
	const seenMitigations = new Set<string>();
	const orderedMitigations = mitigations
		.filter((edge) => {
			if (seenMitigations.has(edge.id)) return false;
			seenMitigations.add(edge.id);
			return true;
		})
		.sort((a, b) => {
			const directA = a.from === target || a.to === target ? 1 : 0;
			const directB = b.from === target || b.to === target ? 1 : 0;
			return directB - directA || rank(a, b);
		});
	return { causes: upstream.found, effects: downstream.found, mitigations: orderedMitigations };
}

/** Drop every edge/node of a namespace. Returns true if the store existed. */
export function clearGraph(
	options: MnemonGraphOptions = {},
): boolean {
	const homeDir = options.homeDir ?? runtimeHome();
	const namespace = sanitizeNamespace(options.namespace ?? "default");
	const dir = graphDir(homeDir);
	const files = namespaceFile(dir, namespace);
	return withDirLock(join(dir, "." + namespace + ".lock"), () => {
		const existed = existsSync(files.edges) || existsSync(files.nodes);
		for (const path of [files.nodes, files.edges]) {
			try {
				rmSync(path, { force: true });
			} catch {
				// best effort
			}
		}
		return existed;
	});
}

/** Byte-total of a namespace store, for eviction telemetry. */
export function graphNamespaceBytes(
	namespace: string,
	homeDir: string = runtimeHome(),
): number {
	const files = namespaceFile(graphDir(homeDir), sanitizeNamespace(namespace));
	let total = 0;
	for (const path of [files.nodes, files.edges]) {
		try {
			total += statSync(path).size;
		} catch {
			// file absent
		}
	}
	return total;
}
