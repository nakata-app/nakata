import type { ProgressState } from "./semantic-progress.ts";

/** Bounded directed graph of previously observed execution states. */
export interface CausalMemory {
	nodes: Map<string, number>;
	edges: Map<string, number>;
	last?: string;
	/** Cached outgoing edges; optional for compatibility with older memories. */
	outgoing?: Map<string, Set<string>>;
}

export interface CausalSignal {
	cycle: boolean;
	cycleLength?: number;
	repeatedNode: boolean;
	edgeCount: number;
	unexplored: boolean;
	reason: string;
}

export function createCausalMemory(): CausalMemory {
	return { nodes: new Map(), edges: new Map(), outgoing: new Map() };
}

function outgoingEdges(memory: CausalMemory): Map<string, Set<string>> {
	if (memory.outgoing) return memory.outgoing;
	const outgoing = new Map<string, Set<string>>();
	for (const key of memory.edges.keys()) {
		const separator = key.indexOf("->");
		if (separator < 0) continue;
		const from = key.slice(0, separator);
		const to = key.slice(separator + 2);
		const neighbors = outgoing.get(from) ?? new Set<string>();
		neighbors.add(to);
		outgoing.set(from, neighbors);
	}
	memory.outgoing = outgoing;
	return outgoing;
}

/** Shortest observed directed path, bounded to six edges. */
function reachableHops(outgoing: Map<string, Set<string>>, start: string, goal: string, maxDepth = 6): number | undefined {
	const seen = new Set([start]);
	const queue: Array<{ node: string; depth: number }> = [{ node: start, depth: 0 }];
	for (let index = 0; index < queue.length; index++) {
		const { node, depth } = queue[index]!;
		if (depth >= maxDepth) continue;
		for (const next of outgoing.get(node) ?? []) {
			if (next === goal) return depth + 1;
			if (!seen.has(next)) {
				seen.add(next);
				queue.push({ node: next, depth: depth + 1 });
			}
		}
	}
	return undefined;
}

export function observeCausalTransition(memory: CausalMemory, state: ProgressState): CausalSignal {
	const node = `${state.intentDigest}:${state.evidenceDigest}`;
	const previous = memory.last;
	const repeatedNode = memory.nodes.has(node);
	const edge = previous ? `${previous}->${node}` : "";
	const edgeCount = edge ? (memory.edges.get(edge) ?? 0) + 1 : 0;
	const outgoing = outgoingEdges(memory);
	if (edge && previous) {
		memory.edges.set(edge, edgeCount);
		const neighbors = outgoing.get(previous) ?? new Set<string>();
		neighbors.add(node);
		outgoing.set(previous, neighbors);
	}
	memory.nodes.set(node, (memory.nodes.get(node) ?? 0) + 1);
	const hops = previous && previous !== node && repeatedNode
		? reachableHops(outgoing, node, previous)
		: undefined;
	const cycle = hops !== undefined;
	const unexplored = !repeatedNode;
	memory.last = node;
	return {
		cycle,
		...(cycle ? { cycleLength: hops + 1 } : {}),
		repeatedNode,
		edgeCount,
		unexplored,
		reason: cycle
			? "execution graph returned through a previously traversed directed cycle"
			: repeatedNode
				? "execution returned to an already observed causal state"
				: "execution reached a new causal state",
	};
}
