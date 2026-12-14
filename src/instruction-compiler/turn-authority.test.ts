import { describe, expect, it } from "bun:test";
import { classifyTurnAuthority } from "./turn-authority.ts";

// A turn's execution authority is the single gate that decides whether stale
// task state / the planner / tools may run. These tests pin the deterministic
// classifier so a casual message can never carry TASK authority.

describe("classifyTurnAuthority — social / casual turns get NONE", () => {
	for (const msg of [
		"selam",
		"Selam",
		"naber",
		"hey",
		"yo",
		"merhaba",
		"günaydın",
		"iyi geceler",
		"teşekkürler",
		"sağ ol",
		"eyvallah",
	]) {
		it(`"${msg}" → SOCIAL / NONE`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: true });
			expect(r.kind).toBe("SOCIAL");
			expect(r.authority).toBe("NONE");
		});
	}
});

describe("classifyTurnAuthority — bare acknowledgements never start work", () => {
	for (const msg of ["tamam", "ok", "okay", "hmm", "aynen", "anladım", "peki", "olur"]) {
		it(`"${msg}" → not TASK`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: true });
			expect(r.authority === "NONE").toBe(true);
			expect(r.kind).not.toBe("TASK");
		});
	}
});

describe("classifyTurnAuthority — pre-task statement does not authorize work", () => {
	it('"bir şey soracağım" → SOCIAL/QUESTION, not TASK', () => {
		const r = classifyTurnAuthority("bir şey soracağım", { hasResumableTask: true });
		expect(r.authority).not.toBe("TASK");
		expect(r.authority).not.toBe("CONTINUE");
	});
});

describe("classifyTurnAuthority — questions are NONE (tools decided later)", () => {
	for (const msg of [
		"bunu anladın mı",
		"studio code sessionlarını peer olarak görebiliyor musun",
		"şu an hangi branch'teyiz?",
		"bu ne işe yarıyor?",
	]) {
		it(`"${msg}" → QUESTION / NONE`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: true });
			expect(r.kind).toBe("QUESTION");
			expect(r.authority).toBe("NONE");
		});
	}
	// A social-question hybrid ("napıyorsun") is conversational either way; the
	// invariant that matters is NONE, not the SOCIAL/QUESTION label.
	it('"napıyorsun" → conversational / NONE', () => {
		const r = classifyTurnAuthority("napıyorsun", { hasResumableTask: true });
		expect(r.authority).toBe("NONE");
	});
});

describe("classifyTurnAuthority — explicit tasks authorize TASK", () => {
	for (const msg of [
		"Downloads hariç diskteki en büyük dosyaları bul",
		"bu fonksiyondaki bug'ı düzelt",
		"yeni bir endpoint ekle",
		"testleri çalıştır ve düzelt",
		"refactor the session store",
		"add a dark mode toggle",
		"Read seed.txt, then overwrite it with exactly after.",
		"edit config.json to set timeout",
		"debug why server.ts crashes",
		"launchagent sistemine de bağlayalım",
	]) {
		it(`"${msg}" → TASK`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: false });
			expect(r.kind).toBe("TASK");
			expect(r.authority).toBe("TASK");
		});
	}
});

describe("classifyTurnAuthority — explicit continuation", () => {
	for (const msg of ["devam", "devam et", "kaldığın yerden devam", "continue", "resume", "önceki işe dön", "go", "go ahead", "proceed", "hadi"]) {
		it(`"${msg}" with resumable task → CONTINUE`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: true });
			expect(r.kind).toBe("CONTINUE");
			expect(r.authority).toBe("CONTINUE");
		});
		it(`"${msg}" with NO resumable task → not CONTINUE (nothing to resume)`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: false });
			expect(r.authority).not.toBe("CONTINUE");
		});
	}
	it('"go build neden fail oldu?" stays QUESTION/NONE even with resumable task', () => {
		const r = classifyTurnAuthority("go build neden fail oldu?", { hasResumableTask: true });
		expect(r.kind).toBe("QUESTION");
		expect(r.authority).toBe("NONE");
	});
});

describe("classifyTurnAuthority — cancel / interrupt", () => {
	for (const msg of ["iptal", "dur", "bırak", "vazgeç", "stop", "cancel", "abort"]) {
		it(`"${msg}" → CANCEL / NONE`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: true });
			expect(r.kind).toBe("CANCEL");
			expect(r.authority).toBe("NONE");
		});
	}
});

describe("classifyTurnAuthority — correction attaches to active task, not new work", () => {
	it('"Downloads\'a dokunma" during active task → CORRECTION', () => {
		const r = classifyTurnAuthority("Downloads'a dokunma", { hasActiveTask: true });
		expect(r.kind).toBe("CORRECTION");
		// A correction does not itself grant fresh TASK authority for new work.
		expect(r.authority).not.toBe("TASK");
	});
	it('"tamam loading düzeldi bunu koru" during active task → CORRECTION', () => {
		const r = classifyTurnAuthority("tamam loading düzeldi bunu koru", { hasActiveTask: true });
		expect(r.kind).toBe("CORRECTION");
		expect(r.authority).toBe("NONE");
	});
});

describe("classifyTurnAuthority — verbless statements & informational questions never invent tasks", () => {
	for (const msg of [
		"3 tane google accountım var argon modeli var",
		"aklımda birkaç proje fikri var ama daha net değil",
		"sen iş verme iş almaya hazır ol",
		"bugün biraz farklı konular hakkında konuşmak istiyorum",
		"how does run work in this codebase?",
		"bu build neden fail oldu acaba?",
		"how do I read config.json?",
		"did you read seed.txt?",
		"elimde bir test hesabı var ama henüz aktif değil",
	]) {
		it(`"${msg}" → NONE (no explicit task directive)`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: true });
			expect(r.authority).toBe("NONE");
		});
	}

	it('"başka çözüm dene ama ui\'a dokunma" remains TASK', () => {
		const r = classifyTurnAuthority("başka çözüm dene ama ui'a dokunma", { hasResumableTask: true });
		expect(r.authority).toBe("TASK");
	});
});

describe("classifyTurnAuthority — live session regressions (URLs, Turkish requests, indirect questions)", () => {
	it("URL + 'bunun mantığı ne' classifies as QUESTION (never SOCIAL)", () => {
		const r = classifyTurnAuthority(
			"https://x.com/hrsh7th/status/2122235368179462145?a=9T8KKANHJ2y6Eqy5-R0&s=46 bunun mantığı ne",
			{ hasResumableTask: true },
		);
		expect(r.kind).toBe("QUESTION");
		expect(r.authority).toBe("NONE");
	});

	it("bare URL classifies as QUESTION (never SOCIAL)", () => {
		const r = classifyTurnAuthority("https://x.com/hrsh7th/status/2122235368179462145");
		expect(r.kind).toBe("QUESTION");
		expect(r.authority).toBe("NONE");
	});

	it("greeting + URL + question is QUESTION, not SOCIAL", () => {
		const r = classifyTurnAuthority("selam, https://x.com/hrsh7th/status/2122235368179462145 bunun mantığı ne");
		expect(r.kind).toBe("QUESTION");
		expect(r.authority).toBe("NONE");
	});

	it("'tüm aktifleri görüyor musun artık' classifies as QUESTION", () => {
		const r = classifyTurnAuthority("tüm aktifleri görüyor musun artık");
		expect(r.kind).toBe("QUESTION");
		expect(r.authority).toBe("NONE");
	});

	for (const msg of [
		"bu mantığı düzeltmeni istiyorum bu davranış biçimi çok yanlış",
		"neden bu fonksiyon çalışmıyor, düzeltsene?",
		"bu tweeti aç ve mantığını anlat",
		"sidebar'ı daralt",
		"timeout'u 5 saniye yap",
		"buna bakar mısın?",
		"sayfayı özetle",
		"stop the dev server on port 3000",
		"cancel the cron job named sync",
	]) {
		it(`"${msg}" → TASK`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: true });
			expect(r.kind).toBe("TASK");
			expect(r.authority).toBe("TASK");
		});
	}

	it("unrecognized verbless remark falls back to CONVERSATION (not SOCIAL)", () => {
		const r = classifyTurnAuthority("garip bir sistem");
		expect(r.kind).toBe("CONVERSATION");
		expect(r.authority).toBe("NONE");
	});
});

describe("classifyTurnAuthority — Turkish necessitative/infinitive work orders authorize TASK", () => {
	// 2026-11-18 incident: these explicit orders classified as CONVERSATION/NONE,
	// which told the runtime "no active task requested" and locked the turn's
	// tools. The gate must only engage on genuinely empty/greeting turns.
	for (const msg of [
		"bunu düzeltmek şart",
		"bunu düzeltmek şart, gerekirse rea kullan",
		"gerekirse rea kullan",
		"bu kapıyı sök",
		"bunu düzeltmek istiyorum",
		"kaydetmek gerek",
		"binary'yi yeniden derlemek lazım",
		"nakata'daki turn-authority.ts kapısını sök",
	]) {
		it(`"${msg}" → TASK`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: false });
			expect(r.kind).toBe("TASK");
			expect(r.authority).toBe("TASK");
		});
	}

	// Controls: the necessitative family must not flip conversational desires,
	// negated necessities, or non-work remarks into tasks.
	for (const msg of [
		"bugün biraz farklı konular hakkında konuşmak istiyorum",
		"yemek sart",
		"dinlenmen önemli",
		"su içmen şart",
		"bunu düzeltmek şart değil aslında",
		"kaydetmek gerek yok, bırak",
		"kullanmamalısın",
	]) {
		it(`"${msg}" → stays NONE`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: true });
			expect(r.authority).toBe("NONE");
		});
	}

	// Extended verbal-noun family: passive -mesi, -meli/-malı, -mayı, -gerekir.
	for (const msg of [
		"bu dosyanın düzeltilmesi şart",
		"bu kapının sökülmesi lazım",
		"bunu kullanmalıyız",
		"bunu yapmayı istiyorum",
		"kullanmak gerekir",
	]) {
		it(`"${msg}" → TASK`, () => {
			const r = classifyTurnAuthority(msg, { hasResumableTask: false });
			expect(r.kind).toBe("TASK");
			expect(r.authority).toBe("TASK");
		});
	}

	// Accepted over-unlock calibration: a desire whose stem IS a task verb
	// ("yemek yapmak istiyorum") grants TASK, mirroring the module's
	// pre-existing English baseline ("I read Hacker News every morning" was
	// already TASK before this change). Unlock-direction noise is preferred
	// over locking real orders.
	it('"yemek yapmak istiyorum" → TASK (accepted over-unlock, mirrors English stem baseline)', () => {
		const r = classifyTurnAuthority("yemek yapmak istiyorum", { hasResumableTask: false });
		expect(r.authority).toBe("TASK");
	});
});
