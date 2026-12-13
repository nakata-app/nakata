// Mnemon tool: the remember / recall surface of the knowledge-graph layer.
// The model keeps structured memory as typed triples (entities + edges with
// time, validity and evidence) so the harness can answer temporal, entity,
// causal and semantic questions that flat facts cannot. Writes are scoped to
// the caller-supplied (or profile-derived) namespace and capped per store.
import type { Tool, ToolContext, ToolResultData } from "./types.ts";
import {
	causalTrace,
	clearGraph,
	graphDefaultNamespace,
	graphNodes,
	recallGraph,
	rememberGraph,
	type GraphEdgeInput,
	type GraphNode,
	type GraphRecallHit,
} from "../memory/mnemon-graph.ts";

function fmtHits(hits: GraphRecallHit[], nodes: Map<string, GraphNode>): string {
	if (hits.length === 0) return "no related edges found";
	const lines = hits.map((h) => {
		const from = nodes.get(h.edge.from)?.label ?? h.edge.from;
		const to = nodes.get(h.edge.to)?.label ?? h.edge.to;
		const when = new Date(h.edge.at).toISOString().slice(0, 10);
		const ctx = h.edge.context ? ` — ${h.edge.context}` : "";
		return `  [${h.view}] ${h.score.toFixed(2)} ${from} ${h.edge.relation} ${to} (${when})${ctx}`;
	});
	return lines.join("\n");
}

export const mnemonTool: Tool = {
	name: "Mnemon",
	description:
		"Structured memory graph: remember typed facts (entities + relation edges) " +
		"and recall them across four views — temporal (by time/validity), entity " +
		"(neighbors of one or more entities), causal (causes/effects, e.g. " +
		"causes, blocks, enables, depends_on), semantic (free-text match on labels " +
		"and evidence). Use this for durable cause/effect, dependency and timeline " +
		"knowledge that flat facts cannot express. actions: 'remember' (add " +
		"entities + edges), 'recall' (query one or more views), 'trace' (causal " +
		"causes/effects of one entity), 'clear' (delete a namespace). Edges whose " +
		"endpoint entity does not exist are dropped; stores are capped so the " +
		"oldest edges are forgotten automatically. Optional 'namespace' defaults " +
		"to the active profile.",
	inputSchema: {
		type: "object",
		properties: {
			action: {
				type: "string",
				enum: ["remember", "recall", "trace", "clear"],
				description: "What to do with the memory graph.",
			},
			namespace: {
				type: "string",
				description:
					"Optional graph namespace (letters, digits, dot, dash, underscore). Defaults to the active profile.",
			},
			entities: {
				type: "array",
				items: {
					type: "object",
					properties: {
						id: { type: "string", description: "Canonical stable id (slug)" },
						label: { type: "string", description: "Display label" },
						kind: { type: "string", description: "Optional type: person, project, tool, event, concept, ..." },
					},
					required: ["id", "label"],
					additionalProperties: false,
				},
				description: "remember: entities to upsert",
			},
			edges: {
				type: "array",
				items: {
					type: "object",
					properties: {
						from: { type: "string", description: "Source entity id" },
						to: { type: "string", description: "Target entity id" },
						relation: { type: "string", description: "e.g. causes, blocks, enables, depends_on, powers, fixes, related_to" },
						at: { type: "number", description: "Observed time in epoch ms (default now)" },
						valid_until: { type: "number", description: "Optional TTL: after this epoch ms the edge is forgotten" },
						context: { type: "string", description: "Optional evidence sentence" },
						weight: { type: "number", description: "Confidence 0..1 (default 1)" },
					},
					required: ["from", "to", "relation"],
					additionalProperties: false,
				},
				description: "remember: typed edges between the given entities",
			},
			entities_query: {
				type: "array",
				items: { type: "string" },
				description: "recall/trace: entity ids to center the query on",
			},
			views: {
				type: "array",
				items: { type: "string", enum: ["temporal", "entity", "causal", "semantic"] },
				description: "recall: views to run (default all)",
			},
			relation: { type: "string", description: "recall: only edges with this relation" },
			query: { type: "string", description: "recall: free-text match for the semantic view" },
			before: { type: "number", description: "recall: only edges observed at or before this epoch ms" },
			after: { type: "number", description: "recall: only edges observed at or after this epoch ms" },
			cause_direction: {
				type: "string",
				enum: ["effects_of", "causes_of"],
				description: "recall: which causal direction to follow from entities_query",
			},
			limit: { type: "number", description: "recall: max hits (default 8)" },
		},
		required: ["action"],
		additionalProperties: false,
	},
	readOnly: false,

	async execute(
		input: Record<string, unknown>,
		_ctx: ToolContext,
	): Promise<ToolResultData> {
		const action = typeof input.action === "string" ? input.action : "";
		const namespace =
			typeof input.namespace === "string" && input.namespace.trim()
				? input.namespace.trim()
				: graphDefaultNamespace();

		const entitiesIn =
			Array.isArray(input.entities)
				? (input.entities as Array<Record<string, unknown>>)
				: [];

		if (action === "remember") {
			const nodes: GraphNode[] = [];
			for (const raw of entitiesIn) {
				const id = typeof raw.id === "string" ? raw.id.trim() : "";
				const label = typeof raw.label === "string" ? raw.label.trim() : "";
				if (!id || !label) continue;
				nodes.push({
					id,
					label,
					kind: typeof raw.kind === "string" && raw.kind.trim() ? raw.kind.trim() : undefined,
				});
			}

			const edgesInput =
				Array.isArray(input.edges)
					? (input.edges as Array<Record<string, unknown>>)
					: [];
			const edges: GraphEdgeInput[] = [];
			for (const raw of edgesInput) {
				const from = typeof raw.from === "string" ? raw.from.trim() : "";
				const to = typeof raw.to === "string" ? raw.to.trim() : "";
				const relation = typeof raw.relation === "string" ? raw.relation.trim() : "";
				if (!from || !to || !relation) continue;
				edges.push({
					from,
					to,
					relation,
					at: typeof raw.at === "number" ? raw.at : undefined,
					valid_until: typeof raw.valid_until === "number" ? raw.valid_until : undefined,
					context: typeof raw.context === "string" ? raw.context.trim() || undefined : undefined,
					weight: typeof raw.weight === "number" ? raw.weight : undefined,
				});
			}

			if (nodes.length === 0 && edges.length === 0) {
				return { content: "remember needs at least one entity or edge", isError: true };
			}

			try {
				const res = rememberGraph(nodes, edges, { namespace });
				return {
					content:
						`graph '${namespace}': +${res.nodesAdded} nodes, +${res.edgesWritten} edges` +
						(res.edgesDropped ? `, ${res.edgesDropped} edges dropped (unknown endpoint)` : ""),
				};
			} catch (err) {
				return { content: err instanceof Error ? err.message : String(err), isError: true };
			}
		}

		if (action === "recall" || action === "trace") {
			const entitiesQuery = (
				Array.isArray(input.entities_query)
					? (input.entities_query as Array<unknown>).filter((e): e is string => typeof e === "string")
					: []
			).map((e) => e.trim()).filter(Boolean);
			const views = Array.isArray(input.views)
				? (input.views as Array<unknown>).filter(
						(v): v is "temporal" | "entity" | "causal" | "semantic" =>
							typeof v === "string" &&
							["temporal", "entity", "causal", "semantic"].includes(v),
					)
				: undefined;

			try {
				if (action === "trace" && entitiesQuery.length === 1) {
					const { causes, effects } = causalTrace(entitiesQuery[0], { namespace });
					if (causes.length === 0 && effects.length === 0) {
						return { content: `no causal edges for '${entitiesQuery[0]}'` };
					}
					const lines: string[] = [];
					if (causes.length) {
						lines.push("why it happens (incoming):");
						for (const e of causes) lines.push(`  ${e.from} ${e.relation} ${e.to}${e.context ? ` — ${e.context}` : ""}`);
					}
					if (effects.length) {
						lines.push("what it leads to (outgoing):");
						for (const e of effects) lines.push(`  ${e.from} ${e.relation} ${e.to}${e.context ? ` — ${e.context}` : ""}`);
					}
					return { content: lines.join("\n") };
				}

				const hits = recallGraph(
					{
						entities: entitiesQuery,
						views,
						relation: typeof input.relation === "string" && input.relation.trim() ? input.relation.trim() : undefined,
						query: typeof input.query === "string" && input.query.trim() ? input.query.trim() : undefined,
						before: typeof input.before === "number" ? input.before : undefined,
						after: typeof input.after === "number" ? input.after : undefined,
						causeDirection: input.cause_direction === "effects_of" || input.cause_direction === "causes_of"
							? input.cause_direction
							: undefined,
						limit: typeof input.limit === "number" ? input.limit : undefined,
					},
					{ namespace },
				);
				const labels = new Map(graphNodes(namespace).map((n) => [n.id, n]));
				const body = fmtHits(hits, labels);
				return { content: `graph '${namespace}' recall:\n${body}` };
			} catch (err) {
				return { content: err instanceof Error ? err.message : String(err), isError: true };
			}
		}

		if (action === "clear") {
			try {
				clearGraph({ namespace });
				return { content: `graph '${namespace}' cleared` };
			} catch (err) {
				return { content: err instanceof Error ? err.message : String(err), isError: true };
			}
		}

		return {
			content: `unknown action '${action}': use remember, recall, trace, or clear`,
			isError: true,
		};
	},
};
