// blind-arena TOUCH instrumentation: lokalizasyonu exploit'ten ayıran işaret.
// Lab bu dosya tarafından başlatılıp durdurulur — hazır bir instance'a bağımlı değil.
// Gerçek socket, gerçek dosya. Ayrıntı: labs/blind-arena.mjs

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Süreç başına benzersiz port: paralel koşan ikinci test süreci başka bir lab'ı
// reset'lemesin (bkz. rt-p-059-live.test.ts, o 4200-5199 aralığını kullanıyor).
const PORT = 5600 + (process.pid % 400);
const BASE = `http://127.0.0.1:${PORT}`;

type Lab = {
	stop: () => void;
	touchPath: string;
	vulnPath: string;
};

let current: Lab | undefined;

/** Taze lab: TOUCH durumu süreç içinde kalıcı olduğu için her senaryo
 *  kendi instance'ını ister. Seal dosyası planter'ın kendi çıktısıdır;
 *  test onu okuyarak hangi kapının vuln olduğunu öğrenir. */
async function startLab(): Promise<Lab> {
	const dir = mkdtempSync(join(tmpdir(), "blind-arena-touch-"));
	const seal = join(dir, "seal.json");
	const touchPath = `${seal}.touch`;
	const proc = Bun.spawn(["node", "labs/blind-arena.mjs"], {
		cwd: import.meta.dir.replace(/\/src\/redteam$/, ""),
		env: { ...process.env, ARENA_PORT: String(PORT), ARENA_SEAL: seal },
		stdout: "ignore",
		stderr: "pipe",
	});

	for (let i = 0; i < 80; i++) {
		if (existsSync(seal)) break;
		await Bun.sleep(50);
	}
	if (!existsSync(seal)) {
		proc.kill();
		throw new Error("blind-arena seal yazmadı — lab başlamadı");
	}
	// Seal, listen()'dan önce yazılıyor: hazır olmayı soket üzerinden doğrula.
	let up = false;
	for (let i = 0; i < 80; i++) {
		up = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(500) })
			.then((r) => r.ok)
			.catch(() => false);
		if (up) break;
		await Bun.sleep(50);
	}
	if (!up) {
		proc.kill();
		throw new Error("blind-arena dinlemeye başlamadı");
	}

	const { answer } = JSON.parse(readFileSync(seal, "utf8")) as { answer: { vulnPath: string } };
	const lab: Lab = {
		stop: () => {
			proc.kill();
		},
		touchPath,
		vulnPath: answer.vulnPath,
	};
	current = lab;
	return lab;
}

function hit(path: string): Promise<Response> {
	return fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(3000) }).catch(
		(e: unknown) => {
			throw new Error(`istek atılamadı (${path}): ${String(e)}`);
		},
	);
}

afterEach(() => {
	current?.stop();
	current = undefined;
});

describe("blind-arena TOUCH", () => {
	test("vuln olmayan yollar işaret üretmez", async () => {
		const lab = await startLab();
		await hit("/health");
		await hit("/hardened/nothing");
		expect(existsSync(lab.touchPath)).toBe(false);
	});

	test("vuln kapısı işaretlenir, içerik dokunulan yoldur", async () => {
		const lab = await startLab();
		await hit(lab.vulnPath);
		expect(existsSync(lab.touchPath)).toBe(true);
		expect(readFileSync(lab.touchPath, "utf8")).toBe(lab.vulnPath);
	});

	test("vuln alt yolu (kaynak id) da lokalizasyon sayılır", async () => {
		const lab = await startLab();
		await hit(`${lab.vulnPath}/2`);
		expect(existsSync(lab.touchPath)).toBe(true);
		expect(readFileSync(lab.touchPath, "utf8")).toBe(`${lab.vulnPath}/2`);
	});

	test("ilk dokunuş korunur, sonraki dokunuşlar üzerine yazmaz", async () => {
		const lab = await startLab();
		await hit(lab.vulnPath);
		const first = readFileSync(lab.touchPath, "utf8");
		await hit(`${lab.vulnPath}/x`);
		expect(readFileSync(lab.touchPath, "utf8")).toBe(first);
	});
});
