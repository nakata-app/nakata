const json = (data, status = 200) => Response.json(data, { status });
const ROUTE = /^\/inbox\/([A-Za-z0-9_-]{1,40})(?:\/(claim|reply|replies))?$/;

function sameSecret(a, b) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

export class Inbox {
	constructor(ctx) {
		this.sql = ctx.storage.sql;
		this.sql.exec("CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, text TEXT NOT NULL, reply TEXT, created_at INTEGER NOT NULL, claimed_at INTEGER, replied_at INTEGER)");
	}

	async fetch(request) {
		const url = new URL(request.url);
		const action = url.pathname.match(ROUTE)[2];
		const now = Date.now();
		if (!action) {
			const body = await request.json().catch(() => null);
			if (!body || typeof body.text !== "string" || !body.text.trim() || body.text.length > 20000) return json({ error: "text required" }, 400);
			const row = this.sql.exec("INSERT INTO inbox (sender, text, created_at) VALUES (?, ?, ?) RETURNING id", String(body.from ?? "").slice(0, 200), body.text, now).one();
			return json({ id: row.id }, 201);
		}
		if (action === "claim") {
			const rows = this.sql.exec("UPDATE inbox SET claimed_at = ? WHERE id IN (SELECT id FROM inbox WHERE claimed_at IS NULL ORDER BY id LIMIT 10) RETURNING id, sender, text", now).toArray();
			return json({ messages: rows });
		}
		if (action === "reply") {
			const body = await request.json().catch(() => null);
			if (!body || !Number.isInteger(body.id) || typeof body.text !== "string") return json({ error: "id and text required" }, 400);
			const done = this.sql.exec("UPDATE inbox SET reply = ?, replied_at = ? WHERE id = ? AND claimed_at IS NOT NULL AND reply IS NULL", body.text.slice(0, 20000), now, body.id);
			const owner = this.sql.exec("SELECT sender FROM inbox WHERE id = ?", body.id).toArray()[0];
			return json({ updated: done.rowsWritten, sender: owner?.sender ?? "", text: body.text.slice(0, 20000) });
		}
		const after = Number(url.searchParams.get("after") ?? 0);
		const rows = this.sql.exec("SELECT id, sender, reply FROM inbox WHERE id > ? AND reply IS NOT NULL ORDER BY id LIMIT 50", Number.isFinite(after) ? after : 0).toArray();
		return json({ replies: rows });
	}
}

async function telegramSend(env, chatId, text) {
	await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000) }),
	});
}

async function telegramUpdate(request, env, bot) {
	const sent = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
	if (!env.TG_SECRET || !sameSecret(sent, env.TG_SECRET)) return json({ error: "unauthorized" }, 401);
	const update = await request.json().catch(() => null);
	const text = update?.message?.text;
	const chatId = update?.message?.chat?.id;
	const allowed = String(env.TG_ALLOWED ?? "").split(",").map((x) => x.trim()).filter(Boolean);
	if (typeof text !== "string" || chatId === undefined || !allowed.includes(String(chatId))) return json({ ok: true });
	const stub = env.INBOX.get(env.INBOX.idFromName(bot));
	await stub.fetch(new Request(`https://inbox/inbox/${bot}`, { method: "POST", body: JSON.stringify({ from: `tg:${chatId}`, text }) }));
	return json({ ok: true });
}

export default {
	async fetch(request, env) {
		const telegram = new URL(request.url).pathname.match(/^\/telegram\/([A-Za-z0-9_-]{1,40})$/);
		if (telegram && request.method === "POST") return telegramUpdate(request, env, telegram[1]);
		const given = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
		if (!env.INBOX_SECRET || !sameSecret(given, env.INBOX_SECRET)) return json({ error: "unauthorized" }, 401);
		const match = new URL(request.url).pathname.match(ROUTE);
		if (!match || request.method !== (match[2] === "replies" ? "GET" : "POST")) return json({ error: "not found" }, 404);
		const response = await env.INBOX.get(env.INBOX.idFromName(match[1])).fetch(request);
		if (match[2] !== "reply" || !env.TG_TOKEN) return response;
		const outcome = await response.clone().json();
		if (outcome.updated === 1 && String(outcome.sender).startsWith("tg:")) {
			await telegramSend(env, outcome.sender.slice(3), outcome.text);
		}
		return response;
	},
};
