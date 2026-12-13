// /credits — on-demand image credit balance check (Coding plan). Without this the
// only way to see credits_remaining was buried in the response of the last
// /image call, i.e. you'd never know until you hit 402 mid-month.

import type { LocalCommand } from "../types.ts";
import { gatewayBaseUrl } from "../../provider/index.ts";
import { readStoredAccessToken } from "../../auth/store.ts";
import { PRICING_URL } from "../../license/entitlements.ts";

export const creditsCommand: LocalCommand = {
	type: "local",
	name: "credits",
	description: "Show remaining image credits (Coding plan, needs /activate).",
	async execute(input) {
		const asJson = input.args[0]?.toLowerCase() === "json";
		const base = gatewayBaseUrl();
		const token = base ? readStoredAccessToken() : null;
		if (!base || !token) {
			if (asJson) return { content: JSON.stringify({ available: false }) };
			return {
				content: `Image credits need an active plan gateway. Run /activate first, or buy a plan: ${PRICING_URL}`,
				isError: true,
			};
		}
		let res: Response;
		try {
			res = await fetch(`${base}/credits`, {
				headers: { Authorization: `Bearer ${token}` },
				signal: AbortSignal.timeout(15_000),
			});
		} catch (e) {
			return {
				content: `Could not reach the gateway: ${e instanceof Error ? e.message : String(e)}`,
				isError: true,
			};
		}
		const body = (await res.json().catch(() => ({}))) as {
			credits_remaining?: number;
			cost_per_image?: number;
			error?: { message?: string };
		};
		if (!res.ok) {
			return {
				content: `Could not check credits: ${body.error?.message || `HTTP ${res.status}`}`,
				isError: true,
			};
		}
		const remaining = body.credits_remaining ?? 0;
		const perImage = body.cost_per_image ?? 24;
		const images = Math.floor(remaining / perImage);
		// Video shares this same pool (Database/_private/routes/cli-gateway.js
		// cliVideoCost: the site price x 0.75; Seedance 2.0 720p 5 s = 216) —
		// other models/res cost more per second, this is an at-a-glance "or".
		const VIDEO_CREDITS_PER_SEC_720P = 44;
		const videoSeconds = Math.floor(remaining / VIDEO_CREDITS_PER_SEC_720P);
		if (asJson) {
			return {
				content: JSON.stringify({
					available: true,
					creditsRemaining: remaining,
					costPerImage: perImage,
					images,
					videoSeconds,
				}),
			};
		}
		return {
			content:
				`Credits: ${remaining} (shared image/video pool)\n` +
				`  ~${images} image${images === 1 ? "" : "s"}, or ~${videoSeconds}s of video (720p seedance) — whichever you spend it on`,
		};
	},
};
