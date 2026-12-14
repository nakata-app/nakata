export interface GatewayMessage {
	channel:
		| "api"
		| "telegram"
		| "slack"
		| "discord"
		| "imessage";
	conversationId: string;
	requestId: string;
	profile: string;
	text: string;
}

export interface GatewayRunResult {
	ok: boolean;
	result: string;
	sessionId: string;
	error?: string;
}

export interface GatewayResponse extends GatewayRunResult {
	profile: string;
	cached: boolean;
}

export interface GatewayRunner {
	run(
		profile: string,
		text: string,
		sessionId?: string,
		/** Called with each raw `[tool] Name(...)` line as the run happens, before
		 *  the final result is ready. Channels use this to send interim status. */
		onProgress?: (line: string) => void,
		signal?: AbortSignal,
	): Promise<GatewayRunResult>;
}

export interface ApiChannelConfig {
	tokenEnv: string;
	profiles: string[];
	defaultProfile: string;
}

export interface TelegramChannelConfig {
	profile: string;
	secretTokenEnv: string;
	botTokenEnv: string;
	/** Chat or sender ids allowed to invoke the agent. */
	allowFrom: string[];
	/** Explicit opt-in for an intentionally public bot. */
	allowPublic: boolean;
}

export interface SlackChannelConfig {
	profile: string;
	signingSecretEnv: string;
	botTokenEnv: string;
}

export interface DiscordChannelConfig {
	profile: string;
	publicKeyEnv: string;
}

// Personal iMessage via the local Messages app (macOS only). No Cloud API, no
// public webhook: the daemon polls ~/Library/Messages/chat.db for inbound
// messages and sends replies through osascript (AppleScript). Only senders in
// allowFrom are answered. macOS Full Disk Access is required to read chat.db.
export interface IMessageConfig {
	profile: string;
	/** Allow-listed sender identifiers: phone numbers ("+90...") or emails.
	 *  Only these contacts are processed; everyone else is ignored. */
	allowFrom: string[];
	/** Poll interval for chat.db in ms. Default 3000. */
	pollMs?: number;
	/** Path to chat.db. Default ~/Library/Messages/chat.db. */
	dbPath?: string;
	/** Disable outbound AppleScript sends (test/dry-run mode). */
	readOnly?: boolean;
}

export interface GatewayConfig {
	host: string;
	port: number;
	statePath: string;
	maxBodyBytes: number;
	timeoutMs: number;
	api?: ApiChannelConfig;
	telegram?: TelegramChannelConfig;
	slack?: SlackChannelConfig;
	discord?: DiscordChannelConfig;
	imessage?: IMessageConfig;
}
