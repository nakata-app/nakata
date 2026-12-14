import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvolutionObserver, assertsCompletion, assertsContinuation } from "./observer.ts";

describe("assertsCompletion", () => {
	test("fires on explicit finished-action claims", () => {
		for (const s of [
			"I fixed the bug in the reducer.",
			"I've updated the file and re-ran the tests.",
			"Done, I implemented the missing branch.",
			"All done.",
			"The task is complete.",
			"It's done now.",
			"Tamamlandı.",
			"İş bitti.",
			"Hazır.",
			"Tamamlandı, düzelttim.",
			"Güncelledim ve ekledim.",
		]) {
			expect(assertsCompletion(s)).toBe(true);
		}
	});

	test("does NOT fire on intent / future / read-only phrasing (no false retry)", () => {
		for (const s of [
			"I will fix this next.",
			"Let me update the file.",
			"Here is what I found in the code.",
			"Should I change the config?",
			"This function parses the stream.",
			"I'm going to add a test.",
			"Bu fonksiyon ne yapıyor?",
			"Yanıt hazır mı?",
			"İş neden bitti?",
			"Model güncelledim dedi.",
			"Düzelttim mi?",
			"Bu özellik hazır olduğunda haber ver.",
			"",
		]) {
			expect(assertsCompletion(s)).toBe(false);
		}
	});
});

const completionClaimCwd = mkdtempSync(join(tmpdir(), "svelka-completion-claim-"));
afterAll(() => rmSync(completionClaimCwd, { recursive: true, force: true }));

describe("completion-claim evidence", () => {
	test("does not inspect completion prose before workspace work exists", () => {
		const observer = new EvolutionObserver({
			sessionId: "completion-claim-test",
			cwd: completionClaimCwd,
			model: "test",
			systemPrompt: "",
			tools: [],
			messages: [],
		});
		observer.observe({ type: "turn_started", startedAt: 0 });
		observer.observe({ type: "text", content: "İş bitti." });

		expect(observer.collect("end_turn").claimedCompletionWithoutWork).toBe(false);
	});
});

describe("assertsContinuation (progress/continuation intent)", () => {
	test("fires on forward-looking continuation phrasing (EN + TR)", () => {
		for (const s of [
			// The exact reported failure phrase.
			"Görevi bırakmadım, şimdi lock ve sahiplik kontrolünden devam ediyorum.",
			"Şimdi turn'i erken bitiren karar noktasını buluyorum.",
			"Zeus 18 saniyede düştü; loguna bakıp sebebi görüyorum.",
			"Devam ediyorum.",
			"Ardından testleri çalıştıracağım.",
			"Şimdi view.ts dosyasına geçiyorum.",
			"Bir sonraki adımda testleri çalıştıracağım.",
			"Now I'll run the tests.",
			"Next I will inspect the peer locks.",
			"I'll now continue with the verification.",
			"Let me continue checking ownership.",
			"I have not stopped; proceeding with the edits.",
			// Colloquial Turkish contractions (the "şunu yapıcam" case).
			"Şimdi şunu yapıcam.",
			"Şimdi testleri çalıştırıcam.",
			"Şimdi dosyaya bakıcam.",
			"Devam edicem.",
			"Şimdi şunu yapıyom.",
			// 2026-10-03: the exact announcements that ended three turns in a row
			// without a tool call (WhatsApp send never happened).
			"Ses temiz (clipping yok). WhatsApp'a gönderiyorum.",
			"Haklısın, hemen gönderiyorum.",
			"İki kez üst üste göndermeden bitirmiştim, hata bende. Şimdi gönderiyorum.",
			"Şimdi gönderiyorum, tool çağrısı bitmeden turn kapanmayacak.",
			"Dosyayı oluşturup kaydediyorum.",
			"Deploy'u şimdi tetikleyeceğim.",
			"Sending it now.",
			"I'll send the file to your number now.",
			"Let me send that over.",
			// 2026-12-03: live Harbor `overfull-hbox` stop-early regression where the
			// model announced `now <gerund>` with zero tool calls and ended in 51s.
			"Compiled with 8 overfull hboxes; now writing a search script to find synonym substitutions that eliminate them.",
			"Now running the full verification suite.",
			"Next checking the C compiler flags.",
			"Let me write a search script for synonyms.",
			"I'm inspecting the remaining overfull boxes.",
		]) {
			expect(assertsContinuation(s)).toBe(true);
		}
	});

	test("does NOT fire on a genuine final answer or plain description", () => {
		for (const s of [
			"I fixed it; let me know if anything else comes up.",
			"Here is what I found in the code.",
			"This function parses the stream.",
			"Done; the script is now running cleanly in production.",
			"All tests pass and the watcher is now running in the background.",
			"Tamamlandı.",
			"Sonra ne olacak?",
			"Bunu sonra yapabilirsin.",
			"Bir sonraki adım nedir?",
			"Kullanıcı devam ediyorum dedi.",
			"Testleri çalıştıracak mısın?",
			// Past tense, ability, questions and reported speech are not intent.
			"Dosyayı gönderdim, WhatsApp'ta görebilirsin.",
			"Göndermemi ister misin?",
			"Gönderebilirim ama önce onay lazım.",
			"Kullanıcı gönderiyorum dedi.",
			"The file was sent earlier today.",
			"",
		]) {
			expect(assertsContinuation(s)).toBe(false);
		}
	});

	test("a real completion claim takes precedence (not treated as continuation)", () => {
		// When both could match, the observer only sets continuationIntent when the
		// text does NOT assert completion — a real "done" wins.
		expect(assertsCompletion("İş bitti.")).toBe(true);
	});
});
