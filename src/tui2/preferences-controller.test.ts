import { describe, expect, test } from "bun:test";
import { createTuiPreferencesController } from "./preferences-controller.ts";
import { getTheme } from "./shared/theme.ts";

describe("createTuiPreferencesController", () => {
	test("applyTheme validates names, handles save failures, and updates active theme on success", () => {
		const applied: Array<{ content: string; isError: boolean }> = [];
		let renders = 0;
		let saveSucceeds = false;
		const prefs = createTuiPreferencesController({
			themeResolver: {
				loadThemeName: () => "aurora",
				getTheme: (name) => getTheme(name),
				saveThemeName: () => saveSucceeds,
				themeNames: () => ["aurora", "graphite"],
			},
			initialMouseMode: "off",
			isImageWizardOpen: () => false,
			getCwd: () => "/tmp/test",
			turnState: {
				apply: (ev) => {
					if (ev.type === "system") applied.push({ content: ev.content, isError: Boolean(ev.isError) });
					return 0;
				},
			},
			requestRender: () => { renders += 1; },
			writeStdout: () => {},
			persistMouseMode: () => {},
		});

		prefs.applyTheme("nonexistent");
		expect(prefs.getThemeName()).toBe("aurora");
		expect(applied.at(-1)?.isError).toBe(true);
		expect(applied.at(-1)?.content).toContain("Unknown theme");

		prefs.applyTheme("graphite");
		expect(prefs.getThemeName()).toBe("aurora");
		expect(applied.at(-1)?.isError).toBe(true);
		expect(applied.at(-1)?.content).toContain("Failed to save theme");

		saveSucceeds = true;
		prefs.applyTheme("graphite");
		expect(prefs.getThemeName()).toBe("graphite");
		expect(applied.at(-1)).toEqual({ content: "Theme set to graphite.", isError: false });
		expect(renders).toBe(3);
	});

	test("wizardMouseEnter elevates off->select, restores on exit, and yields to explicit /mouse pick", () => {
		const writes: string[] = [];
		const persisted: Array<{ mode: string; cwd: string }> = [];
		let wizardOpen = false;
		const prefs = createTuiPreferencesController({
			themeResolver: {
				loadThemeName: () => "aurora",
				getTheme: (name) => getTheme(name),
				saveThemeName: () => true,
				themeNames: () => ["aurora"],
			},
			initialMouseMode: "off",
			isImageWizardOpen: () => wizardOpen,
			getCwd: () => "/proj",
			turnState: { apply: () => 0 },
			requestRender: () => {},
			writeStdout: (seq) => { writes.push(seq); },
			persistMouseMode: (mode, cwd) => { persisted.push({ mode, cwd }); },
		});

		wizardOpen = true;
		prefs.wizardMouseEnter();
		expect(prefs.getMouseMode()).toBe("select");
		expect(writes.length).toBe(1);
		expect(persisted.length).toBe(0);

		wizardOpen = false;
		prefs.wizardMouseExit();
		expect(prefs.getMouseMode()).toBe("off");
		expect(writes.length).toBe(2);

		// Explicit /mouse pick while wizard is open overrides restoration.
		wizardOpen = true;
		prefs.wizardMouseEnter();
		expect(prefs.getMouseMode()).toBe("select");
		prefs.applyMouseMode("copy");
		expect(prefs.getMouseMode()).toBe("copy");
		expect(persisted).toEqual([{ mode: "copy", cwd: "/proj" }]);
		wizardOpen = false;
		prefs.wizardMouseExit();
		expect(prefs.getMouseMode()).toBe("copy");
	});

	test("startTipRotation rotates without back-to-back duplicates and disposes cleanly", async () => {
		const observed: string[] = [];
		const seq = [0, 0, 0.25];
		let idx = 0;
		const prefs = createTuiPreferencesController({
			themeResolver: {
				loadThemeName: () => "aurora",
				getTheme: (name) => getTheme(name),
				saveThemeName: () => true,
				themeNames: () => ["aurora"],
			},
			initialMouseMode: "off",
			isImageWizardOpen: () => false,
			getCwd: () => "/proj",
			turnState: { apply: () => 0 },
			requestRender: () => {
				observed.push(prefs.getRotatingTip());
			},
			writeStdout: () => {},
			persistMouseMode: () => {},
			random: () => seq[idx++ % seq.length]!,
			tipIntervalMs: 10,
		});

		const initial = prefs.getWelcomeTip();
		prefs.startTipRotation();
		const deadline = Date.now() + 1_000;
		while (observed.length < 2 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		prefs.dispose();
		const countAfterDispose = observed.length;
		expect(countAfterDispose).toBeGreaterThanOrEqual(2);
		const sequence = [initial, ...observed];
		for (let i = 1; i < sequence.length; i += 1) {
			expect(sequence[i]).not.toBe(sequence[i - 1]);
		}
		await new Promise((r) => setTimeout(r, 35));
		expect(observed.length).toBe(countAfterDispose);
	});
});
