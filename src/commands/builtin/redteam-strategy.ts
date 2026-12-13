import type { LocalCommand } from "../types.ts";

const USAGE = [
	"/redteam-strategy status",
	"/redteam-strategy approve <candidateId>",
	"/redteam-strategy reject <candidateId>",
].join("\n");

export const redteamStrategyCommand: LocalCommand = {
	type: "local",
	name: "redteam-strategy",
	description:
		"Inspect or explicitly approve/reject a hidden-evaluated Red Team strategy candidate. User-only; not exposed through the model SlashCommand tool.",
	async execute(input, ctx) {
		try {
			const [
				{ redTeamStrategyPath, redTeamStrategyScope },
				{ RedTeamStrategyStore },
				{
					approvePendingStrategyCandidate,
					readPendingStrategyCandidate,
					rejectPendingStrategyCandidate,
				},
			] = await Promise.all([
				import("../../redteam/campaign-runs.ts"),
				import("../../redteam/strategy-learning.ts"),
				import("../../redteam/strategy-evaluator.ts"),
			]);
			const scope = redTeamStrategyScope();
			const store = new RedTeamStrategyStore(redTeamStrategyPath(ctx.cwd), scope);
			const action = input.args[0]?.trim().toLowerCase() || "status";

			if (action === "status") {
				const incumbent = store.incumbent();
				const telemetryCount = store.telemetry().filter(
					(row) => row.strategyId === incumbent.id,
				).length;
				const pending = readPendingStrategyCandidate(ctx.cwd, store);
				const currentReviews = store.reviews().filter(
					(review) => review.incumbentId === incumbent.id,
				);
				const lines = [
					"=== Red Team strategy learning ===",
					"Incumbent: " + incumbent.id + " · generation " + incumbent.generation,
					"Telemetry for incumbent: " + telemetryCount,
					"Reviewed challengers this generation: " + currentReviews.length,
					"Scope: " + scope.targetMode + " · " + scope.allowedTechniqueIds.length + " fixed techniques",
					"Authority: scope/capability/source mutation disabled · independent verification required",
				];
				if (currentReviews.length > 0) {
					const latest = currentReviews[currentReviews.length - 1]!;
					lines.push(
						"Latest review: " + latest.outcome + " · " + latest.candidateId + " · " + latest.reason,
					);
				}
				if (!pending) {
					lines.push("Pending candidate: none");
				} else {
					lines.push(
						"Pending candidate: " + pending.candidateId,
						"Hidden eval: " + (pending.decisionPreview?.verdict ?? "INCONCLUSIVE") +
							" · " + (pending.decisionPreview?.reason ?? "unknown"),
						"Evidence: " + (pending.decisionPreview?.wins ?? 0) + " wins / " +
							(pending.decisionPreview?.losses ?? 0) + " losses · " +
							pending.telemetryCount + " telemetry runs",
						"Approve explicitly: /redteam-strategy approve " + pending.candidateId,
						"Reject explicitly: /redteam-strategy reject " + pending.candidateId,
					);
				}
				return { content: lines.join("\n") };
			}

			const candidateId = input.args[1]?.trim() ?? "";
			if (!candidateId) return { content: "candidateId is required.\n" + USAGE, isError: true };

			if (action === "approve") {
				const decision = approvePendingStrategyCandidate(ctx.cwd, store, candidateId);
				return {
					content:
						"Promoted " + candidateId + ": " + decision.verdict + " (" + decision.reason + "). " +
						"New incumbent generation: " + store.incumbent().generation,
					isError: decision.verdict !== "ACCEPT",
				};
			}
			if (action === "reject") {
				rejectPendingStrategyCandidate(ctx.cwd, store, candidateId);
				return { content: "Rejected pending Red Team strategy candidate " + candidateId + ". Incumbent unchanged." };
			}
			return { content: "Unknown action '" + action + "'.\n" + USAGE, isError: true };
		} catch (error) {
			return {
				content: error instanceof Error ? error.message : String(error),
				isError: true,
			};
		}
	},
};
