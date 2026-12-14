/** İptal yalnız bekleyişi bitirir; işlemin yan etkilerini geri almaz.
 * Bu yardımcıyı aktif yazma işlemlerinin sıralama bariyerinde kullanma. */
export async function awaitWithSignal<T>(
	operation: () => PromiseLike<T> | T,
	signal?: AbortSignal,
): Promise<T> {
	signal?.throwIfAborted();
	if (!signal) return operation();
	return new Promise<T>((resolve, reject) => {
		const cancel = () => {
			signal.removeEventListener("abort", cancel);
			reject(signal.reason);
		};
		signal.addEventListener("abort", cancel, { once: true });
		// Mikro görev başlamadan gelen iptal işlemi hiç başlatmamalı.
		Promise.resolve().then(() => {
			signal.throwIfAborted();
			return operation();
		}).then(
			value => {
				signal.removeEventListener("abort", cancel);
				if (signal.aborted) reject(signal.reason); else resolve(value);
			},
			error => { signal.removeEventListener("abort", cancel); reject(error); },
		);
	});
}
