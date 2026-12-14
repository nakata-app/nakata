import { expect, test } from "bun:test";
import { textMood, varyMood, workMood } from "./mascot-mood.js";

test("the reply's words and the user's tone pick a mood", () => {
	expect(textMood("Maalesef bu dosyayı açamıyorum.")).toBe("sad");
	expect(textMood("Sorry, I can't reach that site.")).toBe("sad");
	expect(textMood("Tamam, düzelttim.", "teşekkürler 🙏")).toBe("happy");
	expect(textMood("Bakıyorum.", "yine mi olmadı")).toBe("attentive");
	expect(textMood("Kurulum tamamlandı ✅")).toBe("happy");
	expect(textMood("Paris, Fransa'nın başkentidir.", "başkent neresi")).toBe(null);
	// Turkish letters at word edges still match; inside a word they don't.
	expect(textMood("üzgünüm, olmadı")).toBe("sad");
	expect(textMood("hazırlık listesi aşağıda")).toBe(null);
});

test("research reads as curious, a lot of it as excited", () => {
	expect(workMood(["WebSearch"])).toBe("curious");
	expect(workMood(["WebSearch", "WebFetch", "WebFetch"])).toBe("excited");
	expect(workMood(["Read", "Bash"])).toBe(null);
});

test("the same lively face twice in a row gets a sibling", () => {
	expect(varyMood("happy", "happy")).toBe("wink");
	expect(varyMood("happy", "sad")).toBe("happy");
	expect(varyMood("neutral", "neutral")).toBe("neutral");
});
