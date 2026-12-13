import type { TurnEvent } from "../interactive-core/turn-state.ts";
import type { PeerActivityEvent } from "../peer-activity/bus.ts";

function displayId(event: PeerActivityEvent, callId: string): string {
	return `peer:${event.sessionId}:${callId}`;
}

export function peerActivityToTurnEvents(event: PeerActivityEvent): TurnEvent[] {
	switch (event.type) {
		case "session_start":
			return [{
				type: "activity",
				id: `peer-session:${event.sessionId}:start`,
				message: `${event.actor} connected`,
				importance: "major",
				createdAt: event.createdAt,
			}];
		case "turn":
			return [{
				type: "activity",
				id: `peer-turn:${event.sessionId}:${event.seq}`,
				message: `${event.actor} · active`,
				importance: "major",
				createdAt: event.createdAt,
			}];
		case "tool_start":
			return [{
				type: "tool_start",
				id: displayId(event, event.callId),
				name: event.name,
				actor: event.actor,
				preview: event.preview,
				diff: event.diff,
				createdAt: event.createdAt,
			}];
		case "tool_output":
			return [{
				type: "tool_output",
				id: displayId(event, event.callId),
				chunk: event.chunk,
				createdAt: event.createdAt,
			}];
		case "tool_finish":
			return [{
				type: "tool_finish",
				id: displayId(event, event.callId),
				content: event.content,
				isError: event.isError,
				createdAt: event.createdAt,
			}];
		case "session_end":
			return [{
				type: "activity",
				id: `peer-session:${event.sessionId}:end`,
				message: `${event.actor} disconnected`,
				importance: "quiet",
				createdAt: event.createdAt,
			}];
	}
}
