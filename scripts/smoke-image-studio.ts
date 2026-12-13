#!/usr/bin/env bun
// Smoke test: the Image Studio backend (src/image/studio.ts). validateImages runs
// against real temp files; uploadImage + generate run against a MOCK fetch (the
// fetchImpl seam) with pollIntervalMs:0, so NO network, NO kie.ai credits. The
// live kie.ai call is gated on approval at the command layer.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ASPECT_RATIOS,
	assistPrompt,
	CreditsError,
	generate,
	loadReferenceImages,
	modelSpec,
	RESOLUTIONS,
	RenderFailedError,
	STUDIO_MODEL_LABELS,
	uploadImage,
	validateImages,
} from "../src/image/studio.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) { pass++; console.error(`  ok   ${name}`); }
	else { fail++; console.error(`  FAIL ${name}`); }
}

// Minimal Response-like object for the mock fetch.
function resp(opts: { ok?: boolean; status?: number; json?: unknown; buf?: Uint8Array; ct?: string }): Response {
	return {
		ok: opts.ok ?? true,
		status: opts.status ?? 200,
		json: async () => opts.json ?? {},
		arrayBuffer: async () => (opts.buf ?? new Uint8Array([1, 2, 3])).buffer,
		headers: { get: (_h: string) => opts.ct ?? "image/png" },
	} as unknown as Response;
}

async function main(): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "svelka-img-"));
	const originalRuntimeHome = process.env.SVELKA_RUNTIME_HOME;
	const originalNakataRuntimeHome = process.env.NAKATA_RUNTIME_HOME;
	const originalGateway = process.env.SVELKA_GATEWAY_BASE_URL;
	try {
		process.env.SVELKA_RUNTIME_HOME = root;
		// nakataEnv reads NAKATA_* first; unset it or the operator's real home leaks in.
		delete process.env.NAKATA_RUNTIME_HOME;
		delete process.env.SVELKA_GATEWAY_BASE_URL;
		// ── specs / constants ────────────────────────────────────────────────────
		check("modelSpec maps nakata-pro → nano-banana-pro", modelSpec("nakata-pro").t2i === "nano-banana-pro");
		check("modelSpec routes Nakata to Nano Banana 2.1 for both modes",
		modelSpec("nakata").t2i === "nano-banana-2-1" && modelSpec("nakata").i2i === "nano-banana-2-1" &&
			modelSpec("nakata").imageParam === "image_input" && modelSpec("nakata").maxImages === 10);
		check("labels hide the backend", STUDIO_MODEL_LABELS["gpt-2"] === "GPT-2");
		check("aspect ratios + resolutions exposed", ASPECT_RATIOS.includes("16:9") && RESOLUTIONS.includes("4K"));

		// ── validateImages (real temp files) ─────────────────────────────────────
		const png = (name: string, bytes: number): string => {
			const p = join(root, name);
			writeFileSync(p, Buffer.alloc(bytes, 1));
			return p;
		};
		check("validate: 0 files is an error", !(await validateImages("nakata", [])).ok);
		{
			const ok = await validateImages("nakata", [png("a.png", 1000), png("b.jpg", 2000)]);
			check("validate: good files pass with byte counts", ok.ok && ok.files.length === 2 && ok.files[0]?.bytes === 1000);
		}
		{
			const r = await validateImages("nakata-pro", [png("w.gif", 10)]);
			check("validate: wrong format rejected", !r.ok && r.errors.some((e) => e.includes("unsupported format")));
		}
		{
			const r = await validateImages("nakata", [join(root, "ghost.png")]);
			check("validate: missing file rejected", !r.ok && r.errors.some((e) => e.includes("file not found")));
		}
		{
			// nakata-pro caps at 8 images.
			const many = Array.from({ length: 9 }, (_, i) => png(`m${i}.png`, 10));
			const r = await validateImages("nakata-pro", many);
			check("validate: too many images rejected", !r.ok && r.errors.some((e) => e.includes("at most 8 images")));
		}
		{
			// Managed Nakata 2.1 uploads are signature-checked and capped at 5MB/file.
			const big = png("big.png", 5 * 1024 * 1024 + 1);
			const r = await validateImages("nakata", [big]);
			check("validate: oversize file rejected", !r.ok && r.errors.some((e) => e.includes("at most 5MB per file")));
		}

		// ── assistPrompt (fake completer, no model call) ─────────────────────────
		{
			let sawSystem = "";
			let sawUser = "";
			const fake = async (system: string, user: string) => { sawSystem = system; sawUser = user; return "  A cinematic red fox in golden-hour snow, 85mm.  "; };
			const out = await assistPrompt("fox in snow", fake);
			check("assistPrompt returns the trimmed polished prompt", out === "A cinematic red fox in golden-hour snow, 85mm.");
			check("assistPrompt sends the prompt-engineer system + the rough idea", sawSystem.includes("prompt engineer") && sawUser === "fox in snow");
		}
		{
			let sawUser = "";
			const fake = async (_s: string, user: string) => { sawUser = user; return "x"; };
			await assistPrompt("   ", fake);
			check("assistPrompt falls back to an instruction when rough is empty", sawUser.includes("Write a detailed image generation prompt"));
		}
		{
			// Reference images must reach the model (vision): assistPrompt forwards them
			// to the completer as a third arg so the wizard's dropped refs actually
			// inform the polished prompt. No images → omit, keeping text-only callers intact.
			let sawImages: unknown;
			const fake = async (_s: string, _u: string, images?: unknown) => { sawImages = images; return "y"; };
			const refs = [{ mediaType: "image/png", data: "QUJD" }];
			await assistPrompt("fox", fake, refs);
			check("assistPrompt forwards reference images to the completer",
				Array.isArray(sawImages) && (sawImages as { mediaType: string }[]).length === 1 &&
				(sawImages as { mediaType: string }[])[0]?.mediaType === "image/png");
		}

		// ── loadReferenceImages (paths → base64 ImageContent, bad inputs skipped) ─
		{
			const refPng = join(root, "ref.png");
			const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]);
			writeFileSync(refPng, bytes);
			const loaded = loadReferenceImages([refPng, join(root, "ghost.png"), png("notimg.txt", 10)]);
			check("loadReferenceImages encodes a real image to base64 ImageContent",
				loaded.length === 1 && loaded[0]?.mediaType === "image/png" && loaded[0]?.data === bytes.toString("base64"));
			check("loadReferenceImages drops missing + non-image paths", loaded.length === 1);
			check("loadReferenceImages returns [] for no paths", loadReferenceImages([]).length === 0);
		}

		// ── uploadImage (mock fetch) ─────────────────────────────────────────────
		const localImg = join(root, "up.png");
		writeFileSync(localImg, Buffer.alloc(64, 7));
		{
			const fetchImpl = async () => resp({ json: { data: { downloadUrl: "https://kie/u1.png" } } });
			check("upload returns data.downloadUrl", (await uploadImage(localImg, "k", fetchImpl as unknown as typeof fetch)) === "https://kie/u1.png");
		}
		{
			const fetchImpl = async () => resp({ json: { fileUrl: "https://kie/u2.png" } });
			check("upload falls back to top-level fileUrl", (await uploadImage(localImg, "k", fetchImpl as unknown as typeof fetch)) === "https://kie/u2.png");
		}
		{
			const fetchImpl = async () => resp({ ok: false, status: 413 });
			let threw = ""; try { await uploadImage(localImg, "k", fetchImpl as unknown as typeof fetch); } catch (e) { threw = String(e); }
			check("upload throws on HTTP error", threw.includes("upload HTTP 413"));
		}
		{
			const fetchImpl = async () => resp({ json: { msg: "no file" } });
			let threw = ""; try { await uploadImage(localImg, "k", fetchImpl as unknown as typeof fetch); } catch (e) { threw = String(e); }
			check("upload throws when no url returned", threw.includes("no file"));
		}

		// ── generate (mock fetch, pollIntervalMs:0) ──────────────────────────────
		// Routes: createTask → taskId; recordInfo → success+resultUrls; image → bytes.
		const okFetch = (): typeof fetch => {
			return (async (url: string) => {
				if (url.includes("createTask")) return resp({ json: { data: { taskId: "t1" } } });
				if (url.includes("recordInfo")) return resp({ json: { data: { state: "success", resultJson: JSON.stringify({ resultUrls: ["https://img/out.png"] }) } } });
				return resp({ buf: new Uint8Array([9, 9, 9]), ct: "image/png" }); // download
			}) as unknown as typeof fetch;
		};
		{
			const out = join(root, "gen-out");
			const r = await generate({ model: "nakata", mode: "t2i", prompt: "a cat", aspect: "16:9", resolution: "1K", key: "k", fetchImpl: okFetch(), pollIntervalMs: 0, pollAttempts: 3, outDir: out, open: false });
			check("generate (t2i) downloads + writes a file", existsSync(r.path) && r.path.endsWith(".png"));
			check("generate reports the model label + real model", r.modelLabel === "Nakata" && r.realModel === "nano-banana-2-1");
		}
		{
			let threw = ""; try {
				await generate({ model: "nakata", mode: "i2i", prompt: "x", aspect: "1K" as never, resolution: "1K", key: "k", fetchImpl: okFetch(), pollIntervalMs: 0, outDir: root, open: false });
			} catch (e) { threw = String(e); }
			check("generate (i2i) without input images throws", threw.includes("needs at least one input image"));
		}
		{
		// i2i happy path for a BYOK-capable model: assert its imageParam reaches
		// the direct KIE createTask body.
			const sent: Record<string, unknown> = {};
			const captureFetch = (async (url: string, init?: RequestInit) => {
				if (url.includes("createTask")) {
					Object.assign(sent, JSON.parse(String(init?.body)));
					return resp({ json: { data: { taskId: "t1" } } });
				}
				if (url.includes("recordInfo")) return resp({ json: { data: { state: "success", resultJson: JSON.stringify({ resultUrls: ["https://img/o.png"] }) } } });
				return resp({ buf: new Uint8Array([1]), ct: "image/png" });
			}) as unknown as typeof fetch;
			const out = join(root, "i2i-out");
		await generate({ model: "nakata", mode: "i2i", prompt: "make it pop", imageUrls: ["https://u/1.png", "https://u/2.png"], aspect: "3:4", resolution: "2K", key: "k", fetchImpl: captureFetch, pollIntervalMs: 0, pollAttempts: 3, outDir: out, open: false });
			const input = sent.input as Record<string, unknown>;
			check("i2i sends the nakata imageParam (image_input)", Array.isArray(input?.image_input) && (input.image_input as string[]).length === 2);
			check("i2i createTask uses the real Nano Banana 2.1 model name", sent.model === "nano-banana-2-1");
		}
		{
			const fetchImpl = (async (url: string) => (url.includes("createTask") ? resp({ ok: false, status: 500 }) : resp({}))) as unknown as typeof fetch;
			let threw = ""; try { await generate({ model: "gpt-2", mode: "t2i", prompt: "x", aspect: "4:3", resolution: "2K", key: "k", fetchImpl, pollIntervalMs: 0, outDir: root, open: false }); } catch (e) { threw = String(e); }
			check("generate throws on createTask HTTP error", threw.includes("createTask HTTP 500"));
		}
		{
			const fetchImpl = (async (url: string) => (url.includes("createTask") ? resp({ json: { msg: "quota" } }) : resp({}))) as unknown as typeof fetch;
			let threw = ""; try { await generate({ model: "gpt-2", mode: "t2i", prompt: "x", aspect: "4:3", resolution: "2K", key: "k", fetchImpl, pollIntervalMs: 0, outDir: root, open: false }); } catch (e) { threw = String(e); }
			check("generate throws when no taskId (carries msg)", threw.includes("quota"));
		}
		{
			const fetchImpl = (async (url: string) => {
				if (url.includes("createTask")) return resp({ json: { data: { taskId: "t1" } } });
				if (url.includes("recordInfo")) return resp({ json: { data: { state: "fail", failMsg: "nsfw blocked" } } });
				return resp({});
			}) as unknown as typeof fetch;
			let threw = ""; let errKind = ""; try { await generate({ model: "nakata", mode: "t2i", prompt: "x", aspect: "4:3", resolution: "1K", key: "k", fetchImpl, pollIntervalMs: 0, pollAttempts: 3, outDir: root, open: false }); } catch (e) { threw = String(e); errKind = e instanceof RenderFailedError ? "render-failed" : "other"; }
			check("generate throws on a failed task (carries failMsg)", threw.includes("nsfw blocked"));
			// state=fail must be a RenderFailedError so a paid caller can refund it
			// (kie does not bill a failed render).
			check("failed task throws RenderFailedError (refundable)", errKind === "render-failed");
		}
		{
			// recordInfo never succeeds → poll exhausts → timeout.
			const fetchImpl = (async (url: string) => {
				if (url.includes("createTask")) return resp({ json: { data: { taskId: "t1" } } });
				if (url.includes("recordInfo")) return resp({ json: { data: { state: "running" } } });
				return resp({});
			}) as unknown as typeof fetch;
			let threw = ""; let isRenderFail = false; try { await generate({ model: "nakata", mode: "t2i", prompt: "x", aspect: "4:3", resolution: "1K", key: "k", fetchImpl, pollIntervalMs: 0, pollAttempts: 3, outDir: root, open: false }); } catch (e) { threw = String(e); isRenderFail = e instanceof RenderFailedError; }
			check("generate times out when the task never finishes", threw.includes("timed out"));
			// A timeout is NOT a RenderFailedError: kie may still be rendering, so a
			// paid caller must NOT refund it.
			check("timeout is not RenderFailedError (not refundable)", !isRenderFail);
		}
		{
			// createTask 402 → CreditsError (no task ran → refundable).
			const fetchImpl = (async (url: string) => (url.includes("createTask") ? resp({ ok: false, status: 402 }) : resp({}))) as unknown as typeof fetch;
			let isCredits = false; try { await generate({ model: "gpt-2", mode: "t2i", prompt: "x", aspect: "4:3", resolution: "2K", key: "k", fetchImpl, pollIntervalMs: 0, outDir: root, open: false }); } catch (e) { isCredits = e instanceof CreditsError; }
			check("createTask 402 throws CreditsError (refundable)", isCredits);
		}
	} finally {
		if (originalRuntimeHome === undefined) delete process.env.SVELKA_RUNTIME_HOME;
		else process.env.SVELKA_RUNTIME_HOME = originalRuntimeHome;
		if (originalNakataRuntimeHome === undefined) delete process.env.NAKATA_RUNTIME_HOME;
		else process.env.NAKATA_RUNTIME_HOME = originalNakataRuntimeHome;
		if (originalGateway === undefined) delete process.env.SVELKA_GATEWAY_BASE_URL;
		else process.env.SVELKA_GATEWAY_BASE_URL = originalGateway;
		rmSync(root, { recursive: true, force: true });
	}
	console.error(`\nsmoke-image-studio: ${pass} passed, ${fail} failed`);
	process.exit(fail === 0 ? 0 : 1);
}

main();
