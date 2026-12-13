/**
 * Append-only text for token streams.
 *
 * Repeated `text += chunk` copies the full prefix for every token and turns a
 * response into quadratic work. Keep chunks until a boundary needs a string;
 * `value()` materializes once and caches that snapshot.
 */
export class StreamingText {
	private chunks: string[] = [];
	private cached: string | null = "";
	private size = 0;

	get length(): number {
		return this.size;
	}

	append(chunk: string | undefined): void {
		if (!chunk) return;
		this.chunks.push(chunk);
		this.size += chunk.length;
		this.cached = null;
	}

	value(): string {
		if (this.cached !== null) return this.cached;
		this.cached = this.chunks.join("");
		return this.cached;
	}

	clear(): void {
		this.chunks = [];
		this.cached = "";
		this.size = 0;
	}
}
