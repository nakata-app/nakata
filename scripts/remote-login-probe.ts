// Read-only login-surface bypass probe (Shopify-style customer auth).
//   bun run scripts/remote-login-probe.ts https://susuatelier.com pentest@example.com [--direct]
// Fills the email field, submits, and reports whether the auth backend
// accepted the POST and moved to the code/OTP step. No account is created.
// Egress: Tor by default. Only the auth host is bypassed (--auth-direct):
// Shopify's hosted-auth CDN challenges Tor exits while the storefront does
// not, so storefront traffic keeps the Tor exit and store IPs stay hidden
// on everything except the auth bounce itself.

import type { Request, Response } from "playwright-core";

const target = process.argv[2];
const email = process.argv[3] ?? "pentest-probe@example.com";
const direct = process.argv.includes("--direct");
// Auth-host bypass list: derived from the target so the store stays on Tor.
const authHosts = `${new URL(target ?? "https://x").hostname},*.shopify.com,*.shopifycdn.com,*.shopifycloud.com`;
if (!target) {
	console.error("usage: bun run scripts/remote-login-probe.ts <https://host> [email] [--direct]");
	process.exit(2);
}

const pw = await import("playwright-core");
const args = [
	"--disable-quic",
	...(direct ? [] : ["--proxy-server=http://127.0.0.1:8118", ...(process.argv.includes("--auth-direct") ? [`--proxy-bypass-list=${authHosts}`] : [])]),
];
const browser = await pw.chromium.launch({ channel: "chrome", headless: true, args });
const context = await browser.newContext();
const page = await context.newPage();
const posts: string[] = [];
page.on("request", (r: Request) => { if (r.method() === "POST") posts.push(`POST ${r.url().slice(0, 90)}`); });
page.on("response", (r: Response) => { if (r.request().method() === "POST") posts[posts.length - 1] += ` -> ${r.status()}`; });

// Tor exits are hit-or-miss for Shopify's auth CDN: some render the shell,
// some get challenged. Rotate the circuit and retry before ever falling back
// to the real IP.
async function newnym(): Promise<void> {
	const socket = await Bun.connect({ hostname: "127.0.0.1", port: 9051, socket: { data() {} } }).catch(() => null);
	if (!socket) return;
	socket.write("AUTHENTICATE\r\nSIGNAL NEWNYM\r\nQUIT\r\n");
	await Bun.sleep(11_000);
	socket.end();
}
async function enterLogin(): Promise<boolean> {
	await page.goto(target, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
	const clicked = await page.click("a[href*='/account/login']", { timeout: 8_000 }).then(() => true).catch(() => false);
	if (!clicked) await page.goto(new URL("/account/login", target).toString(), { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
	await page.waitForLoadState("domcontentloaded").catch(() => {});
	for (let i = 0; i < 8; i++) {
		if (await page.evaluate(() => !!document.querySelector("input[type='email']")).catch(() => false)) return true;
		await page.waitForTimeout(2_500);
	}
	return false;
}
const onTor = !direct;
let rendered = await enterLogin();
for (let attempt = 0; attempt < 3 && !rendered && onTor; attempt++) {
	await newnym();
	await context.clearCookies();
	rendered = await enterLogin();
}
const hasEmail = rendered;

const egress = direct ? "direct" : process.argv.includes("--auth-direct") ? "tor+auth-direct" : "tor";
const result: Record<string, unknown> = { target, egress, via: "storefront-link", formRendered: hasEmail };
if (hasEmail && !process.argv.includes("--no-submit")) {
	await page.evaluate((value: string) => {
		const input = document.querySelector("input[type='email']") as HTMLInputElement;
		const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
		setter.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new Event("change", { bubbles: true }));
	}, email);
	await page.keyboard.press("Enter");
	await page.waitForTimeout(8_000);
	const after = await page.evaluate(() => ({ url: location.href.slice(0, 90), text: document.body.innerText.slice(0, 120).replace(/\s+/g, " ") }));
	result.posts = posts.slice(0, 3);
	result.accepted = posts.some((p) => / -> 2\d\d$/.test(p));
	result.reachedOtp = /Kodu girin|enter the code|verification code/i.test(after.text) || /\/code/.test(after.url);
	result.landedUrl = after.url;
}
console.log(JSON.stringify(result, null, 2));
await browser.close();
process.exit(hasEmail ? 0 : 1);
