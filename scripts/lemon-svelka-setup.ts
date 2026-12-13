#!/usr/bin/env bun
/**
 * Wire Svelka Lemon Squeezy products into checkout + worker map.
 *
 * Mode A (API list + manual pick):
 *   LEMON_API_KEY=... bun run scripts/lemon-svelka-setup.ts list
 *
 * Mode B (paste what you created in dashboard):
 *   bun run scripts/lemon-svelka-setup.ts wire \
 *     --coding-variant=UUID --coding-product=ID \
 *     --pro-variant=UUID --pro-product=ID \
 *     --team-variant=UUID --team-product=ID
 *
 * Checkout buy URL shape (existing store):
 *   https://nakata.lemonsqueezy.com/checkout/buy/<variant-uuid>
 *
 * Also prints the PRODUCT_CREDITS snippet for Database/_private/worker.js
 */

const STORE = "https://nakata.lemonsqueezy.com";
const API = "https://api.lemonsqueezy.com/v1";

// On macOS import.meta.url file path
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CHECKOUT_PATH = join(
	ROOT,
	"..",
	"Database",
	"public",
	"svelka-checkout.json",
);
const WORKER_PATH = join(ROOT, "..", "Database", "_private", "worker.js");

function apiKey(): string {
	const k = process.env.LEMON_API_KEY?.trim() || process.env.LEMONSQUEEZY_API_KEY?.trim();
	if (!k) {
		console.error("Set LEMON_API_KEY (Lemon Squeezy → Settings → API)");
		process.exit(2);
	}
	return k;
}

async function ls(path: string): Promise<unknown> {
	const r = await fetch(`${API}${path}`, {
		headers: {
			Accept: "application/vnd.api+json",
			Authorization: `Bearer ${apiKey()}`,
		},
	});
	const j = await r.json();
	if (!r.ok) {
		console.error(JSON.stringify(j, null, 2));
		process.exit(1);
	}
	return j;
}

function parseArgs(argv: string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const a of argv) {
		const m = a.match(/^--([^=]+)=(.*)$/);
		if (m) out[m[1]] = m[2];
	}
	return out;
}

async function cmdList(): Promise<void> {
	const products = (await ls("/products?page[size]=50")) as {
		data?: Array<{ id: string; attributes: Record<string, unknown> }>;
	};
	const variants = (await ls("/variants?page[size]=100")) as {
		data?: Array<{
			id: string;
			attributes: Record<string, unknown>;
			relationships?: { product?: { data?: { id?: string } } };
		}>;
	};

	console.log("=== Products ===");
	for (const p of products.data || []) {
		const a = p.attributes;
		console.log(
			`#${p.id}  ${a.name}  status=${a.status}  buy=${a.buy_now_url || "—"}`,
		);
	}
	console.log("\n=== Variants (use id as product_id in webhook; share UUID for checkout URL) ===");
	for (const v of variants.data || []) {
		const a = v.attributes;
		const pid = v.relationships?.product?.data?.id;
		const price = a.price != null ? `$${(Number(a.price) / 100).toFixed(2)}` : "?";
		const interval = a.interval ? `/${a.interval}` : "";
		// buy URL uses variant slug/uuid from attributes
		const slug = a.slug || a.share_url || "";
		console.log(
			`variant#${v.id} product#${pid}  ${a.name}  ${price}${interval}  slug=${slug}`,
		);
		if (typeof a.share_url === "string") console.log(`  share: ${a.share_url}`);
	}
	console.log(`\nStore checkout base: ${STORE}/checkout/buy/<variant-share-id>`);
	console.log("After creating Svelka Coding/Pro/Team in dashboard, re-run list and wire.");
}

function buyUrl(variantShareId: string): string {
	// share ids are UUIDs in existing nakata products
	if (variantShareId.startsWith("http")) return variantShareId;
	return `${STORE}/checkout/buy/${variantShareId}`;
}

function cmdWire(args: Record<string, string>): void {
	const need = [
		"coding-variant",
		"coding-product",
		"pro-variant",
		"pro-product",
		"team-variant",
		"team-product",
	];
	for (const k of need) {
		if (!args[k]) {
			console.error(`missing --${k}=...`);
			process.exit(2);
		}
	}

	if (!existsSync(CHECKOUT_PATH)) {
		console.error("checkout json not found:", CHECKOUT_PATH);
		process.exit(1);
	}
	const checkout = JSON.parse(readFileSync(CHECKOUT_PATH, "utf8"));
	const plans = [
		{ key: "coding", price: 5, variant: args["coding-variant"], product: args["coding-product"] },
		{ key: "pro", price: 18, variant: args["pro-variant"], product: args["pro-product"] },
		{ key: "team", price: 73, variant: args["team-variant"], product: args["team-product"] },
	] as const;

	for (const p of plans) {
		checkout.plans[p.key].status = "live";
		checkout.plans[p.key].checkoutUrl = buyUrl(p.variant);
		checkout.plans[p.key].lemonVariantId = p.variant;
		checkout.plans[p.key].lemonProductId = p.product;
		checkout.plans[p.key].priceUsd = p.price;
	}
	checkout.updated = new Date().toISOString().slice(0, 10);
	writeFileSync(CHECKOUT_PATH, `${JSON.stringify(checkout, null, 2)}\n`);
	console.error("Updated", CHECKOUT_PATH);

	// Patch worker PRODUCT_CREDITS: replace TBD keys with real product ids
	if (existsSync(WORKER_PATH)) {
		let w = readFileSync(WORKER_PATH, "utf8");
		const map: Array<[string, string, string]> = [
			["SVELKA_CODING_TBD", args["coding-product"]!, "svelka_coding"],
			["SVELKA_PRO_TBD", args["pro-product"]!, "svelka_pro"],
			["SVELKA_TEAM_TBD", args["team-product"]!, "svelka_team"],
		];
		for (const [tbd, realId, access] of map) {
			const re = new RegExp(`"${tbd}"\\s*:\\s*\\{[^}]+\\}`, "m");
			const repl = `"${realId}": { credits: 0, tier: 'nkt', access: '${access}' }`;
			if (re.test(w)) {
				w = w.replace(re, repl);
				console.error(`worker: ${tbd} → ${realId}`);
			} else if (!w.includes(`"${realId}"`)) {
				// insert after PRODUCT_CREDITS opening if TBD already gone
				console.error(`worker: pattern ${tbd} not found (maybe already wired)`);
			}
		}
		writeFileSync(WORKER_PATH, w);
		console.error("Updated", WORKER_PATH);
	}

	console.log(`
Next:
  cd ~/Projects/Database && npx wrangler deploy
  open https://nakata.app/pricing
  Webhook should already hit https://nakata.app/lemon-webhook
  Success URL per product: https://nakata.app/svelka-success
`);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "list") {
	await cmdList();
} else if (cmd === "wire") {
	cmdWire(parseArgs(rest));
} else {
	console.log(`Usage:
  LEMON_API_KEY=... bun run scripts/lemon-svelka-setup.ts list
  bun run scripts/lemon-svelka-setup.ts wire --coding-variant=UUID --coding-product=ID ...
`);
	process.exit(cmd ? 1 : 0);
}
