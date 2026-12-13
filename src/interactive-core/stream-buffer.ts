export class StreamBufferLimitError extends RangeError {
	constructor(
		readonly limit: "bytes" | "fragments",
		readonly maximum: number,
		readonly attempted: number,
	) {
		super(`stream ${limit} limit exceeded: ${attempted} > ${maximum}`);
		this.name = "StreamBufferLimitError";
	}
}

export class BoundedStreamBuffer {
	private fragments: string[] = [];
	private bytes = 0;
	private cachedValue: string | null = "";

	constructor(
		private readonly limits: { maxBytes: number; maxFragments: number },
	) {}

	get byteLength(): number {
		return this.bytes;
	}

	get fragmentCount(): number {
		return this.fragments.length;
	}

	append(fragment: string): void {
		if (fragment.length === 0) return;
		const nextFragmentCount = this.fragments.length + 1;
		if (nextFragmentCount > this.limits.maxFragments) {
			throw new StreamBufferLimitError(
				"fragments",
				this.limits.maxFragments,
				nextFragmentCount,
			);
		}
		const nextBytes = this.bytes + Buffer.byteLength(fragment, "utf8");
		if (nextBytes > this.limits.maxBytes) {
			throw new StreamBufferLimitError(
				"bytes",
				this.limits.maxBytes,
				nextBytes,
			);
		}
		this.fragments.push(fragment);
		this.bytes = nextBytes;
		this.cachedValue = null;
	}

	value(): string {
		if (this.cachedValue === null) {
			this.cachedValue = this.fragments.join("");
		}
		return this.cachedValue;
	}

	finish(): string {
		const value = this.value();
		this.clear();
		return value;
	}

	clear(): void {
		this.fragments = [];
		this.bytes = 0;
		this.cachedValue = "";
	}
}
