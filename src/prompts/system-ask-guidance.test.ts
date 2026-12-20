// Mode-aware AskUserQuestion guidance: otonom modda "sorma" kuralı korunur,
// diğer tüm modlarda (bypassPermissions, default, acceptEdits, plan) soru
// sormak first-class bir hareket olarak teşvik edilir. Regresyon: modeller
// uzun süredir AskUserQuestion'ı hiç kullanmıyordu çünkü prompt'taki "last
// resort" çerçevesi tüm modlarda soruyu caydırıcıydı (2026-08-30).

import { describe, expect, test } from "bun:test";
import { buildLazyFullRegistry } from "../cli/registry-setup.ts";
import { clearSystemPromptSections } from "../constants/systemPromptSections.ts";
import {
	askUserQuestionGuidance,
	computeSimpleEnvInfo,
	getSystemPrompt,
	isAutonomousMode,
} from "./system.ts";

describe("isAutonomousMode", () => {
	test("yalnızca autoMode otonom sayılır", () => {
		expect(isAutonomousMode("autoMode")).toBe(true);
		expect(isAutonomousMode("default")).toBe(false);
		expect(isAutonomousMode("bypassPermissions")).toBe(false);
		expect(isAutonomousMode("acceptEdits")).toBe(false);
		expect(isAutonomousMode("plan")).toBe(false);
		expect(isAutonomousMode(null)).toBe(false);
	});

	test("SVELKA_AUTO_MODE=1 de otonom sayılır (headless --auto paritesi)", () => {
		const prev = process.env.SVELKA_AUTO_MODE;
		try {
			process.env.SVELKA_AUTO_MODE = "1";
			// mode null olsa bile env auto-approval'ı silahlandırır; prompt
			// "sorma" kuralını yansıtmalı, yoksa model permission/continue sorar.
			expect(isAutonomousMode(null)).toBe(true);
			expect(isAutonomousMode("default")).toBe(true);
		} finally {
			if (prev === undefined) delete process.env.SVELKA_AUTO_MODE;
			else process.env.SVELKA_AUTO_MODE = prev;
		}
	});
});

describe("oturum yetkisi ve görev sürekliliği", () => {
	for (const variant of ["full", "lean", "simple"] as const) {
		test(`${variant}: ortak sözleşme gerçek prompt'a tam bir kez girer`, async () => {
			const savedLean = process.env.SVELKA_LEAN;
			const savedSimple = process.env.SVELKA_SIMPLE;
			try {
				process.env.SVELKA_LEAN = variant === "lean" ? "1" : "0";
				process.env.SVELKA_SIMPLE = variant === "simple" ? "1" : "0";
				clearSystemPromptSections();
				const sections = await getSystemPrompt([], "deepseek-v4-pro");
				const actions = sections.filter((s) => s.startsWith("# Risk and reversibility"));
				expect(actions).toHaveLength(1);
				expect(actions[0]).toContain("Do not ask again for the same authorized action");
				expect(actions[0]).toContain("obey the active permission mode and tool approval checks");
				expect(actions[0]).toContain("Sending messages to others requires explicit authorization");
				expect(actions[0]).toContain("Silence or elapsed time is not consent");
				expect(actions[0]).not.toContain("only durable written instructions");
				const principal = sections[0];
				expect(principal).toContain("A status question or correction steers the current work");
				expect(principal).toContain("After context compaction, continue from the recorded objective");
				expect(principal).not.toContain("latest explicit goal");
			} finally {
				if (savedLean === undefined) delete process.env.SVELKA_LEAN;
				else process.env.SVELKA_LEAN = savedLean;
				if (savedSimple === undefined) delete process.env.SVELKA_SIMPLE;
				else process.env.SVELKA_SIMPLE = savedSimple;
				clearSystemPromptSections();
			}
		});
	}
});

describe("Rigor on difficult tasks guidance", () => {
	for (const variant of ["full", "lean", "simple"] as const) {
		test(variant + ": hard-task depth gate is present exactly once", async () => {
			const savedLean = process.env.SVELKA_LEAN;
			const savedSimple = process.env.SVELKA_SIMPLE;
			try {
				process.env.SVELKA_LEAN = variant === "lean" ? "1" : "0";
				process.env.SVELKA_SIMPLE = variant === "simple" ? "1" : "0";
				clearSystemPromptSections();
				const sections = await getSystemPrompt([], "deepseek-v4-pro");
				const matches = sections.filter((section) => section.startsWith("# Rigor on difficult tasks"));
				expect(matches).toHaveLength(1);
				expect(matches[0]).toContain("Raw material");
				expect(matches[0]).toContain("Method and tools");
				expect(matches[0]).toContain("External proof");
				expect(matches[0]).toContain("work spanning 3+ files");
				expect(matches[0]).toContain("Skip this for simple questions");
				expect(matches[0]).toContain("continue the requested work in the same turn");
				expect(matches[0]).toContain("never add features, deliverables, or side quests");
			} finally {
				if (savedLean === undefined) delete process.env.SVELKA_LEAN;
				else process.env.SVELKA_LEAN = savedLean;
				if (savedSimple === undefined) delete process.env.SVELKA_SIMPLE;
				else process.env.SVELKA_SIMPLE = savedSimple;
				clearSystemPromptSections();
			}
		});
	}
});

describe("askUserQuestionGuidance", () => {
	test("tool yoksa hiçbir yönerge üretilmez", () => {
		expect(askUserQuestionGuidance(false, false)).toBeNull();
		expect(askUserQuestionGuidance(false, true)).toBeNull();
	});

	test("otonom mod: karar kuralı korunur, soru yalnızca gerçek tıkanmada", () => {
		const guidance = askUserQuestionGuidance(true, true);
		expect(guidance).toContain("Autonomous mode");
		expect(guidance).toContain("reserve questions for genuine blockers");
		// Proactive teşvik otonom sızıntısı OLMAMALI.
		expect(guidance).not.toContain("proactively");
	});

	test("interaktif modlar: proactive soru teşviki açıkça verilir", () => {
		const guidance = askUserQuestionGuidance(true, false);
		expect(guidance).toContain("proactively at genuine product/design decision points");
		expect(guidance).toContain("2-4 discrete options");
		// Otonom daraltması interaktif moda sızmasın.
		expect(guidance).not.toContain("only when genuinely blocked");
	});

	test("bypassPermissions dahil diğer tüm modlar interaktif sayılır", () => {
		// isAutonomousMode false döndüğü sürece guidance interaktif dalı seçer;
		// bu test mod kümesinin tamamını sabitler (yeni bir mod eklenirse ve
		// otonom sayılmayacaksa buradaki beklenti geçerli kalır).
		const modes = [
			"default",
			"acceptEdits",
			"plan",
			"bypassPermissions",
		] as const;
		for (const mode of modes) {
			expect(isAutonomousMode(mode)).toBe(false);
			expect(askUserQuestionGuidance(true, isAutonomousMode(mode))).toContain(
				"proactively",
			);
		}
	});
});

async function withStandardPrompt<T>(build: () => Promise<T>): Promise<T> {
	const keys = ["NAKATA_LEAN", "SVELKA_LEAN", "NAKATA_SIMPLE", "SVELKA_SIMPLE"] as const;
	const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<(typeof keys)[number], string | undefined>;
	for (const key of keys) process.env[key] = "0";
	clearSystemPromptSections();
	try {
		return await build();
	} finally {
		for (const key of keys) {
			const value = saved[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		clearSystemPromptSections();
	}
}

describe("Suggestions follow-up guidance", () => {
	async function promptWithTools(names: string[]): Promise<string> {
		return withStandardPrompt(async () => {
			const tools = names.map((name) => ({ name })) as unknown as Parameters<typeof getSystemPrompt>[0];
			return (await getSystemPrompt(tools, "deepseek-v4-pro")).join("\\n");
		});
	}

	test("Suggestions tool aktifken follow-up teşviki prompta girer", async () => {
		const prompt = await promptWithTools(["Read", "Bash", "Suggestions"]);
		expect(prompt).toContain("clickable follow-up suggestions");
		expect(prompt).toContain("genuine stopping point");
	});

	test("Suggestions tool yokken follow-up teşviki girmez", async () => {
		const prompt = await promptWithTools(["Read", "Bash"]);
		expect(prompt).not.toContain("clickable follow-up suggestions");
	});
});

describe("Tool inventory", () => {
	// Regresyon (2026-10-06): tiered tool loading altında modeller
	// Zeus/Fleet/Nest/Workflow dahil şemaya girmeyen tool'ların varlığından
	// habersizdi; delegation bölümü yalnızca enabled (görünür) sete göre
	// üretilince kayboluyordu. Tam envanter artık prompt'un başında.
	async function promptWithDescTools(
		tools: Array<{ name: string; description?: string }>,
	): Promise<string[]> {
		return withStandardPrompt(() => getSystemPrompt(
			tools as unknown as Parameters<typeof getSystemPrompt>[0],
			"deepseek-v4-pro",
		));
	}

	test("tam envanter başa gider: Zeus ve Fleet isim + özetle listelenir", async () => {
		const sections = await promptWithDescTools([
			{ name: "Read", description: "Reads a file from the local filesystem. Returns file content." },
			{ name: "Zeus", description: "Dispatch one or more read-only worker agents (Zeus) IN PARALLEL for mechanical work." },
			{ name: "Fleet", description: "Auto-decompose a goal, fan out parallel read-only workers (Zeus), and return a merged report." },
		]);
		const idx = sections.findIndex((s) => s.startsWith("# Tool inventory"));
		expect(idx).toBeGreaterThanOrEqual(0);
		// Başa yakın olmalı: principal + intro'dan sonra, diğer bölümlerden önce.
		expect(idx).toBeLessThanOrEqual(2);
		const inv = sections[idx];
		expect(inv).toContain("- Zeus:");
		expect(inv).toContain("read-only worker agents");
		expect(inv).toContain("- Fleet:");
		// ToolSearch keşif sözleşmesi korunmalı.
		expect(inv).toContain("ToolSearch");
	});

	test("boş tool listesi envanter bölümü üretmez", async () => {
		const sections = await promptWithDescTools([]);
		expect(sections.some((s) => s.startsWith("# Tool inventory"))).toBe(false);
	});

	test("min10 tiered registry: kompakt kategori envanteri üretir ve ertelenmiş yetenek bölümlerini korur", async () => {
		const reg = buildLazyFullRegistry();
		const visibleToolNames = new Set(
			reg.toVisibleDefinitions().map((t) => t.name),
		);
		const sections = await withStandardPrompt(() =>
			getSystemPrompt(
				reg.toDefinitions(),
				"gpt-6-astra",
				undefined,
				undefined,
				process.cwd(),
				undefined,
				{ visibleToolNames },
			),
		);
		const inv = sections.find((s) => s.startsWith("# Tool inventory"));
		expect(inv).toBeDefined();
		expect(inv!.length).toBeLessThan(2000);
		for (const deferred of [
			"Skill",
			"TodoWrite",
			"Zeus",
			"Fleet",
			"WireSend",
			"EnterPlanMode",
		]) {
			expect(inv).toContain(deferred);
		}
		const joined = sections.join("\n\n");
		expect(joined).toContain("# Delegation");
		expect(joined).toContain("# Peer Communication (Wire Relay)");
		expect(joined).toContain("# Work state (where we are)");
		expect(joined).toContain("# Preference learning");
		expect(joined).toContain("open a live checklist with TodoWrite");
	});
});

describe("non-interactive & model metadata", () => {
	test("nonInteractive: true iken TUI '! <command>' ve Suggestions ipuçları sızmaz", async () => {
		const reg = buildLazyFullRegistry();
		const visibleToolNames = new Set(
			reg.toVisibleDefinitions().map((t) => t.name),
		);
		const headlessPrompt = (
			await withStandardPrompt(() =>
				getSystemPrompt(
					reg.toDefinitions(),
					"gpt-6-astra",
					undefined,
					undefined,
					process.cwd(),
					undefined,
					{ nonInteractive: true, visibleToolNames },
				),
			)
		).join("\n\n");
		expect(headlessPrompt).not.toContain("! <command>");
		expect(headlessPrompt).not.toContain("clickable follow-up suggestions");
	});

	test("computeSimpleEnvInfo güncel model ailelerinin okunabilir adlarını üretir", async () => {
		expect(await computeSimpleEnvInfo("gpt-6-astra")).toContain(
			"model named GPT-6 Astra",
		);
		expect(await computeSimpleEnvInfo("claude-fable-5-1")).toContain(
			"model named Claude Fable 5.1",
		);
		expect(await computeSimpleEnvInfo("gemini-4-hydrogen")).toContain(
			"model named Gemini 4 Hydrogen",
		);
		expect(await computeSimpleEnvInfo("deepseek-v4.1-flash")).toContain(
			"model named DeepSeek V4.1 Flash",
		);
	});
});
