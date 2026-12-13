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
	// Accumulate raw bytes, not a decoded string: Content-Length is a byte count
	// and a multibyte character can straddle a chunk boundary, so decoding per
	// chunk would corrupt the length math. We slice exact byte ranges and only
	// decode complete header/body regions.
	private buffer: Buffer = Buffer.alloc(0);

	/**
	 * Feed one stdout chunk; returns every complete message now assemblable.
	 * Malformed frames (bad/absent Content-Length, unparseable body) are skipped
	 * so a single bad frame cannot wedge the stream.
	 */
	onData(chunk: Buffer): object[] {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		const out: object[] = [];

		while (true) {
			// Find the end of the header block. Search the decoded ASCII view of the
			// buffer; \r\n\r\n is pure ASCII so its byte index equals its char index.
			const headerEnd = this.buffer.indexOf(HEADER_SEPARATOR, 0, "ascii");
			if (headerEnd === -1) {
				// No header terminator yet. If we've buffered more than a sane header
				// could ever be, it's not a pending frame — drop it so a hostile
				// stream of headerless bytes can't grow the buffer without bound.
				if (this.buffer.length > MAX_HEADER_SIZE) this.buffer = Buffer.alloc(0);
				break;
			}

			const headerText = this.buffer.toString("ascii", 0, headerEnd);
			const bodyStart = headerEnd + HEADER_SEPARATOR.length;

			const m = CONTENT_LENGTH_RE.exec(headerText);
			if (!m) {
				// Header block with no Content-Length: unrecoverable for this frame.
				// Drop through the header so we don't loop forever on it.
				this.buffer = this.buffer.subarray(bodyStart);
				continue;
			}
			const contentLength = Number.parseInt(m[1], 10);
			if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_CONTENT_LENGTH) {
				// Drop the header (and any bogus over-cap frame) instead of waiting
				// forever for a body that will never fit.
				this.buffer = this.buffer.subarray(bodyStart);
				continue;
			}

			const bodyEnd = bodyStart + contentLength;
			if (this.buffer.length < bodyEnd) break; // body not fully received yet

			const bodyBytes = this.buffer.subarray(bodyStart, bodyEnd);
			// Consume this frame from the buffer BEFORE parsing, so a bad body does
			// not leave the frame stuck in the buffer.
			this.buffer = this.buffer.subarray(bodyEnd);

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
