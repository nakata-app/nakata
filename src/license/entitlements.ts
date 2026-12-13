// Tier -> capability map. PURE DATA + lookup.
//
// Product: Apache-2.0 Open Source CLI (all local/BYOK agent capabilities free)
// with optional hosted cloud gateway & managed image/video packs.
//
// Tiers:
//   free    trial surface (coding via trial clock; free Flux teaser only)
//   coding  $10/mo coding; paid image/video draw from image-pack credits (gateway enforces)
//   pro     retired 2026-10-15 (existing subscribers only)
//   team    retired 2026-10-15 (existing subscribers only)
//
// Profiles (rollback switch):
//   paid   (default)  free: Flux teaser only; coding: pack credits; pro 50; team 100
//   legacy            free teaser 10 nakata; pro 300; team 1000
//
// Switch: SVELKA_ENTITLEMENTS_PROFILE=paid|legacy
// Gateway: NAKATA_ENTITLEMENTS_PROFILE

import type { LicenseTier } from "./types.ts";
import type { Resolution, StudioModel } from "../image/studio.ts";

export type EntitlementsProfile = "paid" | "legacy";

/** Local-First Pro capabilities gated behind a paid offline Ed25519 license. */
export type ProFeature =
	| "best_of_n"
	| "super_agent"
	| "channel_bridges"
	| "computer_use"
	| "audit_net";

export const ALL_PRO_FEATURES: readonly ProFeature[] = [
	"best_of_n",
	"super_agent",
	"channel_bridges",
	"computer_use",
	"audit_net",
];

export interface Entitlements {
	/** Image-studio models this tier may use. */
	imageModels: StudioModel[];
	/** Highest resolution this tier may request. */
	maxResolution: Resolution;
	/** Monthly image allowance the gateway enforces. null = unmetered (BYOK). */
	monthlyImageQuota: number | null;
	/** Video-studio models this tier may use (paid; none for free teaser).
	 *  Empty = video locked. There is NO per-tier seconds quota: video draws
	 *  from the same metered image-credit pool the gateway enforces. */
	videoModels: VideoModelId[];
	/** Proprietary local-first Pro capabilities unlocked by offline Ed25519 license. */
	proFeatures: readonly ProFeature[];
	/** Whether the tier may run team/shared features (reserved for later). */
	team: boolean;
}

/** Display ids for video studio (see src/video/studio.ts). */
export type VideoModelId = "seedance" | "seedance-2.5" | "kling-pro";

/** Public pricing / upgrade URL (CLI messages, /license). */
export const PRICING_URL = "https://nakata.app/pricing";

/** Full paid product map (2026-07-19 pin + coding $10 + free Flux + paid video). */
export const PAID_ENTITLEMENTS: Record<LicenseTier, Entitlements> = {
	free: {
		// Free Forever Apache-2.0 BYOK core + all local Pro capabilities + Flux teaser.
		imageModels: ["flux"],
		maxResolution: "2K",
		monthlyImageQuota: null,
		videoModels: [],
		proFeatures: ALL_PRO_FEATURES,
		team: false,
	},
	coding: {
		imageModels: ["flux", "nakata", "nakata-pro", "gpt-2", "gpt-2-5-flare", "gpt-2-5-sunburst"],
		maxResolution: "4K",
		monthlyImageQuota: null,
		videoModels: ["seedance", "seedance-2.5", "kling-pro"],
		proFeatures: ALL_PRO_FEATURES,
		team: false,
	},
	pro: {
		// Flux free daily still applies to free model; paid models use monthly quota separately later.
		imageModels: ["flux", "nakata", "nakata-pro", "gpt-2", "gpt-2-5-flare", "gpt-2-5-sunburst"],
		maxResolution: "4K",
		monthlyImageQuota: 50,
		videoModels: ["seedance", "seedance-2.5", "kling-pro"],
		proFeatures: ALL_PRO_FEATURES,
		team: false,
	},
	team: {
		imageModels: ["flux", "nakata", "nakata-pro", "gpt-2", "gpt-2-5-flare", "gpt-2-5-sunburst"],
		maxResolution: "4K",
		monthlyImageQuota: 100,
		videoModels: ["seedance", "seedance-2.5", "kling-pro"],
		proFeatures: ALL_PRO_FEATURES,
		team: true,
	},
};

/**
 * Pre-paid teaser map. coding tier mirrors free image (0 in paid sense for
 * image; legacy free still has teaser 10).
 */
export const LEGACY_ENTITLEMENTS: Record<LicenseTier, Entitlements> = {
	free: {
		imageModels: ["flux", "nakata"],
		maxResolution: "2K",
		monthlyImageQuota: 10,
		videoModels: [],
		proFeatures: ALL_PRO_FEATURES,
		team: false,
	},
	coding: {
		imageModels: ["flux"],
		maxResolution: "2K",
		monthlyImageQuota: 0,
		videoModels: [],
		proFeatures: ALL_PRO_FEATURES,
		team: false,
	},
	pro: {
		imageModels: ["flux", "nakata", "nakata-pro", "gpt-2", "gpt-2-5-flare", "gpt-2-5-sunburst"],
		maxResolution: "4K",
		monthlyImageQuota: 300,
		videoModels: ["seedance", "seedance-2.5", "kling-pro"],
		proFeatures: ALL_PRO_FEATURES,
		team: false,
	},
	team: {
		imageModels: ["flux", "nakata", "nakata-pro", "gpt-2", "gpt-2-5-flare", "gpt-2-5-sunburst"],
		maxResolution: "4K",
		monthlyImageQuota: 1000,
		videoModels: ["seedance", "seedance-2.5", "kling-pro"],
		proFeatures: ALL_PRO_FEATURES,
		team: true,
	},
};

const PROFILES: Record<EntitlementsProfile, Record<LicenseTier, Entitlements>> = {
	paid: PAID_ENTITLEMENTS,
	legacy: LEGACY_ENTITLEMENTS,
};

/** Active profile. Default paid. Unknown env values fall back to paid. */
export function activeEntitlementsProfile(
	env: NodeJS.ProcessEnv = process.env,
): EntitlementsProfile {
	const raw = (env.SVELKA_ENTITLEMENTS_PROFILE ?? "paid").trim().toLowerCase();
	return raw === "legacy" ? "legacy" : "paid";
}

function mapFor(
	env: NodeJS.ProcessEnv = process.env,
): Record<LicenseTier, Entitlements> {
	return PROFILES[activeEntitlementsProfile(env)];
}

export function entitlementsFor(
	tier: LicenseTier,
	env: NodeJS.ProcessEnv = process.env,
): Entitlements {
	return mapFor(env)[tier];
}

/** True if the tier may use the given image model. */
export function canUseImageModel(
	tier: LicenseTier,
	model: StudioModel,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return mapFor(env)[tier].imageModels.includes(model);
}

const RES_ORDER: Record<Resolution, number> = { "1K": 1, "2K": 2, "4K": 3 };

export function resolutionAllowed(
	tier: LicenseTier,
	res: Resolution,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const max = mapFor(env)[tier].maxResolution;
	return RES_ORDER[res] <= RES_ORDER[max];
}

/** True when the tier has any image capacity (models + quota > 0 or unmetered). */
export function canGenerateImage(
	tier: LicenseTier,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	const e = mapFor(env)[tier];
	if (e.imageModels.length === 0) return false;
	if (e.monthlyImageQuota === 0) return false;
	return true;
}

/** CLI-facing upgrade copy when paid image is locked (Flux teaser may still work). */
export function imageLockedMessage(tier: LicenseTier = "free"): string {
	const e = mapFor()[tier];
	if (e.imageModels.includes("flux")) {
		return (
			`Paid image models (Nakata / GPT-2) need the Coding plan and an image pack (current: ${tier}). ` +
			`Free teaser: GenerateImage / flux (daily free quota, HF or Pollinations). Plans: ${PRICING_URL}`
		);
	}
	return (
		`Image needs the Coding plan and an image pack (current plan: ${tier}). ` +
		`Plans: ${PRICING_URL}`
	);
}

/** True if the tier may use the given video model. */
export function canUseVideoModel(
	tier: LicenseTier,
	model: VideoModelId,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return mapFor(env)[tier].videoModels.includes(model);
}

/** True when the tier has any paid video capacity. */
export function canGenerateVideo(
	tier: LicenseTier,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return mapFor(env)[tier].videoModels.length > 0;
}

export function videoLockedMessage(tier: LicenseTier = "free"): string {
	return (
		`Video (Seedance / Kling Pro) needs the Coding plan and image-pack credits (current: ${tier}). ` +
		`Upgrade: ${PRICING_URL}`
	);
}

/** True when the tier includes the given local-first Pro capability. */
export function canUseProFeature(
	tier: LicenseTier,
	feature: ProFeature,
	env: NodeJS.ProcessEnv = process.env,
): boolean {
	return mapFor(env)[tier].proFeatures.includes(feature);
}

export function proFeatureLockedMessage(
	feature: ProFeature,
	tier: LicenseTier = "free",
): string {
	return (
		`Capability "${feature}" is unlocked in open-source BYOK mode (tier: ${tier}). ` +
		`Optional cloud gateway & media credits: ${PRICING_URL}`
	);
}
