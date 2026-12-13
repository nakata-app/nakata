// PHASE-5 e2e visual verification: render a full TUI2 frame through the ANSI
// screen emulator and assert on the *visible* screen state. This is the
// headless equivalent of eyeballing the terminal — no PTY, no browser.
import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { inspectVerb } from "../agent/activity.ts";
import { createFrameWriter } from "../interactive-core/frame-writer.ts";
import type { TranscriptRow } from "../interactive-core/turn-state.ts";
import { AnsiScreen } from "./ansi-screen.ts";
import { getTheme } from "./shared/theme.ts";
import { renderView } from "./view.ts";

const W = 72;
const H = 28;

function frame(wireDockOpen = false, width = W, height = H) {
	const theme = getTheme("graphite");
	const state = {
		rows: [
			{ kind: "user" as const, content: "selam, wire intercom'u incele", id: "u1", revision: 0, status: "complete" as const },
			{ kind: "assistant" as const, content: "**Tamam.** wire-intercom'u inceledim, wire'a port ettim.", id: "a1", revision: 0, status: "complete" as const },
			{
				kind: "tool" as const,
				name: "Bash",
				preview: "cargo build --release",
				content: "Finished release build",
				id: "t1",
				revision: 0,
				status: "complete" as const,
			},
			{
				kind: "tool" as const,
				name: "Bash",
				preview: "cargo test",
				content: "test result: ok",
				id: "t2",
				revision: 0,
				status: "complete" as const,
			},
			{
				kind: "tool" as const,
				name: "Bash",
				preview: "cargo clippy",
				content: "no warnings",
				id: "t3",
				revision: 0,
				status: "complete" as const,
			},
			{ kind: "assistant" as const, content: "Build bitti. `wire discover` ile 2 online peer gördüm.", id: "a2", revision: 0, status: "complete" as const },
		],
		hiddenRows: 0,
		input: "> wire intercom",
		cursor: 15,
		busy: true,
		busyElapsedMs: 2500,
		themeName: "graphite",
		modelName: "deepseek/deepseek-chat",
		cwd: join(homedir(), "Projects", "svelka-work"),
		effort: "medium",
		wireAgents: [
			{ id: "019fe145", hostname: "tui2", status: "online", live: "idle" },
			{ id: "f9217a11", hostname: "hermes", status: "online", live: "thinking" },
		],
		wireDockOpen,
	};
	const lines = renderView(state, { width, height, theme });
	const screen = new AnsiScreen(width, height);
	// Frame-writer parity: each line is placed with an explicit cursor move
	// (CSI row;col H), NOT joined with \n. Full-width rows joined with \n
	// double-advance the emulator's cursor (wrap + LF), scrolling the top
	// rows off-screen and hiding the presence band.
	screen.write(lines.map((line, i) => `\x1b[${i + 1};1H${line}`).join(""));
	return screen.snapshot();
}

describe("e2e visual snapshot", () => {
	test("full frame renders the expected visible rows", () => {
		const snap = frame();
		// Transcript: padded user band, conversational assistant (no divider),
		// then the three consecutive Bash calls (cargo build / test / clippy) are
		// all verification work, so they collapse into ONE compact activity summary
		// on the normal background ("● Verified ▸" + counts). Semantic phase, not the
		// concrete command — the live Braille command band is the separate layer.
		// No banded tool card, no per-call rows.
		const base = snap.rows.findIndex((r) => r.includes("selam, wire intercom'u incele"));
		expect(base).toBeGreaterThanOrEqual(0);
		expect(snap.rows[base + 2]).toBe("Tamam. wire-intercom'u inceledim, wire'a port ettim.");
		expect(snap.rows[base + 3]!.trim()).toBe("● Verified ▸");
		expect(snap.rows[base + 4]!.trim()).toBe("3 checks");
		// Turn boundary: the user row gets a full-width rule above it; the
		// activity→reply boundary stays a BLANK ROW (whitespace, not a rule).
		expect(snap.rows[base + 5]).toBe("");
		expect(snap.rows.filter((r) => r === "─".repeat(W))).toHaveLength(1);
		// Busy activity, compact peer trigger and footer. The full peer dock is
		// opt-in, so the default frame keeps a single-line trigger above the
		// transcript without stealing vertical space.
		const presenceIdx = snap.rows.findIndex((r) => r.includes("Alt+P open"));
		expect(presenceIdx).toBeGreaterThanOrEqual(0);
		expect(snap.rows[presenceIdx]).toContain("◈ peers · 2 online");
		expect(snap.rows[base + 6]).toBe("Build bitti. wire discover ile 2 online peer gördüm.");
		expect(snap.rows[base + 7]).toBe("");
		expect(snap.rows[base + 8]).toBe("");
		// Provider-only work is a moving Working shimmer; its plain snapshot is stable.
		expect(snap.rows[base + 9]).toBe("● Working · 2.5s");
		expect(snap.rows[base + 10]).toBe("");
		expect(snap.rows[base + 12]).toBe("> wire intercom█");
		const footerIdx = snap.rows.findIndex((r) => r.includes("shift+tab mode"));
		expect(snap.rows[footerIdx]).toBe("shift+tab mode   deepseek/deepseek-chat ›medium · ~/Projects/svelka-work");
		// Wire presence trigger reports the live peer count.
		expect(snap.rows.join("\n")).toContain("2 online");
	});
	test("wide terminals compose the peer dock on the right edge", () => {
		const wideW = 96;
		const snap = frame(true, wideW);
		expect(snap.rows.join("\n")).toContain("WIRE FLEET");
		expect(snap.rows.join("\n")).toContain("hermes");
		expect(snap.rows.join("\n")).toContain("THINKING");
		expect(snap.rows.join("\n")).toContain("selam, wire intercom'u incele");
		expect(snap.rows.every((row) => row.length <= wideW)).toBe(true);
	});
	test("model picker frame paints the orange search frame and key dots", () => {
		// The render reads API keys from env; clear them so the "(no key)"
		// branch is exercised regardless of the host machine's secrets. Also clear
		// SVELKA_PROVIDER: resolveProviderConfig falls back to the global provider
		// override when the model id isn't self-identifying (the test fixtures
		// "deepseek/deepseek-chat" / "openai/gpt-4o" detect as "custom"), so a host
		// SVELKA_PROVIDER=ollama would mark every row with OLLAMA_API_KEY instead.
		const saved = {
			DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
			OPENAI_API_KEY: process.env.OPENAI_API_KEY,
			ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
			GEMINI_API_KEY: process.env.GEMINI_API_KEY,
			SVELKA_PROVIDER: process.env.SVELKA_PROVIDER,
			SVELKA_PROVIDER_KEY: process.env.SVELKA_PROVIDER_KEY,
			SVELKA_PROVIDER_KEYS: process.env.SVELKA_PROVIDER_KEYS,
		};
		delete process.env.DEEPSEEK_API_KEY;
		delete process.env.OPENAI_API_KEY;
		delete process.env.ANTHROPIC_API_KEY;
		delete process.env.GEMINI_API_KEY;
		delete process.env.SVELKA_PROVIDER;
		delete process.env.SVELKA_PROVIDER_KEY;
		delete process.env.SVELKA_PROVIDER_KEYS;
		try {
			const theme = getTheme("graphite");
			const state = {
				rows: [],
				hiddenRows: 0,
				input: "",
				cursor: 0,
				busy: false,
				busyElapsedMs: 0,
				themeName: "graphite",
				modelName: "deepseek/deepseek-chat",
				cwd: "/Users/macmini/Projects/svelka-work",
				effort: "medium",
				modelPicker: {
					models: ["deepseek/deepseek-chat", "openai/gpt-4o"],
					current: "deepseek/deepseek-chat",
					query: "",
					selected: 0,
				},
			};
			const lines = renderView(state, { width: W, height: H, theme });
			const screen = new AnsiScreen(W, H);
			screen.write(lines.join("\n"));
			const snap = screen.snapshot();
			const text = snap.rows.join("\n");
			expect(text).toContain("Select model");
			expect(text).toContain("Type to search models");
			// Key-availability dot is env-dependent (no API key in tests → ○); assert
			// on either dot plus the (no key) note, not a specific glyph.
			expect(text).toMatch(/[●○] deepseek\/deepseek-chat/);
			expect(text).toContain("(no key)");
			// The orange accent is emitted on the raw frame (the plain-text snapshot
			// strips SGR by design): the search box border, outer panel and key dot.
			expect(lines.join("\n")).toContain("\x1b[38;2;235;218;155m");
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	test("shrinking a filtered model picker clears every row from the taller frame", () => {
		const theme = getTheme("graphite");
		const base = {
			rows: [],
			hiddenRows: 0,
			input: "",
			cursor: 0,
			busy: false,
			busyElapsedMs: 0,
			themeName: "graphite",
			modelName: "mock-model",
			cwd: "/tmp/parity",
			effort: "medium",
		};
		const models = [
			...Array.from({ length: 40 }, (_, index) => `provider/model-${index}`),
			"nvidia/nemotron-3-ultra-550b-a55b:free",
		];
		const first = renderView(
			{ ...base, modelPicker: { models, current: "mock-model", query: "", selected: 0 } },
			{ width: W, height: H, theme },
		);
		const second = renderView(
			{
				...base,
				modelPicker: { models, current: "mock-model", query: "nemotron", selected: 0 },
			},
			{ width: W, height: H, theme },
		);
		const screen = new AnsiScreen(W, H);
		const listeners = new Map<string, (...args: unknown[]) => void>();
		const writer = createFrameWriter({
			output: {
				write(chunk) {
					screen.write(chunk);
					return true;
				},
				on(event, listener) {
					listeners.set(event, listener);
				},
				off(event) {
					listeners.delete(event);
				},
			},
			synchronized: false,
			onClose: () => {},
			onError: () => {},
		});
		writer.writeFrame({ version: 1, lines: first, cursor: { row: H, col: 1, visible: false } });
		writer.writeFrame({ version: 2, lines: second, cursor: { row: H, col: 1, visible: false } });
		const rows = screen.snapshot().rows;
		const panelTop = rows.findIndex((line) => line.includes("╭"));
		expect(panelTop).toBeGreaterThan(0);
		expect(rows.slice(0, panelTop).every((line) => line === "")).toBe(true);
	});

	// PHASE-5 narrated activity stream: render a full investigating → implementing
	// → verifying beat sequence (narration row + its tool + result) followed by
	// the final answer, and assert on the VISIBLE screen. This is the headless
	// equivalent of watching the live TUI: the user sees phase-labelled narration
	// leading each action, and the final answer never repeats the narration.
	test("narrated activity stream renders phase beats without duplicating narration", () => {
		const theme = getTheme("graphite");
		const row = (
			id: string,
			extra: Partial<TranscriptRow> & Pick<TranscriptRow, "kind" | "content">,
		): TranscriptRow => ({ id, revision: 0, status: "complete", ...extra });
		const state = {
			rows: [
				row("u1", { kind: "user", content: "aktivite akışını kur" }),
				row("act1", {
					kind: "activity",
					content: "Önce mevcut reducer'ı okuyup yapıyı anlayacağım.",
					phase: "investigating",
					importance: "major",
				}),
				row("t1", { kind: "tool", name: "Read", preview: "reducer.ts", content: "ok" }),
				row("act2", {
					kind: "activity",
					content: "Şimdi activity dalını ekliyorum.",
					phase: "implementing",
					importance: "major",
				}),
				row("t2", { kind: "tool", name: "Edit", preview: "reducer.ts", content: "applied" }),
				row("act3", {
					kind: "activity",
					content: "Testleri koşturup doğrulayacağım.",
					phase: "verifying",
					importance: "major",
				}),
				row("t3", { kind: "tool", name: "Bash", preview: "bun test", content: "pass" }),
				row("a1", { kind: "assistant", content: "Bitti: aktivite akışı çalışıyor." }),
			],
			hiddenRows: 0,
			input: "> ",
			cursor: 2,
			busy: false,
			busyElapsedMs: 0,
			themeName: "graphite",
			modelName: "deepseek/deepseek-chat",
			cwd: join(homedir(), "Projects", "svelka-work"),
			effort: "medium",
			wireAgents: [],
			wireDockOpen: false,
		};
		const lines = renderView(state, { width: W, height: 40, theme });
		const screen = new AnsiScreen(W, 40);
		screen.write(
			lines.map((line, i) => `\x1b[${i + 1};1H${line}`).join(""),
		);
		const rows = screen.snapshot().rows;
		const all = rows.join("\n");

		// Each phase beat renders its labelled header in the visible screen — the
		// user feels investigating → implementing → verifying.
		expect(all).toContain(`● ${inspectVerb()}`);
		expect(all).toContain("● Implementing");
		expect(all).toContain("● Verifying");
		// The narration text is visible under its header…
		expect(all).toContain("activity dalını ekliyorum");
		// …and the final answer is present…
		expect(all).toContain("aktivite akışı çalışıyor");
		// …but the answer body NEVER repeats a narration line (no duplication).
		const answerIdx = rows.findIndex((r) => r.includes("Bitti: aktivite"));
		expect(answerIdx).toBeGreaterThanOrEqual(0);
		expect(rows.slice(answerIdx).join("\n")).not.toContain("reducer'ı okuyup");
		expect(rows.slice(answerIdx).join("\n")).not.toContain("dalını ekliyorum");
		// Phase-beat ordering is preserved top-to-bottom.
		const iInv = rows.findIndex((r) => r.includes("● Inspecting"));
		const iImp = rows.findIndex((r) => r.includes("● Implementing"));
		const iVer = rows.findIndex((r) => r.includes("● Verifying"));
		expect(iInv).toBeLessThan(iImp);
		expect(iImp).toBeLessThan(iVer);
	});
});
