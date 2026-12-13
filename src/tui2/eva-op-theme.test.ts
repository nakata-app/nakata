import { describe, expect, test } from "bun:test";
import { getTheme, themeNames } from "./shared/theme.ts";
import { renderEvaWelcome } from "./view-welcome.ts";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("eva-op theme", () => {
	test("registered, inherits eva presentation, red-dominant on pure black", () => {
		expect(themeNames()).toContain("eva-op");
		const t = getTheme("eva-op");
		expect(t.name).toBe("eva-op");
		// Köşeli border + NERV—MAGI durum satırı + hazard şeridi mirası.
		expect(t.presentation).toBe("eva");
		expect(t.screenBg).toBe("rgb(0,0,0)");
		// Kırmızı baskın: başlık + çalışan + hata hepsi A.T. Field kırmızısı.
		expect(t.header).toBe("rgb(255,56,58)");
		expect(t.toolRunning).toBe("rgb(255,56,58)");
		// hazardStripe toolError'ı kullanır — kırmızı olmalı.
		expect(t.toolError).toBe("rgb(255,56,58)");
		// Gövde beyaz, yeşil yalnız başarıda.
		expect(t.assistant).toBe("rgb(242,238,238)");
		expect(t.toolOk).toBe("rgb(80,255,120)");
	});

	test("ayrı welcome: WARNING bandı + akan log + beyaz model ismi", () => {
		const theme = getTheme("eva-op");
		const text = renderEvaWelcome(80, theme, "glm-5.3", "/tmp/x", undefined, 1000)
			.map(strip)
			.join("\n");
		expect(text).toContain("WARNING");
		expect(text).toContain("EMERGENCY"); // OP başlık kartı (eva v1'den ayrı)
		expect(text).toContain("glm-5.3"); // model ismi görünür
		// eva v1'in Rei/MAGI welcome başlığını TAŞIMAZ (ayrı ekran).
		expect(text).not.toContain("MAGI SYSTEM");
	});

	test("welcome crawl deterministik ve zamanla kayar", () => {
		const theme = getTheme("eva-op");
		const a = renderEvaWelcome(80, theme, "m", "/tmp", undefined, 1000).map(strip).join("\n");
		const b = renderEvaWelcome(80, theme, "m", "/tmp", undefined, 1000).map(strip).join("\n");
		expect(a).toBe(b); // aynı time → aynı kare
		const later = renderEvaWelcome(80, theme, "m", "/tmp", undefined, 1000 + 420 * 3)
			.map(strip)
			.join("\n");
		expect(later).not.toBe(a); // pencere kaymış
	});
});
