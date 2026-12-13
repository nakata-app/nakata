import { createHmac, createPublicKey, verify } from "node:crypto";
import { hasControl, MAX_BODY_BYTES, numericId, safeJson, sameSecret, validToken } from "./security.ts";
import type { GatewayCore } from "./core.ts";
import type { GatewayConfig, GatewayMessage, GatewayResponse } from "./types.ts";

type FetchLike = typeof fetch;

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function secret(env: NodeJS.ProcessEnv, name: string): string | null {
	const value = env[name];
	return validToken(value) ? value : null;
}

async function rawBody(request: Request, maxBytes: number): Promise<string> {
	const media = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
	if (media !== "application/json") throw new Error("unsupported content type");
	const cap = Math.min(maxBytes, MAX_BODY_BYTES);
	const declared = request.headers.get("content-length");
	if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > cap))
		throw new Error("request body too large");
	const reader = request.body?.getReader();
	if (!reader) return "";
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let raw = "";
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > cap) throw new Error("request body too large");
			raw += decoder.decode(value, { stream: true });
		}
		return raw + decoder.decode();
	} catch (error) {
		void reader.cancel().catch(() => undefined);
		throw error;
	} finally {
		reader.releaseLock();
	}
}

function parseJson(raw: string): Record<string, unknown> {
	const value = safeJson(raw);
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("JSON body must be an object");
	return value as Record<string, unknown>;
}

function requiredString(value: unknown, field: string, max = 100_000): string {
	if (typeof value !== "string" || !value.trim())
		throw new Error(`${field} is required`);
	if (hasControl(value, field === "text") || Buffer.byteLength(value) > max) throw new Error(`${field} is too long`);
	return value;
}

function identifier(value: unknown, field: string): string {
	const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
	const result = requiredString(id, field, 500);
	if (result.trim() !== result) throw new Error("invalid identifier");
	return result;
}

function bearer(request: Request): string {
	const auth = request.headers.get("authorization") ?? "";
	return auth.startsWith("Bearer ") ? auth.slice(7) : "";
}

/** CORS for the mobile/webview client: the gateway is Bearer-token-protected
 * and intended to answer LAN clients (Capacitor webview origin). */
function withCors(response: Response): Response {
	const headers = new Headers(response.headers);
	headers.set("access-control-allow-origin", "*");
	headers.set("access-control-allow-headers", "authorization, content-type");
	headers.set("access-control-allow-methods", "POST, GET, OPTIONS");
	return new Response(response.body, { status: response.status, headers });
}

function hmac(secretValue: string, content: string): string {
	return createHmac("sha256", secretValue).update(content).digest("hex");
}

function verifySlack(
	request: Request,
	raw: string,
	signingSecret: string,
	now = Date.now(),
): boolean {
	const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
	const signature = request.headers.get("x-slack-signature") ?? "";
	const seconds = Number(timestamp);
	if (!Number.isFinite(seconds) || Math.abs(now / 1000 - seconds) > 300)
		return false;
	return sameSecret(
		signature,
		`v0=${hmac(signingSecret, `v0:${timestamp}:${raw}`)}`,
	);
}

function verifyDiscord(
	request: Request,
	raw: string,
	publicKeyHex: string,
): boolean {
	const signature = request.headers.get("x-signature-ed25519") ?? "";
	const timestamp = request.headers.get("x-signature-timestamp") ?? "";
	if (
		!/^[0-9a-f]{64}$/i.test(publicKeyHex) ||
		!/^[0-9a-f]{128}$/i.test(signature) ||
		!validToken(timestamp)
	)
		return false;
	try {
		const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
		const key = createPublicKey({
			key: Buffer.concat([spkiPrefix, Buffer.from(publicKeyHex, "hex")]),
			format: "der",
			type: "spki",
		});
		return verify(
			null,
			Buffer.from(timestamp + raw),
			key,
			Buffer.from(signature, "hex"),
		);
	} catch {
		return false;
	}
}

export function message(
	channel: GatewayMessage["channel"],
	conversationId: unknown,
	requestId: unknown,
	profile: string,
	text: unknown,
): GatewayMessage {
	return {
		channel,
		conversationId: identifier(conversationId, "conversation_id"),
		requestId: identifier(requestId, "request_id"),
		profile,
		text: requiredString(text, "text"),
	};
}

async function sendTelegram(
	fetcher: FetchLike,
	token: string,
	chatId: string,
	response: GatewayResponse,
): Promise<void> {
	const sent = await fetcher(
		`https://api.telegram.org/bot${token}/sendMessage`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				chat_id: chatId,
				text: response.ok
					? response.result
					: `Nakata error: ${response.error ?? "unknown"}`,
			}),
		},
	);
	if (!sent.ok) throw new Error(`Telegram delivery failed (${sent.status})`);
}

async function sendSlack(
	fetcher: FetchLike,
	token: string,
	channel: string,
	threadTs: string | undefined,
	response: GatewayResponse,
): Promise<void> {
	const sent = await fetcher("https://slack.com/api/chat.postMessage", {
		method: "POST",
		headers: {
			authorization: `Bearer ${token}`,
			"content-type": "application/json; charset=utf-8",
		},
		body: JSON.stringify({
			channel,
			text: response.ok
				? response.result
				: `Nakata error: ${response.error ?? "unknown"}`,
			...(threadTs ? { thread_ts: threadTs } : {}),
		}),
	});
	if (!sent.ok) throw new Error(`Slack delivery failed (${sent.status})`);
	const body = (await sent
		.clone()
		.json()
		.catch(() => null)) as { ok?: boolean; error?: string } | null;
	if (body?.ok === false)
		throw new Error(`Slack delivery failed: ${body.error ?? "unknown"}`);
}

async function sendDiscord(
	fetcher: FetchLike,
	applicationId: string,
	token: string,
	response: GatewayResponse,
): Promise<void> {
	const sent = await fetcher(
		`https://discord.com/api/v10/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(token)}/messages/@original`,
		{
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				content: response.ok
					? response.result
					: `Nakata error: ${response.error ?? "unknown"}`,
			}),
		},
	);
	if (!sent.ok) throw new Error(`Discord delivery failed (${sent.status})`);
}

async function sendWhatsApp(
	fetcher: FetchLike,
	token: string,
	phoneNumberId: string,
	to: string,
	response: GatewayResponse,
): Promise<void> {
	const sent = await fetcher(
		`https://graph.facebook.com/v23.0/${encodeURIComponent(phoneNumberId)}/messages`,
		{
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				messaging_product: "whatsapp",
				to,
				type: "text",
				text: {
					body: response.ok
						? response.result
						: `Nakata error: ${response.error ?? "unknown"}`,
				},
			}),
		},
	);
	if (!sent.ok) throw new Error(`WhatsApp delivery failed (${sent.status})`);
}

export function createGatewayHandler(
	core: GatewayCore,
	config: GatewayConfig,
	opts: {
		env?: NodeJS.ProcessEnv;
		fetcher?: FetchLike;
		background?: (task: Promise<void>) => void;
		log?: (message: string) => void;
		now?: () => number;
	} = {},
): (request: Request) => Promise<Response> {
	const env = opts.env ?? process.env;
	const fetcher = opts.fetcher ?? fetch;
	const log = opts.log ?? (() => {});
	const background =
		opts.background ??
		((task) => {
			void task.catch((err) =>
				log(
					`[gateway] background error: ${err instanceof Error ? err.message : String(err)}`,
				),
			);
		});
	const now = opts.now ?? Date.now;

	return async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		const routes = ["/v1/messages", "/webhooks/telegram", "/webhooks/slack", "/webhooks/discord", "/webhooks/whatsapp", "/health"];
		if (routes.includes(url.pathname) && request.method !== "OPTIONS" &&
			!(request.method === "POST" && url.pathname !== "/health") &&
			!(request.method === "GET" && ["/health", "/webhooks/whatsapp"].includes(url.pathname)))
			return json({ error: "method not allowed" }, 405);
		if (request.method === "OPTIONS") return withCors(json({ ok: true }));
		if (request.method === "GET" && url.pathname === "/health")
			return withCors(json({ ok: true }));
		try {
			if (request.method === "POST" && url.pathname === "/v1/messages") {
				if (!config.api)
					return json({ error: "API channel disabled" }, 404);
				const token = secret(env, config.api.tokenEnv);
				if (!token || !sameSecret(bearer(request), token))
					return json({ error: "unauthorized" }, 401);
				const body = parseJson(
					await rawBody(request, config.maxBodyBytes),
				);
				const profile =
					body.profile === undefined
						? config.api.defaultProfile
						: requiredString(body.profile, "profile", 64).toLowerCase();
				if (!config.api.profiles.includes(profile))
					return json({ error: "profile not allowed" }, 403);
				const incoming = message(
					"api",
					body.conversation_id,
					body.request_id,
					profile,
					body.text,
				);
				const response = await core.handle(incoming);
				return withCors(json(response, response.ok ? 200 : 502));
			}

			if (
				request.method === "POST" &&
				url.pathname === "/webhooks/telegram"
			) {
				if (!config.telegram)
					return json({ error: "Telegram channel disabled" }, 404);
				const expected = secret(env, config.telegram.secretTokenEnv);
				const got =
					request.headers.get("x-telegram-bot-api-secret-token") ?? "";
				if (!expected || !sameSecret(got, expected))
					return json({ error: "unauthorized" }, 401);
				const body = parseJson(
					await rawBody(request, config.maxBodyBytes),
				);
				const update = body.message as Record<string, unknown> | undefined;
				const chat = update?.chat as Record<string, unknown> | undefined;
				const from = update?.from as Record<string, unknown> | undefined;
				if (!update || !chat || typeof update.text !== "string")
					return json({ accepted: false, ignored: true }, 200);
				const chatId = numericId(chat.id);
				const fromId = numericId(from?.id);
				if (!chatId || (from && !fromId)) return json({ accepted: false, ignored: true });
				const allowed =
					config.telegram.allowPublic ||
					config.telegram.allowFrom.includes(chatId) ||
					(fromId !== "" && config.telegram.allowFrom.includes(fromId));
				if (!allowed) {
					log(`[gateway] Telegram sender ignored (${chatId || fromId || "unknown"})`);
					return json({ accepted: false, ignored: true }, 200);
				}
				const incoming = message(
					"telegram",
					chatId,
					body.update_id,
					config.telegram.profile,
					update.text,
				);
				const botToken = secret(env, config.telegram.botTokenEnv);
				if (!botToken)
					return json({ error: "Telegram bot credential missing" }, 503);
				background(
					core
						.handle(incoming)
						.then((response) =>
							sendTelegram(fetcher, botToken, chatId, response),
						),
				);
				return json({ accepted: true }, 202);
			}

			if (request.method === "POST" && url.pathname === "/webhooks/slack") {
				if (!config.slack)
					return json({ error: "Slack channel disabled" }, 404);
				const raw = await rawBody(request, config.maxBodyBytes);
				const signingSecret = secret(env, config.slack.signingSecretEnv);
				if (
					!signingSecret ||
					!verifySlack(request, raw, signingSecret, now())
				)
					return json({ error: "unauthorized" }, 401);
				const body = parseJson(raw);
				if (body.type === "url_verification")
					return json({ challenge: body.challenge });
				const event = body.event as Record<string, unknown> | undefined;
				if (
					!event ||
					event.type !== "message" ||
					event.bot_id ||
					typeof event.text !== "string"
				)
					return json({ accepted: false, ignored: true });
				const channel = identifier(event.channel, "channel");
				if (!/^[A-Z][A-Z0-9]+$/.test(channel)) throw new Error("invalid channel");
				const threadTs =
					typeof event.thread_ts === "string"
						? event.thread_ts
						: typeof event.ts === "string"
							? event.ts
							: undefined;
				const incoming = message(
					"slack",
					`${channel}:${threadTs ?? "root"}`,
					body.event_id,
					config.slack.profile,
					event.text,
				);
				const botToken = secret(env, config.slack.botTokenEnv);
				if (!botToken)
					return json({ error: "Slack bot credential missing" }, 503);
				background(
					core
						.handle(incoming)
						.then((response) =>
							sendSlack(fetcher, botToken, channel, threadTs, response),
						),
				);
				return json({ accepted: true }, 202);
			}

			if (
				request.method === "POST" &&
				url.pathname === "/webhooks/discord"
			) {
				if (!config.discord)
					return json({ error: "Discord channel disabled" }, 404);
				const raw = await rawBody(request, config.maxBodyBytes);
				const publicKey = secret(env, config.discord.publicKeyEnv);
				if (!publicKey || !verifyDiscord(request, raw, publicKey))
					return json({ error: "unauthorized" }, 401);
				const body = parseJson(raw);
				if (body.type === 1) return json({ type: 1 });
				if (body.type !== 2)
					return json({ error: "unsupported interaction" }, 400);
				const data = body.data as Record<string, unknown> | undefined;
				const options = Array.isArray(data?.options)
					? (data.options as Array<Record<string, unknown>>)
					: [];
				const prompt = options.find((option) => option.name === "prompt")?.value;
				const applicationId = requiredString(
					body.application_id,
					"application_id",
					100,
				);
				const interactionToken = requiredString(body.token, "token", 500);
				const incoming = message(
					"discord",
					body.channel_id ?? (body.user as Record<string, unknown> | undefined)?.id,
					body.id,
					config.discord.profile,
					prompt,
				);
				background(
					core
						.handle(incoming)
						.then((response) =>
							sendDiscord(fetcher, applicationId, interactionToken, response),
						),
				);
				return json({ type: 5 });
			}

			if (
				request.method === "GET" &&
				url.pathname === "/webhooks/whatsapp"
			) {
				if (!config.whatsapp)
					return new Response("not found", { status: 404 });
				const expected = secret(env, config.whatsapp.verifyTokenEnv);
				const supplied = url.searchParams.get("hub.verify_token") ?? "";
				if (
					url.searchParams.get("hub.mode") !== "subscribe" ||
					!expected ||
					!sameSecret(supplied, expected)
				)
					return new Response("forbidden", { status: 403 });
				return new Response(url.searchParams.get("hub.challenge") ?? "", {
					status: 200,
				});
			}

			if (
				request.method === "POST" &&
				url.pathname === "/webhooks/whatsapp"
			) {
				if (!config.whatsapp)
					return json({ error: "WhatsApp channel disabled" }, 404);
				const raw = await rawBody(request, config.maxBodyBytes);
				const appSecret = secret(env, config.whatsapp.appSecretEnv);
				const signature = request.headers.get("x-hub-signature-256") ?? "";
				if (
					!appSecret ||
					!sameSecret(signature, `sha256=${hmac(appSecret, raw)}`)
				)
					return json({ error: "unauthorized" }, 401);
				const body = parseJson(raw);
				const entry = Array.isArray(body.entry)
					? (body.entry[0] as Record<string, unknown> | undefined)
					: undefined;
				const changes = Array.isArray(entry?.changes)
					? (entry.changes[0] as Record<string, unknown> | undefined)
					: undefined;
				const value = changes?.value as Record<string, unknown> | undefined;
				const msg = Array.isArray(value?.messages)
					? (value.messages[0] as Record<string, unknown> | undefined)
					: undefined;
				const textObj = msg?.text as Record<string, unknown> | undefined;
				if (!msg || typeof textObj?.body !== "string")
					return json({ accepted: false, ignored: true });
				const from = identifier(msg.from, "sender");
				if (!/^[1-9][0-9]{0,19}$/.test(from)) throw new Error("invalid sender");
				const incoming = message(
					"whatsapp",
					`${config.whatsapp.phoneNumberId}:${from}`,
					msg.id,
					config.whatsapp.profile,
					textObj.body,
				);
				const accessToken = secret(env, config.whatsapp.accessTokenEnv);
				if (!accessToken)
					return json({ error: "WhatsApp credential missing" }, 503);
				background(
					core
						.handle(incoming)
						.then((response) =>
							sendWhatsApp(
								fetcher,
								accessToken,
								config.whatsapp!.phoneNumberId,
								from,
								response,
							),
						),
				);
				return json({ accepted: true }, 202);
			}
			return json({ error: "not found" }, 404);
		} catch (err) {
			const errorMessage = err instanceof Error ? err.message : String(err);
			return json(
				{ error: errorMessage },
				errorMessage === "request body too large" ? 413 : errorMessage === "unsupported content type" ? 415 : 400,
			);
		}
	};
}
