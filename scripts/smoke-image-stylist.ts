#!/usr/bin/env bun
// Smoke test: the AI Director path (src/image/studio.ts generateStylist +
// directorPrompt + fallback, src/commands/builtin/image.ts --director parsing).
// Everything runs against a MOCK fetch (the fetchImpl seam): NO network, NO
// kie.ai credits. The live call is gated on the user actually invoking it.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveTokens } from "../src/auth/store.ts";
import { parseImageArgs } from "../src/commands/builtin/image.ts";
import {
	directorPrompt,
	fallbackStylistPrompt,
	generateStylist,
	POSE_HINTS,
	pickPoseHint,
	STYLIST_DIRECTOR_INSTRUCTION,
	stylistRoleMap,
} from "../src/image/studio.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

function resp(opts: { ok?: boolean; status?: number; json?: unknown; buf?: Uint8Array; ct?: string }): Response {
	return {
		ok: opts.ok ?? true,
		status: opts.status ?? 200,
		json: async () => opts.json ?? {},
		arrayBuffer: async () => (opts.buf ?? new Uint8Array([1, 2, 3])).buffer,
		headers: { get: (_h: string) => opts.ct ?? "image/jpeg" },
	} as unknown as Response;
}

/** gpt-5.5 /codex/v1/responses success payload. */
function directorJson(text: string, credits = 1.4): unknown {
	return { output: [{ content: [{ type: "output_text", text }] }], credits_consumed: credits };
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-stylist-"));
	const originalRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
	const originalGateway = process.env.SVELKA_GATEWAY_BASE_URL;
	try {
		process.env.SVELKA_RUNTIME_HOME = root;
		process.env.SVELKA_GATEWAY_BASE_URL = "https://gateway.test";
		saveTokens({ access_token: "gateway-token", expires_at: 0 }, root);
		// ── role map ─────────────────────────────────────────────────────────────
		check("roleMap: 1 ref = subject only", stylistRoleMap(1).includes("Image 1") && !stylistRoleMap(1).includes("Image 2"));
		check("roleMap: 2 refs = subject + hero garment", stylistRoleMap(2).includes("Image 2 = the EXCLUSIVE hero garment"));
		check("roleMap: 4 refs enumerates 2-4", stylistRoleMap(4).includes("Images 2-4"));

		// ── director instruction honors the user's brief ─────────────────────────
		check(
			"instruction: user overrides framing/angle/pose/lighting/background EXACTLY",
			STYLIST_DIRECTOR_INSTRUCTION.includes("framing, camera angle, pose, lighting and background EXACTLY"),
		);
		check("instruction: bans catalogue words", STYLIST_DIRECTOR_INSTRUCTION.includes("elegant/timeless/refined"));
		check("instruction: pocket rule (only visible pockets, never default)", STYLIST_DIRECTOR_INSTRUCTION.includes("POCKET RULE") && STYLIST_DIRECTOR_INSTRUCTION.includes("visibly has pockets"));
		check("instruction: walking only on explicit user request", STYLIST_DIRECTOR_INSTRUCTION.includes("WALKING RULE") && STYLIST_DIRECTOR_INSTRUCTION.includes("explicitly asks for it"));
		check("instruction: product inspection, no hallucinated features", STYLIST_DIRECTOR_INSTRUCTION.includes("PRODUCT INSPECTION") && STYLIST_DIRECTOR_INSTRUCTION.includes("NEVER invent"));

		// ── pose hints: contrapposto-weighted, no walking, no pocket ─────────────
		check("poses: every hint is contrapposto/weight-shift family", POSE_HINTS.every((h) => /contrapposto|weight/i.test(h)));
		check("poses: no walking, no hand-in-pocket in the pool", POSE_HINTS.every((h) => !/walk|stride|pocket/i.test(h)));
		check("poses: pickPoseHint wraps deterministically", pickPoseHint(0) === POSE_HINTS[0] && pickPoseHint(POSE_HINTS.length) === POSE_HINTS[0] && POSE_HINTS.includes(pickPoseHint()));
		check("instruction: minimal styling, referenced garment is the hero", STYLIST_DIRECTOR_INSTRUCTION.includes("STYLING MINIMALISM"));
		check("instruction: frame family full/knees/waist, garment stays visible", STYLIST_DIRECTOR_INSTRUCTION.includes("knees-to-head / waist-up") && STYLIST_DIRECTOR_INSTRUCTION.includes("fully and clearly visible"));

		// ── directorPrompt (mock fetch) ──────────────────────────────────────────
		{
			let sentBody = "";
			const r = await directorPrompt({
				brief: 'knees-to-head crop, low angle, "moody" warm light',
				imageUrls: ["http://u/1.jpg", "http://u/2.jpg"],
				key: "k",
				fetchImpl: (async (_url: string, init?: RequestInit) => {
					sentBody = String(init?.body ?? "");
					return resp({ json: directorJson("FINAL PROMPT", 0.68) });
				}) as unknown as typeof fetch,
			});
			const body = JSON.parse(sentBody);
			check("director: returns prompt + credits", r.prompt === "FINAL PROMPT" && r.credits === 0.68);
			check("director: gpt-5-5 medium effort", body.model === "gpt-5-5" && body.reasoning?.effort === "medium");
			check("director: brief lands in the instruction (quotes tamed)", sentBody.includes("knees-to-head crop") && sentBody.includes("'moody'"));
			check(
				"director: vision over both refs",
				body.input?.[0]?.content?.filter((c: { type: string }) => c.type === "input_image").length === 2,
			);
		}
		{
			let threw = "";
			try {
				await directorPrompt({ brief: "b", imageUrls: ["u"], key: "k", fetchImpl: (async () => resp({ json: { output: [] } })) as unknown as typeof fetch });
			} catch (e) { threw = String(e); }
			check("director: empty answer throws", threw.includes("empty"));
		}
		{
			let threw = "";
			try {
				await directorPrompt({ brief: "b", imageUrls: ["u"], key: "k", fetchImpl: (async () => resp({ ok: false, status: 500 })) as unknown as typeof fetch });
			} catch (e) { threw = String(e); }
			check("director: HTTP failure throws", threw.includes("500"));
		}

		// ── fallback prompt ──────────────────────────────────────────────────────
		{
			const f = fallbackStylistPrompt("gray concrete wall, arms crossed", 3);
			check("fallback: carries the brief verbatim", f.includes("gray concrete wall, arms crossed"));
			check("fallback: keeps the role map + negatives", f.includes("Images 2-3") && f.includes("NEGATIVES"));
		}

		// ── generateStylist orchestration (mock fetch, real temp files) ──────────
		const img = (name: string): string => {
			const p = join(root, name);
			writeFileSync(p, Buffer.alloc(64, 1));
			return p;
		};
		{
			// Happy path: upload x2 → director → createTask (image_input!) → poll → download.
			const calls: string[] = [];
			let createBody = "";
			const mock = (async (url: string, init?: RequestInit): Promise<Response> => {
				const u = String(url);
				calls.push(u);
				if (u.includes("file-stream-upload")) return resp({ json: { data: { downloadUrl: `http://kie/ref${calls.length}.jpg` } } });
				if (u.includes("/codex/v1/responses")) return resp({ json: directorJson("DIRECTED SHOT", 1.1) });
				if (u === "https://gateway.test/images") { createBody = String(init?.body ?? ""); return resp({ json: { image_url: "http://kie/out.jpg", credits_remaining: 8 } }); }
				return resp({ buf: new Uint8Array([9, 9]) }); // download
			}) as unknown as typeof fetch;
			const r = await generateStylist({
				brief: "zara editorial full body",
				imagePaths: [img("model.jpg"), img("garment.png")],
				aspect: "3:4",
				resolution: "2K",
				key: "k",
				fetchImpl: mock,
				pollIntervalMs: 0,
				outDir: join(root, "out"),
				open: false,
			});
			const cb = JSON.parse(createBody);
			check("stylist: render uses the director's prompt", cb.prompt === "DIRECTED SHOT");
			check("stylist: managed render receives the reference images", Array.isArray(cb.image_urls) && cb.image_urls.length === 2);
			check("stylist: backend pinned to nano-banana-pro", cb.model === "nano-banana-pro");
			check("stylist: render stays on the managed gateway", calls.includes("https://gateway.test/images") && !calls.some((url) => url.includes("createTask")));
			check("stylist: result written + metadata", existsSync(r.path) && r.directorCredits === 1.1 && !r.usedFallback && r.promptUsed === "DIRECTED SHOT");
		}
		{
			// Director down → deterministic fallback, the run still renders.
			let createBody = "";
			const mock = (async (url: string, init?: RequestInit): Promise<Response> => {
				const u = String(url);
				if (u.includes("file-stream-upload")) return resp({ json: { data: { downloadUrl: "http://kie/r.jpg" } } });
				if (u.includes("/codex/v1/responses")) return resp({ ok: false, status: 503 });
				if (u === "https://gateway.test/images") { createBody = String(init?.body ?? ""); return resp({ json: { image_url: "http://kie/out.jpg" } }); }
				return resp({});
			}) as unknown as typeof fetch;
			const r = await generateStylist({
				brief: "paris street at dusk",
				imagePaths: [img("m2.jpg")],
				aspect: "3:4",
				resolution: "2K",
				key: "k",
				fetchImpl: mock,
				pollIntervalMs: 0,
				outDir: join(root, "out2"),
				open: false,
			});
			check("stylist: director 503 → fallback used, run survives", r.usedFallback && r.directorCredits === 0);
			check("stylist: fallback prompt carries the brief", JSON.parse(createBody).prompt.includes("paris street at dusk"));
		}
		{
			let threw = "";
			try {
				await generateStylist({ brief: "x", imagePaths: [], aspect: "3:4", resolution: "2K", key: "k", open: false });
			} catch (e) { threw = String(e); }
			check("stylist: zero refs is a hard error", threw.includes("at least one reference"));
		}

		// ── /image --director parsing (--stylist alias) ──────────────────────────
		{
			const p = parseImageArgs("full body zara look --director --img a.jpg --img b.jpg");
			check("parse: --director pins nakata-pro + 3:4 + 4K defaults", p.ok && p.value.stylist && p.value.model === "nakata-pro" && p.value.aspect === "3:4" && p.value.resolution === "4K");
		}
		{
			const p = parseImageArgs("look --stylist --img a.jpg --aspect 9:16 --res 2K");
			check("parse: --stylist alias + flags beat director defaults", p.ok && p.value.stylist && p.value.aspect === "9:16" && p.value.resolution === "2K");
		}
		{
			const p = parseImageArgs("look --director");
			check("parse: --director without --img is rejected", !p.ok && p.error.includes("--img"));
		}
	} finally {
		if (originalRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = originalRuntimeHome;
		if (originalGateway === undefined) delete process.env.SVELKA_GATEWAY_BASE_URL;
		else process.env.SVELKA_GATEWAY_BASE_URL = originalGateway;
		rmSync(root, { recursive: true, force: true });
	}

	console.error(`\nsmoke-image-stylist: ${pass} passed, ${fail} failed`);
	if (fail > 0) process.exit(1);
}

await main();
