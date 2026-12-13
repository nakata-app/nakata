import type { EngineEvent } from "../agent/engine.ts";
import { appendMessage } from "../session/store.ts";
import type { SessionHandle } from "../session/types.ts";
import type { ConversationMessage } from "../types/core.ts";
import { SuperAgent, type SuperAgentConfig, type SuperAgentContext } from "./super-agent.ts";

export interface SuperAgentQueryOptions {
	context: SuperAgentContext;
	session: SessionHandle;
	prompt: string;
	priorMessages?: ConversationMessage[];
	taskId?: string;
	config?: SuperAgentConfig;
}

/**
 * Adapt the durable SuperAgent runtime to the same EngineEvent stream consumed
 * by the TUI, headless CLI, and Desktop stream-json bridge.
 *
 * The parent transcript is persisted before delegation so a process crash does
 * not lose the user's request. The task id defaults to the parent session id:
 * a resumed CLI/Desktop session can therefore reattach to its active Worker.
 */
export async function* runSuperAgentQuery(options: SuperAgentQueryOptions): AsyncGenerator<EngineEvent> {
	const { context, session, prompt } = options;
	const taskId = options.taskId ?? `super-agent-${session.id}`;
	const timestamp = new Date().toISOString();
	const prior = (options.priorMessages ?? [])
		.filter((message) => message.type === "user" || message.type === "assistant")
		.slice(-12)
		.map((message) => `${message.type.toUpperCase()}: ${message.content}`)
		.join("\n\n");
	const task = prior
		? `Conversation context (most recent messages):\n${prior}\n\nCurrent user request:\n${prompt}`
		: prompt;

	appendMessage(session, { type: "user", content: prompt, timestamp });
	yield { type: "turn_started", startedAt: Date.now() };

	const agent = new SuperAgent(context, options.config);
	const models = agent.getModelAssignments();
	yield {
		type: "activity",
		activity: {
			phase: "investigating",
			message: `Görev yönlendiriliyor. Sınıflandırma modeli: ${models.routing}. İş modeli: ${models.execution}.`,
		},
	};
	try {
		const decision = await agent.processEvent({ taskId, triggerType: "manual", content: task });
		if (decision.action !== "route" && decision.action !== "pass_through") {
			yield { type: "error", error: decision.reason, stopReason: "routing" };
			return;
		}

		await agent.waitForIdle();
		const result = agent.getTaskResult(taskId);
		if (!result) {
			yield {
				type: "error",
				error: "SuperAgent finished waiting without a durable Worker result.",
				stopReason: "missing_worker_result",
			};
			return;
		}
		if (result.isError) {
			yield { type: "error", error: result.summary, stopReason: "worker_error" };
			return;
		}

		const answer = result.findings.trim() || result.summary.trim();
		if (!answer) {
			yield { type: "error", error: "Worker completed without producing findings or a summary.", stopReason: "empty_worker_result" };
			return;
		}
		const assistantMessage: ConversationMessage = {
			type: "assistant",
			content: answer,
			timestamp: new Date().toISOString(),
		};
		appendMessage(session, assistantMessage);
		yield { type: "text", content: answer };
		yield {
			type: "done",
			stopReason: "stop",
			messages: [
				...(options.priorMessages ?? []),
				{ type: "user", content: prompt, timestamp },
				assistantMessage,
			],
		};
	} catch (error) {
		yield {
			type: "error",
			error: error instanceof Error ? error.message : String(error),
			stopReason: "super_agent_error",
		};
	} finally {
		await agent.stop();
	}
}
