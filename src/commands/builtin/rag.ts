import type { PromptCommand } from "../types.ts";

// /rag <query> — RAG skill: queries and summarizes codebase knowledge using
// the mnemonics_retrieve + mnemonics_bm25 tools. Makes a model call and
// reaches the mnemonics MCP server. Zero new infra, packages the existing tool.
//
// Adapted from the VoltAgent RAG skill pattern: "retrieve, rerank, summarize".
// /rag "auth flow" → mnemonics_retrieve("auth flow") + bm25("auth") → summary.

export const ragCommand: PromptCommand = {
	type: "prompt",
	name: "rag",
	description:
		"RAG query: search codebase memory via mnemonics (semantic + keyword), rerank, and summarize findings.",
	async execute(input, ctx) {
		const query = input.args.join(" ").trim();
		if (!query) {
			return {
				prompt:
					"RAG query is empty. Usage: /rag <query>. Example: /rag how does auth work",
			};
		}

		return {
			prompt: [
				`RAG query: "${query}"`,
				"",
				"## Steps",
				"",
				"1. Call mnemonics_retrieve with this query (top_k=10, hybrid=true) for semantic search.",
				"2. Call mnemonics_bm25 with key terms from the query (top_k=5) for keyword search.",
				"3. Merge and deduplicate results by memory id.",
				"4. Rerank by relevance: semantic score + keyword score + recency.",
				"5. Summarize the top findings in 3-5 bullet points.",
				"",
				"## Output format",
				"```",
				`RAG: "${query}"`,
				"",
				"Findings (top 5, ranked):",
				"1. <relevance> <memory id> <one-line summary>",
				"2. ...",
				"",
				"Summary: <2-3 sentence synthesis of what was found>",
				"```",
				"",
				"If mnemonics is not available or returns nothing, say so honestly.",
				"Do not fabricate findings. Empty results are valid.",
			].join("\n"),
			additionalContext: `Session: ${ctx.sessionId}, cwd: ${ctx.cwd}, model: ${ctx.model}`,
		};
	},
};
