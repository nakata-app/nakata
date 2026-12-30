// LSP wire framing. Unlike MCP's newline-delimited JSON, LSP frames each
// JSON-RPC message with HTTP-style headers:
//
//   Content-Length: <byteLen>\r\n
//   Content-Type: <optional>\r\n
//   \r\n
//   <json body of exactly byteLen UTF-8 bytes>
//
// The parse path is pure (no process deps): feed it raw stdout chunks and it
// returns whatever complete messages it can assemble. It is robust to the three
// chunking realities of a stream: several messages in one chunk, one message
// split across chunks (a partial body must wait), and multibyte bodies whose
// BYTE length differs from their string length. Lengths are always byte counts.

const HEADER_SEPARATOR = "\r\n\r\n";
const CONTENT_LENGTH_RE = /content-length:\s*(\d+)/i;
// Cap on a single LSP message body. A pathologically large but finite
// Content-Length (e.g. 1e24) would otherwise never be satisfied, so the frame
// is never consumed and the buffer grows unbounded across onData calls (OOM).
const MAX_CONTENT_LENGTH = 100 * 1024 * 1024;
// Valid LSP headers are tiny (a Content-Length line, maybe a Content-Type). If
// the buffer grows past this without a header terminator, it's garbage or a
// hostile stream and must be dropped so it can't accumulate unbounded.
const MAX_HEADER_SIZE = 8 * 1024;

export class LspTransport {
	// Accumulate raw bytes in a deferred chunk queue rather than decoding or
	// concatenating per chunk: Content-Length is a byte count and a multibyte
	// character can straddle a chunk boundary. We slice exact byte ranges and
	// only assemble/decode complete header/body regions.
	private chunks: Buffer[] = [];
	private chunkIndex = 0;
	private headOffset = 0;
	private totalBytes = 0;
	private pendingBodyLength: number | null = null;

	private reset(): void {
		this.chunks = [];
		this.chunkIndex = 0;
		this.headOffset = 0;
		this.totalBytes = 0;
		this.pendingBodyLength = null;
	}

	private compactChunks(): void {
		if (this.chunkIndex > 64 && this.chunkIndex * 2 >= this.chunks.length) {
			this.chunks = this.chunks.slice(this.chunkIndex);
			this.chunkIndex = 0;
		}
	}

	private consume(byteCount: number): void {
		let remaining = byteCount;
		this.totalBytes -= byteCount;
		while (remaining > 0 && this.chunkIndex < this.chunks.length) {
			const chunk = this.chunks[this.chunkIndex]!;
			const avail = chunk.length - this.headOffset;
			if (remaining < avail) {
				this.headOffset += remaining;
				remaining = 0;
			} else {
				remaining -= avail;
				this.chunkIndex += 1;
				this.headOffset = 0;
			}
		}
		if (this.totalBytes === 0) {
			this.chunks = [];
			this.chunkIndex = 0;
			this.headOffset = 0;
		} else {
			this.compactChunks();
		}
	}

	private takeBytes(byteCount: number): Buffer {
		if (byteCount === 0) return Buffer.alloc(0);
		const first = this.chunks[this.chunkIndex]!;
		const availFirst = first.length - this.headOffset;
		if (availFirst >= byteCount) {
			const slice = first.subarray(this.headOffset, this.headOffset + byteCount);
			this.consume(byteCount);
			return slice;
		}
		const out = Buffer.allocUnsafe(byteCount);
		let outOffset = 0;
		let remaining = byteCount;
		this.totalBytes -= byteCount;
		while (remaining > 0 && this.chunkIndex < this.chunks.length) {
			const chunk = this.chunks[this.chunkIndex]!;
			const avail = chunk.length - this.headOffset;
			const take = Math.min(remaining, avail);
			chunk.copy(out, outOffset, this.headOffset, this.headOffset + take);
			outOffset += take;
			remaining -= take;
			if (take < avail) {
				this.headOffset += take;
			} else {
				this.chunkIndex += 1;
				this.headOffset = 0;
			}
		}
		if (this.totalBytes === 0) {
			this.chunks = [];
			this.chunkIndex = 0;
			this.headOffset = 0;
		} else {
			this.compactChunks();
		}
		return out;
	}

	private readHeader(): string | null {
		if (this.totalBytes === 0) return null;
		const first = this.chunks[this.chunkIndex]!;
		const idx0 = first.indexOf(HEADER_SEPARATOR, this.headOffset, "ascii");
		if (idx0 !== -1) {
			const headerText = first.toString("ascii", this.headOffset, idx0);
			this.consume(idx0 - this.headOffset + HEADER_SEPARATOR.length);
			return headerText;
		}
		if (this.chunks.length - this.chunkIndex === 1) {
			if (this.totalBytes > MAX_HEADER_SIZE) this.reset();
			return null;
		}
		const probeLen = Math.min(this.totalBytes, MAX_HEADER_SIZE + HEADER_SEPARATOR.length);
		const probe = Buffer.allocUnsafe(probeLen);
		let copied = 0;
		for (let i = this.chunkIndex; i < this.chunks.length && copied < probeLen; i++) {
			const chunk = this.chunks[i]!;
			const start = i === this.chunkIndex ? this.headOffset : 0;
			const take = Math.min(chunk.length - start, probeLen - copied);
			chunk.copy(probe, copied, start, start + take);
			copied += take;
		}
		const idx = probe.indexOf(HEADER_SEPARATOR, 0, "ascii");
		if (idx === -1) {
			if (this.totalBytes > MAX_HEADER_SIZE) this.reset();
			return null;
		}
		const headerText = probe.toString("ascii", 0, idx);
		this.consume(idx + HEADER_SEPARATOR.length);
		return headerText;
	}

	/**
	 * Feed one stdout chunk; returns every complete message now assemblable.
	 * Malformed frames (bad/absent Content-Length, unparseable body) are skipped
	 * so a single bad frame cannot wedge the stream.
	 */
	onData(chunk: Buffer): object[] {
		if (chunk.length > 0) {
			this.chunks.push(chunk);
			this.totalBytes += chunk.length;
		}
		const out: object[] = [];

		while (this.totalBytes > 0 || this.pendingBodyLength === 0) {
			if (this.pendingBodyLength === null) {
				const headerText = this.readHeader();
				if (headerText === null) break;

				const m = CONTENT_LENGTH_RE.exec(headerText);
				if (!m) {
					// Header block with no Content-Length: unrecoverable for this frame.
					continue;
				}
				const contentLength = Number.parseInt(m[1], 10);
				if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_CONTENT_LENGTH) {
					// Drop the header (and any bogus over-cap frame) instead of waiting
					// forever for a body that will never fit.
					continue;
				}
				this.pendingBodyLength = contentLength;
			}

			if (this.totalBytes < this.pendingBodyLength) break; // body not fully received yet

			const contentLength = this.pendingBodyLength;
			this.pendingBodyLength = null;
			const bodyBytes = this.takeBytes(contentLength);
			const bodyText = bodyBytes.toString("utf8");
			try {
				const msg = JSON.parse(bodyText) as object;
				if (msg && typeof msg === "object") out.push(msg);
			} catch {
				// Malformed JSON body; skip it and keep parsing subsequent frames.
			}
		}

		return out;
	}

	/**
	 * Serialize a message into a Content-Length framed string. The length is the
	 * UTF-8 BYTE count of the body, not its character count, so multibyte content
	 * frames correctly.
	 */
	encode(msg: unknown): string {
		const body = JSON.stringify(msg);
		const byteLen = Buffer.byteLength(body, "utf8");
		return `Content-Length: ${byteLen}\r\n\r\n${body}`;
	}
}
