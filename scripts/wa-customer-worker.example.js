// Reference Cloudflare Worker: WhatsApp customer registry for the personal
// daemon (design B, code-based linking). Deploy standalone OR merge these three
// routes into the existing nakata Lemon worker. Deploy is the operator's job.
//
// Bindings (wrangler.toml):
//   kv_namespaces = [{ binding = "WA_CUSTOMERS", id = "..." }]
//   vars/secrets:  LEMON_WEBHOOK_SECRET (existing), WA_SYNC_TOKEN (new bearer)
//
// KV layout:
//   sub:<email>   -> { email, tier, active, renewsOn, code, jid|null }
//   code:<CODE>   -> <email>        (fast reverse lookup for /wa/verify)
//   jid:<jid>     -> <email>        (bound number -> subscription)
//
// Pro/team only get image access; coding tier is not a WhatsApp customer.
const PRODUCT_TIER = { "1222887": "pro", "1222893": "team" }; // coding 1222886 excluded

const CODE_CHARS = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I/O to avoid confusion
function newCode(rand) {
	let s = "SVK-";
	for (let i = 0; i < 6; i++) s += CODE_CHARS[Math.floor(rand() * CODE_CHARS.length)];
	return s;
}

async function readSub(kv, email) {
	const raw = await kv.get(`sub:${email}`);
	return raw ? JSON.parse(raw) : null;
}
async function writeSub(kv, sub) {
	await kv.put(`sub:${sub.email}`, JSON.stringify(sub));
	if (sub.code) await kv.put(`code:${sub.code}`, sub.email);
	if (sub.jid) await kv.put(`jid:${sub.jid}`, sub.email);
}

// ── Lemon webhook: create/activate on order, revoke on cancel ────────────────
async function handleLemonWebhook(request, env) {
	const body = await request.text();
	// Verify HMAC-SHA256 with LEMON_WEBHOOK_SECRET (same as the existing worker).
	const ok = await verifyLemonSignature(body, request.headers.get("x-signature"), env.LEMON_WEBHOOK_SECRET);
	if (!ok) return new Response("bad signature", { status: 401 });

	const evt = JSON.parse(body);
	const name = evt?.meta?.event_name;
	const attr = evt?.data?.attributes ?? {};
	const email = attr.user_email;
	const productId = String(attr.product_id ?? attr.first_order_item?.product_id ?? "");
	const tier = PRODUCT_TIER[productId];
	if (!email || !tier) return new Response("ignored", { status: 200 }); // coding / non-image

	const renewsOn = attr.renews_at ?? null;
	const active = ["order_created", "subscription_created", "subscription_payment_success", "subscription_resumed", "subscription_unpaused"].includes(name);
	const revoked = ["subscription_cancelled", "subscription_expired", "subscription_paused"].includes(name);

	const existing = await readSub(env.WA_CUSTOMERS, email);
	const sub = existing ?? { email, tier, active: false, renewsOn, code: newCode(Math.random), jid: null };
	sub.tier = tier;
	sub.renewsOn = renewsOn;
	if (active) sub.active = true;
	if (revoked) sub.active = false;
	await writeSub(env.WA_CUSTOMERS, sub);
	return new Response("ok", { status: 200 });
}

// ── GET /wa/customers: the daemon pulls the jid-bound customer list ──────────
async function handleList(request, env) {
	if (!authed(request, env)) return new Response("unauthorized", { status: 401 });
	const customers = [];
	// KV list() is eventually consistent; fine for a 2-min pull.
	let cursor;
	do {
		const page = await env.WA_CUSTOMERS.list({ prefix: "sub:", cursor });
		for (const k of page.keys) {
			const sub = JSON.parse(await env.WA_CUSTOMERS.get(k.name));
			if (sub.jid) customers.push({ jid: sub.jid, email: sub.email, tier: sub.tier, active: sub.active, renewsOn: sub.renewsOn ?? undefined });
		}
		cursor = page.list_complete ? null : page.cursor;
	} while (cursor);
	return Response.json({ customers });
}

// ── POST /wa/verify: redeem a code, bind the WhatsApp-authenticated jid ──────
async function handleVerify(request, env) {
	if (!authed(request, env)) return new Response("unauthorized", { status: 401 });
	const { jid, code } = await request.json();
	if (!jid || !code) return Response.json({ ok: false });
	const email = await env.WA_CUSTOMERS.get(`code:${String(code).toUpperCase()}`);
	if (!email) return Response.json({ ok: false });
	const sub = await readSub(env.WA_CUSTOMERS, email);
	if (!sub || !sub.active) return Response.json({ ok: false });
	// Bind the jid the customer actually messaged from. Refuse if already bound
	// to a DIFFERENT number (one subscription = one number).
	if (sub.jid && sub.jid !== jid) return Response.json({ ok: false });
	sub.jid = jid;
	await writeSub(env.WA_CUSTOMERS, sub);
	return Response.json({ ok: true, email: sub.email, tier: sub.tier });
}

// ── POST /cli-v1/svelka-wa-code: the svelka CLI (`/wa connect`) trades the
// user's signed license token for their code + the bot number ────────────────
async function handleWaCode(request, env) {
	const { token } = await request.json();
	// Resolve the subscriber email from the signed license token, exactly as the
	// bundled-LLM key pickup already does. Reuse that verification here.
	const email = await emailFromLicenseToken(token, env);
	if (!email) return Response.json({ ok: false, error: "invalid or unpaid license" }, { status: 401 });
	const sub = await readSub(env.WA_CUSTOMERS, email);
	if (!sub || !sub.active) return Response.json({ ok: false, error: "no active pro/team subscription" });
	return Response.json({ ok: true, code: sub.code, botNumber: env.WA_BOT_NUMBER ?? "" });
}

function authed(request, env) {
	return request.headers.get("authorization") === `Bearer ${env.WA_SYNC_TOKEN}`;
}

// Reuse the operator's existing token->customer resolution (same one the
// bundled-LLM key pickup uses). Stub shown for reference: verify the signed
// license token and return the subscriber email it was issued for.
async function emailFromLicenseToken(_token, _env) {
	// TODO(operator): verify signature + return email/order the token maps to.
	return null;
}

// Reuse the existing worker's Lemon signature check; stub shown for reference.
async function verifyLemonSignature(body, sig, secret) {
	if (!sig || !secret) return false;
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
	const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return hex === sig;
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		if (request.method === "POST" && url.pathname === "/lemon-webhook") return handleLemonWebhook(request, env);
		if (request.method === "GET" && url.pathname === "/wa/customers") return handleList(request, env);
		if (request.method === "POST" && url.pathname === "/wa/verify") return handleVerify(request, env);
		if (request.method === "POST" && url.pathname === "/cli-v1/svelka-wa-code") return handleWaCode(request, env);
		return new Response("not found", { status: 404 });
	},
};
