/**
 * Video sell price: customer pays 4× studio cost (= 300% profit on cost).
 *
 *   sell = cost × 4
 *   profit = 3 × cost  →  (sell − cost) / cost = 300%
 *
 * ── GROUND TRUTH (do not ignore) ─────────────────────────────────────────
 * 2026-07-17 KIE meter:
 *   bytedance/seedance-2-fast · 480p · 5s  →  78 KIE credits spent.
 * Pistachio had UI charge 30 cr and lost money. Same risk applies here.
 *
 * We convert with a CONSERVATIVE KIE credit floor ($0.01/cr) until a full
 * dollar table is re-pinned on kie.ai for every model/resolution:
 *   measured_cost_usd_5s_480 = 78 × 0.01 = $0.78 → $0.156 / s
 * Older page pins for full seedance-2 may be lower; we take max(page, floor).
 *
 * Kling-pro still not meter-pinned; use a high safety rate.
 *
 * Override any single resolution via env:
 *   SVELKA_VIDEO_COST_SEEDANCE_480P_USD_PER_SEC
 *   SVELKA_VIDEO_COST_SEEDANCE_720P_USD_PER_SEC
 *   SVELKA_VIDEO_COST_SEEDANCE_1080P_USD_PER_SEC
 *   SVELKA_VIDEO_COST_SEEDANCE_4K_USD_PER_SEC
 *   SVELKA_VIDEO_COST_KLING_PRO_USD_PER_SEC
 *
 * Never surface the underlying studio vendor name to end users.
 */

import type { VideoModel, VideoResolution } from "./studio.ts";

/** Gross margin rule: sell multiplier on cost. */
export const VIDEO_SELL_MULTIPLIER = 4;

/**
 * Measured KIE credits for seedance-2-fast 480p @ 5s (2026-07-17).
 * Used only as a cost floor; full seedance-2 must not undercut this class.
 */
export const MEASURED_SEEDANCE_FAST_480_KIE_CREDITS_5S = 78;

/** Conservative $ per KIE credit until live $ table is re-verified. */
export const KIE_CREDIT_USD_FLOOR = 0.01;

/** Floor $/s for seedance 480p from the measured 5s job. */
const MEASURED_SEEDANCE_480_USD_PER_SEC =
	(MEASURED_SEEDANCE_FAST_480_KIE_CREDITS_5S * KIE_CREDIT_USD_FLOOR) / 5;

/** Page pins (bytedance/seedance-2, no-video-input) 2026-07-15 — may be low. */
const SEEDANCE_PAGE_USD_PER_SEC: Record<VideoResolution, number> = {
	"480p": 0.095,
	"720p": 0.205,
	"1080p": 0.51,
	"4k": 1.04,
};

/**
 * Effective seedance cost $/s: never below measured-class floor scaled by
 * page resolution ratios (720/480 etc. from the same page table).
 */
function seedanceFloorUsdPerSec(resolution: VideoResolution): number {
	const page480 = SEEDANCE_PAGE_USD_PER_SEC["480p"];
	const page = SEEDANCE_PAGE_USD_PER_SEC[resolution];
	const scaled = MEASURED_SEEDANCE_480_USD_PER_SEC * (page / page480);
	return Math.max(page, scaled, MEASURED_SEEDANCE_480_USD_PER_SEC);
}

const SEEDANCE_COST_USD_PER_SEC: Record<VideoResolution, number> = {
	"480p": seedanceFloorUsdPerSec("480p"),
	"720p": seedanceFloorUsdPerSec("720p"),
	"1080p": seedanceFloorUsdPerSec("1080p"),
	"4k": seedanceFloorUsdPerSec("4k"),
};

/**
 * seedance-2-5 — 30s / 4K flagship, not meter-pinned yet. Start above the
 * seedance-2 class (longer clips + 4K cost more); re-pin after a real KIE run.
 */
const SEEDANCE_25_COST_USD_PER_SEC: Record<VideoResolution, number> = {
	"480p": seedanceFloorUsdPerSec("480p") * 1.5,
	"720p": seedanceFloorUsdPerSec("720p") * 1.5,
	"1080p": seedanceFloorUsdPerSec("1080p") * 1.5,
	"4k": seedanceFloorUsdPerSec("4k") * 1.5,
};

/**
 * kling-3.0/video mode=pro — not meter-pinned.
 * Old 0.12 was a placeholder; raise until a real KIE run is recorded.
 */
const KLING_PRO_COST_USD_PER_SEC = 0.2;

const SEEDANCE_ENV_KEYS: Record<VideoResolution, string> = {
	"480p": "SVELKA_VIDEO_COST_SEEDANCE_480P_USD_PER_SEC",
	"720p": "SVELKA_VIDEO_COST_SEEDANCE_720P_USD_PER_SEC",
	"1080p": "SVELKA_VIDEO_COST_SEEDANCE_1080P_USD_PER_SEC",
	"4k": "SVELKA_VIDEO_COST_SEEDANCE_4K_USD_PER_SEC",
};

const SEEDANCE_25_ENV_KEYS: Record<VideoResolution, string> = {
	"480p": "SVELKA_VIDEO_COST_SEEDANCE_25_480P_USD_PER_SEC",
	"720p": "SVELKA_VIDEO_COST_SEEDANCE_25_720P_USD_PER_SEC",
	"1080p": "SVELKA_VIDEO_COST_SEEDANCE_25_1080P_USD_PER_SEC",
	"4k": "SVELKA_VIDEO_COST_SEEDANCE_25_4K_USD_PER_SEC",
};

export function costUsdPerSec(
	model: VideoModel,
	env: NodeJS.ProcessEnv = process.env,
	resolution: VideoResolution = "720p",
): number {
	if (model === "seedance") {
		const raw = env[SEEDANCE_ENV_KEYS[resolution]];
		if (raw && Number.isFinite(Number(raw)) && Number(raw) > 0) return Number(raw);
		return SEEDANCE_COST_USD_PER_SEC[resolution];
	}
	if (model === "seedance-2.5") {
		const raw = env[SEEDANCE_25_ENV_KEYS[resolution]];
		if (raw && Number.isFinite(Number(raw)) && Number(raw) > 0) return Number(raw);
		return SEEDANCE_25_COST_USD_PER_SEC[resolution];
	}
	const raw = env.SVELKA_VIDEO_COST_KLING_PRO_USD_PER_SEC;
	if (raw && Number.isFinite(Number(raw)) && Number(raw) > 0) return Number(raw);
	return KLING_PRO_COST_USD_PER_SEC;
}

export function costUsd(
	model: VideoModel,
	durationSec: number,
	env?: NodeJS.ProcessEnv,
	resolution?: VideoResolution,
): number {
	const d = Math.max(0, durationSec);
	return costUsdPerSec(model, env, resolution) * d;
}

/** Round UP to cents so margin never erodes below 300%. */
export function sellUsd(
	model: VideoModel,
	durationSec: number,
	env?: NodeJS.ProcessEnv,
	resolution?: VideoResolution,
): number {
	const raw = costUsd(model, durationSec, env, resolution) * VIDEO_SELL_MULTIPLIER;
	return Math.ceil(raw * 100) / 100;
}

export function priceQuote(
	model: VideoModel,
	durationSec: number,
	env?: NodeJS.ProcessEnv,
	resolution?: VideoResolution,
): { costUsd: number; sellUsd: number; marginPct: number; multiplier: number; resolution: VideoResolution } {
	const res = resolution ?? "720p";
	const c = costUsd(model, durationSec, env, res);
	const s = sellUsd(model, durationSec, env, res);
	const marginPct = c > 0 ? ((s - c) / c) * 100 : 0;
	return { costUsd: c, sellUsd: s, marginPct, multiplier: VIDEO_SELL_MULTIPLIER, resolution: res };
}