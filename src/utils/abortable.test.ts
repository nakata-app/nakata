import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { awaitWithSignal } from "./abortable.ts";

test("iptal edilmiş bekleyiş işlemi başlatmaz", async () => {
	const controller = new AbortController();
	controller.abort(new Error("dur"));
	let calls = 0;
	await expect(awaitWithSignal(() => { calls++; }, controller.signal)).rejects.toThrow("dur");
	expect(calls).toBe(0);
});

test("yanıt vermeyen işlem iptal edilir; geç hata gözlemlenir", async () => {
	const controller = new AbortController();
	let reject!: (error: Error) => void;
	const work = new Promise<void>((_, fail) => { reject = fail; });
	const result = awaitWithSignal(() => work, controller.signal);
	await Promise.resolve();
	controller.abort(new Error("dur"));
	await expect(result).rejects.toThrow("dur");
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	reject(new Error("geç hata"));
	await new Promise(resolve => setTimeout(resolve, 0));
});

test("geç başarı iptali geçersiz kılamaz", async () => {
	const controller = new AbortController();
	await expect(awaitWithSignal(() => {
		controller.abort(new Error("dur"));
		return "geç başarı";
	}, controller.signal)).rejects.toThrow("dur");
});

test("normal sonuç ve senkron hata korunur", async () => {
	const controller = new AbortController();
	expect(await awaitWithSignal(() => 42, controller.signal)).toBe(42);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	await expect(awaitWithSignal(() => { throw new Error("işlem hatası"); }, new AbortController().signal)).rejects.toThrow("işlem hatası");
});
