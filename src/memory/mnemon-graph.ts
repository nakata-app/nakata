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
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeSync,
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

interface FileStatStamp {
	exists: boolean;
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
}

interface SemanticEdgeEntry {
	edge: StoredGraphEdge;
	fromTokens: Set<string>;
	relationTokens: Set<string>;
	toTokens: Set<string>;
	contextTokens?: Set<string>;
}

interface SemanticIndex {
	nodeTokens: Map<string, Set<string>>;
	relationTokens: Map<string, Set<string>>;
	entries: SemanticEdgeEntry[];
	inverted: Map<string, number[]>;
}

interface CachedGraph {
	nodesStat: FileStatStamp;
	edgesStat: FileStatStamp;
	nodes: Map<string, GraphNode>;
	nodesList: GraphNode[];
	edges: StoredGraphEdge[];
	edgesMap: Map<string, StoredGraphEdge>;
	rawEdgeLines: number;
	edgesByAtDesc: StoredGraphEdge[] | null;
	byEntity: Map<string, StoredGraphEdge[]> | null;
	causalOut: Map<string, StoredGraphEdge[]> | null;
	causalIn: Map<string, StoredGraphEdge[]> | null;
	semantic: SemanticIndex | null;
}

const MAX_GRAPH_CACHE_NAMESPACES = 64;
const graphCache = new Map<string, CachedGraph>();

function graphCacheKey(dir: string, namespace: string): string {
	return `${dir}\0${namespace}`;
}

function getFileStamp(path: string): FileStatStamp {
	const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) {
		return { exists: false, dev: 0n, ino: 0n, size: 0n, mtimeNs: 0n, ctimeNs: 0n };
	}
	return {
		exists: true,
		dev: st.dev,
		ino: st.ino,
		size: st.size,
		mtimeNs: st.mtimeNs,
		ctimeNs: st.ctimeNs,
	};
}

function stampEquals(a: FileStatStamp, b: FileStatStamp): boolean {
	return (
		a.exists === b.exists &&
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs
	);
}

function setCachedGraph(key: string, entry: CachedGraph): void {
	if (graphCache.has(key)) {
		graphCache.delete(key);
	} else if (graphCache.size >= MAX_GRAPH_CACHE_NAMESPACES) {
		const oldest = graphCache.keys().next().value;
		if (oldest !== undefined) graphCache.delete(oldest);
	}
	graphCache.set(key, entry);
}

function invalidateDerivedIndexes(entry: CachedGraph): void {
	entry.edgesByAtDesc = null;
	entry.byEntity = null;
	entry.causalOut = null;
	entry.causalIn = null;
	entry.semantic = null;
}

function loadGraphCached(dir: string, namespace: string, files: { nodes: string; edges: string }): CachedGraph {
	const key = graphCacheKey(dir, namespace);
	const nodesStat = getFileStamp(files.nodes);
	const edgesStat = getFileStamp(files.edges);
	const cached = graphCache.get(key);
	if (cached && stampEquals(cached.nodesStat, nodesStat) && stampEquals(cached.edgesStat, edgesStat)) {
		return cached;
	}

	const rawNodeLines = readLines(files.nodes);
	const rawEdgeLinesArr = readLines(files.edges);
	const nodesList = parseLines<GraphNode>(rawNodeLines);
	const nodes = new Map<string, GraphNode>();
	for (const n of nodesList) nodes.set(n.id, n);
	const edges = parseLines<StoredGraphEdge>(rawEdgeLinesArr);
	const edgesMap = new Map<string, StoredGraphEdge>();
	for (const e of edges) edgesMap.set(e.id, e);

	const entry: CachedGraph = {
		nodesStat,
		edgesStat,
		nodes,
		nodesList,
		edges,
		edgesMap,
		rawEdgeLines: rawEdgeLinesArr.length,
		edgesByAtDesc: null,
		byEntity: null,
		causalOut: null,
		causalIn: null,
		semantic: null,
	};
	setCachedGraph(key, entry);
	return entry;
}

/** Public node accessor so callers (tools, formatting) can resolve labels. */
export function graphNodes(
	namespace: string,
	homeDir: string = runtimeHome(),
): GraphNode[] {
	const ns = sanitizeNamespace(namespace);
	const dir = graphDir(homeDir);
	const files = namespaceFile(dir, ns);
	return loadGraphCached(dir, ns, files).nodesList;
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

function appendJsonlLines(path: string, lines: string[]): FileStatStamp | null {
	if (lines.length === 0) return getFileStamp(path);
	const st = lstatSync(path, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return null;
	const flags = constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(path, flags, 0o600);
	try {
		const buf = Buffer.from(`${lines.join("\n")}\n`, "utf8");
		let offset = 0;
		while (offset < buf.length) {
			const written = writeSync(fd, buf, offset, buf.length - offset);
			if (written <= 0) throw new Error(`short append on ${path}`);
			offset += written;
		}
		const post = fstatSync(fd, { bigint: true });
		return {
			exists: true,
			dev: post.dev,
			ino: post.ino,
			size: post.size,
			mtimeNs: post.mtimeNs,
			ctimeNs: post.ctimeNs,
		};
	} finally {
		closeSync(fd);
	}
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
		const cached = loadGraphCached(dir, namespace, files);
		const existingNodes = new Map(cached.nodes);
		const existingEdges = new Map(cached.edgesMap);

		let nodesAdded = 0;
		const createdIds = new Set<string>();
		const addedNodes: GraphNode[] = [];
		const timestamp = now();
		for (const node of nodes) {
			const id = node.id.trim();
			if (!id) continue;
			const prior = existingNodes.get(id);
			if (!prior) {
				const created: GraphNode & { first_seen?: number } = {
					id,
					label: node.label.trim() || id,
					kind: node.kind?.trim() || undefined,
					first_seen: timestamp,
				};
				existingNodes.set(id, created);
				createdIds.add(id);
				addedNodes.push(created);
				nodesAdded += 1;
			} else if (node.label.trim() && node.label.trim() !== prior.label) {
				// Keep the first label; relations are the durable part of the graph.
			}
		}

		let edgesWritten = 0;
		let edgesDropped = 0;
		let overwritesExistingEdge = false;
		const addedEdges: StoredGraphEdge[] = [];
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
			if (existingEdges.has(id)) {
				overwritesExistingEdge = true;
			}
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
			addedEdges.push(stored);
			edgesWritten += 1;
		}

		const key = graphCacheKey(dir, namespace);
		const canAppendFast =
			cached.nodesStat.exists &&
			cached.edgesStat.exists &&
			!overwritesExistingEdge &&
			cached.rawEdgeLines + addedEdges.length <= MAX_EDGES_PER_NAMESPACE;

		if (canAppendFast) {
			const newNodeLines = addedNodes.map((n) => JSON.stringify(n));
			const newEdgeLines = addedEdges.map((e) => JSON.stringify(e));
			const postNodesStat = appendJsonlLines(files.nodes, newNodeLines);
			const postEdgesStat = appendJsonlLines(files.edges, newEdgeLines);
			if (postNodesStat && postEdgesStat) {
				for (const n of addedNodes) {
					cached.nodes.set(n.id, n);
					cached.nodesList.push(n);
				}
				for (const e of addedEdges) {
					cached.edges.push(e);
					cached.edgesMap.set(e.id, e);
				}
				cached.rawEdgeLines += addedEdges.length;
				cached.nodesStat = postNodesStat;
				cached.edgesStat = postEdgesStat;
				invalidateDerivedIndexes(cached);
				result = { nodesAdded, edgesWritten, edgesDropped };
				return;
			}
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

		const nextNodesMap = new Map<string, GraphNode>();
		for (const n of keptNodes) nextNodesMap.set(n.id, n);
		const nextEdgesMap = new Map<string, StoredGraphEdge>();
		for (const e of ordered) nextEdgesMap.set(e.id, e);

		setCachedGraph(key, {
			nodesStat: getFileStamp(files.nodes),
			edgesStat: getFileStamp(files.edges),
			nodes: nextNodesMap,
			nodesList: keptNodes,
			edges: ordered,
			edgesMap: nextEdgesMap,
			rawEdgeLines: ordered.length,
			edgesByAtDesc: null,
			byEntity: null,
			causalOut: null,
			causalIn: null,
			semantic: null,
		});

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

function aliveAt(edge: StoredGraphEdge, at: number): boolean {
	return edge.valid_until === undefined || at <= edge.valid_until;
}

const SIMPLE_LOWER_TEXT_RE = /^[a-z0-9 ]+$/;
const NON_ASCII_OR_I_RE = /[Iİ\u0307çğıöşüÇĞÖŞÜ]/;
const ASCII_ONLY_RE = /^[\x00-\x7F]+$/;
const UPPERCASE_ASCII_RE = /[A-Z]/;
const WORD_MATCH_RE = /[A-Za-z0-9_çğıöşüÇĞİÖŞÜ\u0307]+/g;

function tokenize(text: string): Set<string> {
	const tokens = new Set<string>();
	if (SIMPLE_LOWER_TEXT_RE.test(text)) {
		for (const part of text.split(" ")) {
			if (part.length >= 2) tokens.add(part);
		}
		return tokens;
	}
	const add = (raw: string): void => {
		if (!NON_ASCII_OR_I_RE.test(raw)) {
			if (raw.length < 2) return;
			tokens.add(raw.toLowerCase());
			return;
		}
		// Preserve Turkish dotless-I casing, including decomposed dotted-I.
		const normalized = raw
			.replace(/I\u0307/g, "İ")
			.replace(/İ/g, "i")
			.replace(/I/g, "ı")
			.toLowerCase()
			.replace(/\u0307/g, "");
		if (normalized.length < 2) return;
		tokens.add(normalized);
		if (ASCII_ONLY_RE.test(raw)) {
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
	const words = text.match(WORD_MATCH_RE) ?? [];
	for (const word of words) {
		const segments = word.includes("_") ? word.split(/_+/) : [word];
		for (const segment of segments) {
			if (!segment) continue;
			add(segment);
			if (!UPPERCASE_ASCII_RE.test(segment)) continue;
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
function ngramScoreWithTokens(
	queryTokens: ReadonlySet<string>,
	fromTokens: ReadonlySet<string>,
	relationTokens: ReadonlySet<string>,
	toTokens: ReadonlySet<string>,
	contextTokens?: ReadonlySet<string>,
): number {
	let hits = 0;
	for (const token of queryTokens) {
		if (fromTokens.has(token) || relationTokens.has(token) || toTokens.has(token)) hits++;
		if (contextTokens?.has(token)) hits++;
	}
	return hits / queryTokens.size;
}

function getByEntityIndex(graph: CachedGraph): Map<string, StoredGraphEdge[]> {
	if (graph.byEntity) return graph.byEntity;
	const byEntity = new Map<string, StoredGraphEdge[]>();
	const addEdge = (entity: string, edge: StoredGraphEdge): void => {
		let list = byEntity.get(entity);
		if (!list) {
			list = [edge];
			byEntity.set(entity, list);
		} else {
			list.push(edge);
		}
	};
	for (const e of graph.edges) {
		addEdge(e.from, e);
		if (e.to !== e.from) addEdge(e.to, e);
	}
	graph.byEntity = byEntity;
	return byEntity;
}

function getEdgesByAtDesc(graph: CachedGraph): StoredGraphEdge[] {
	if (graph.edgesByAtDesc) return graph.edgesByAtDesc;
	graph.edgesByAtDesc = [...graph.edges].sort((a, b) => b.at - a.at);
	return graph.edgesByAtDesc;
}

function getCausalIndexes(graph: CachedGraph): {
	out: Map<string, StoredGraphEdge[]>;
	in: Map<string, StoredGraphEdge[]>;
} {
	if (graph.causalOut && graph.causalIn) {
		return { out: graph.causalOut, in: graph.causalIn };
	}
	const out = new Map<string, StoredGraphEdge[]>();
	const inc = new Map<string, StoredGraphEdge[]>();
	for (const e of graph.edges) {
		if (!CAUSAL_RELATIONS.has(e.relation)) continue;
		let outList = out.get(e.from);
		if (!outList) {
			outList = [e];
			out.set(e.from, outList);
		} else {
			outList.push(e);
		}
		let inList = inc.get(e.to);
		if (!inList) {
			inList = [e];
			inc.set(e.to, inList);
		} else {
			inList.push(e);
		}
	}
	graph.causalOut = out;
	graph.causalIn = inc;
	return { out, in: inc };
}

function getSemanticIndex(graph: CachedGraph): SemanticIndex {
	if (graph.semantic) return graph.semantic;
	const nodeTokens = new Map<string, Set<string>>();
	const relationTokens = new Map<string, Set<string>>();
	const inverted = new Map<string, number[]>();
	const entries: SemanticEdgeEntry[] = new Array(graph.edges.length);

	const tokensForNode = (id: string): Set<string> => {
		let tokens = nodeTokens.get(id);
		if (tokens) return tokens;
		const label = graph.nodes.get(id)?.label;
		tokens = tokenize(id + (typeof label === "string" ? " " + label : ""));
		nodeTokens.set(id, tokens);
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

	const seenTokenForEdge = new Set<string>();
	const indexToken = (token: string, edgeIndex: number): void => {
		if (seenTokenForEdge.has(token)) return;
		seenTokenForEdge.add(token);
		let list = inverted.get(token);
		if (!list) {
			list = [edgeIndex];
			inverted.set(token, list);
		} else {
			list.push(edgeIndex);
		}
	};

	for (let i = 0; i < graph.edges.length; i++) {
		const edge = graph.edges[i]!;
		const fromT = tokensForNode(edge.from);
		const relT = tokensForRelation(edge.relation);
		const toT = tokensForNode(edge.to);
		const ctxT = edge.context ? tokenize(edge.context) : undefined;
		entries[i] = {
			edge,
			fromTokens: fromT,
			relationTokens: relT,
			toTokens: toT,
			contextTokens: ctxT,
		};
		seenTokenForEdge.clear();
		for (const t of fromT) indexToken(t, i);
		for (const t of relT) indexToken(t, i);
		for (const t of toT) indexToken(t, i);
		if (ctxT) for (const t of ctxT) indexToken(t, i);
	}

	const sem: SemanticIndex = { nodeTokens, relationTokens, entries, inverted };
	graph.semantic = sem;
	return sem;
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

	const graph = loadGraphCached(dir, namespace, files);
	if (graph.edges.length === 0) return [];
	const timestamp = now();
	const relationFilter = query.relation;

	const views = query.views?.length ? new Set(query.views) : null;
	const results = new Map<string, GraphRecallHit>();

	const push = (edge: StoredGraphEdge, view: GraphRecallHit["view"], score: number): void => {
		if (!aliveAt(edge, timestamp)) return;
		if (relationFilter !== undefined && edge.relation !== relationFilter) return;
		if (score <= 0) return;
		const prior = results.get(edge.id);
		if (!prior || prior.score < score) {
			results.set(edge.id, { edge, view, score });
		}
	};

	// entity view: 1-hop, upgraded to 2-hop for a small cause/effect sensemaking.
	if (!views || views.has("entity")) {
		const targets = new Set((query.entities ?? []).map((e) => e.trim()).filter(Boolean));
		if (targets.size > 0) {
			const byEntity = getByEntityIndex(graph);
			if (query.causeDirection && query.entities?.length === 1) {
				const center = query.entities[0]!.trim();
				const centerEdges = byEntity.get(center) ?? [];
				const neighbors = new Set<string>();
				for (const e of centerEdges) {
					if (!aliveAt(e, timestamp)) continue;
					if (relationFilter !== undefined && e.relation !== relationFilter) continue;
					neighbors.add(e.from);
					neighbors.add(e.to);
					push(e, "entity", query.causeDirection === "causes_of" ? (e.from === center ? 1 : 0.5) : (e.to === center ? 1 : 0.5));
				}
				for (const neighbor of neighbors) {
					for (const e of byEntity.get(neighbor) ?? []) {
						if (targets.has(e.from) || targets.has(e.to)) continue;
						if (CAUSAL_RELATIONS.has(e.relation)) push(e, "entity", 0.3);
					}
				}
			} else {
				for (const target of targets) {
					for (const e of byEntity.get(target) ?? []) {
						push(e, "entity", 1);
					}
				}
			}
		}
	}

	// temporal view: newest-first for the window.
	if (!views || views.has("temporal")) {
		const ordered = getEdgesByAtDesc(graph);
		for (const e of ordered) {
			if (query.after !== undefined && e.at < query.after) break;
			if (!aliveAt(e, timestamp)) continue;
			if (relationFilter !== undefined && e.relation !== relationFilter) continue;
			if (query.before !== undefined && e.at > query.before) continue;
			push(e, "temporal", 1 - Math.min(0.5, (timestamp - e.at) / (30 * 24 * 3600 * 1_000)));
		}
	}

	// semantic view: lexical overlap on node labels + relation + context.
	if (!views || views.has("semantic")) {
		const qTokens = query.query?.trim() ? tokenize(query.query) : undefined;
		if (qTokens?.size) {
			const sem = getSemanticIndex(graph);
			const seen = new Uint8Array(sem.entries.length);
			for (const token of qTokens) {
				const list = sem.inverted.get(token);
				if (!list) continue;
				for (let i = 0; i < list.length; i++) {
					const idx = list[i]!;
					if (seen[idx]) continue;
					seen[idx] = 1;
					const item = sem.entries[idx]!;
					const e = item.edge;
					if (!aliveAt(e, timestamp)) continue;
					if (relationFilter !== undefined && e.relation !== relationFilter) continue;
					const score = ngramScoreWithTokens(
						qTokens,
						item.fromTokens,
						item.relationTokens,
						item.toTokens,
						item.contextTokens,
					);
					if (score >= 0.15) {
						// Bounded bonus resolves near-equal lexical overlap; coverage dominates.
						push(e, "semantic", score + Math.min(0.025, Math.max(0, e.weight - 1) * 0.01));
					}
				}
			}
		}
	}

	// causal view: follow causal relations in the requested direction.
	if ((!views || views.has("causal")) && query.causeDirection) {
		const [center] = query.entities ?? [];
		if (center) {
			const causal = getCausalIndexes(graph);
			const list = query.causeDirection === "effects_of"
				? (causal.in.get(center) ?? [])
				: (causal.out.get(center) ?? []);
			for (const e of list) {
				push(e, "causal", e.weight * 1);
			}
		}
	}

	const limit = query.limit ?? DEFAULT_LIMIT;
	return [...results.values()]
		.sort((a, b) => b.score - a.score
			|| b.edge.weight - a.edge.weight
			|| b.edge.at - a.edge.at
			|| (a.edge.id < b.edge.id ? -1 : a.edge.id > b.edge.id ? 1 : 0))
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
	const dir = graphDir(homeDir);
	const files = namespaceFile(dir, namespace);
	if (!existsSync(files.edges)) return empty;

	const graph = loadGraphCached(dir, namespace, files);
	const timestamp = now();
	const edges = graph.edges.filter((edge) => aliveAt(edge, timestamp));
	const ids = new Set<string>(graph.nodes.keys());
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
		graphCache.delete(graphCacheKey(dir, namespace));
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
