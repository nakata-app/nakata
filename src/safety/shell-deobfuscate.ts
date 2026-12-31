/**
 * Canonical shell de-obfuscation pre-pass for pre-dispatch safety guards.
 *
 * Unwraps real shell evasion techniques (unquoted $IFS/${IFS} word splitting,
 * ANSI-C $'...' escapes, shell variable assignment/concatenation expansion,
 * eval payloads, here-docs/here-strings/process-substitution into shells,
 * echo/printf/base64/hex piped to shells, and literal command-name
 * substitutions like `$(printf restic)`) while stripping unquoted `#` comments
 * and avoiding false positives on benign developer commands.
 */

const SHELL_INTERP = /^(?:bash|sh|zsh|dash|ash|ksh|fish)$/;

function base(token: string): string {
	return token.split("/").at(-1)?.toLowerCase() ?? "";
}

/** Strip shell `#` comments outside quotes and ANSI-C `$'...'` literals. */
export function stripUnquotedComments(command: string): string {
	if (!command.includes("#")) return command;
	let out = "";
	let inSingle = false;
	let inDouble = false;
	let inAnsiC = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i] ?? "";
		if (inAnsiC) {
			out += ch;
			if (ch === "\\" && i + 1 < command.length) {
				out += command[i + 1];
				i++;
				continue;
			}
			if (ch === "'") inAnsiC = false;
			continue;
		}
		if (ch === "\\" && !inSingle && i + 1 < command.length) {
			out += ch + command[i + 1];
			i++;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			out += ch;
			continue;
		}
		if (inDouble) {
			if (ch === '"') inDouble = false;
			out += ch;
			continue;
		}
		if (ch === "$" && command[i + 1] === "'") {
			inAnsiC = true;
			out += "$'";
			i++;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			out += ch;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			out += ch;
			continue;
		}
		if (ch === "#") {
			const prev = i === 0 ? "" : (command[i - 1] ?? "");
			if (i === 0 || /[\s;|&()<>]/.test(prev)) {
				while (i + 1 < command.length && command[i + 1] !== "\n") i++;
				continue;
			}
		}
		out += ch;
	}
	return out;
}

/** Replace unquoted $IFS / ${IFS} / ${IFS:-...} with spaces outside quotes. */
export function normalizeUnquotedIfs(command: string): string {
	if (!command.includes("IFS")) return command;
	let out = "";
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i] ?? "";
		if (ch === "\\" && !inSingle && i + 1 < command.length) {
			out += ch + command[i + 1];
			i++;
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			out += ch;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			out += ch;
			continue;
		}
		if (!inSingle && !inDouble && ch === "$") {
			const m = /^\$(?:\{IFS(?:[^}]*)\}|IFS\b)/.exec(command.slice(i));
			if (m) {
				out += " ";
				i += m[0].length - 1;
				continue;
			}
		}
		out += ch;
	}
	return out;
}

/** Strip surrounding matching single or double quotes from a simple payload. */
function unquoteSimple(s: string): string {
	const t = s.trim();
	if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
		return t.slice(1, -1);
	}
	return t;
}

/** Decode backslash C-escapes (`\xHH`, `\uHHHH`, `\0NNN`, `\n`, `\t`, etc.). */
function decodeCEscapes(raw: string): string {
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i] ?? "";
		if (ch !== "\\" || i + 1 >= raw.length) {
			out += ch;
			continue;
		}
		const nxt = raw[++i] ?? "";
		switch (nxt) {
			case "\\":
				out += "\\";
				break;
			case "'":
				out += "'";
				break;
			case '"':
				out += '"';
				break;
			case "n":
				out += "\n";
				break;
			case "r":
				out += "\r";
				break;
			case "t":
				out += "\t";
				break;
			case "b":
				out += "\b";
				break;
			case "f":
				out += "\f";
				break;
			case "v":
				out += "\v";
				break;
			case "a":
				out += "\x07";
				break;
			case "e":
			case "E":
				out += "\x1b";
				break;
			case "x": {
				const m = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 1));
				if (m) {
					out += String.fromCharCode(Number.parseInt(m[0], 16));
					i += m[0].length;
				} else out += "x";
				break;
			}
			case "u": {
				const m = /^[0-9a-fA-F]{1,4}/.exec(raw.slice(i + 1));
				if (m) {
					out += String.fromCodePoint(Number.parseInt(m[0], 16));
					i += m[0].length;
				} else out += "u";
				break;
			}
			case "U": {
				const m = /^[0-9a-fA-F]{1,8}/.exec(raw.slice(i + 1));
				if (m) {
					const cp = Number.parseInt(m[0], 16);
					out += cp <= 0x10ffff ? String.fromCodePoint(cp) : m[0];
					i += m[0].length;
				} else out += "U";
				break;
			}
			case "c": {
				if (i + 1 < raw.length) {
					const ctrl = raw.charCodeAt(++i) & 0x1f;
					out += String.fromCharCode(ctrl);
				}
				break;
			}
			default: {
				if (/[0-7]/.test(nxt)) {
					const m = /^[0-7]{0,2}/.exec(raw.slice(i + 1));
					const oct = nxt + (m ? m[0] : "");
					out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
					if (m) i += m[0].length;
				} else {
					out += nxt;
				}
			}
		}
	}
	return out;
}

/** Decode ANSI-C `$'...'` quoted literals outside single/double quotes. */
export function decodeAnsiCStrings(command: string): string {
	if (!command.includes("$'")) return command;
	let out = "";
	let inSingle = false;
	let inDouble = false;
	let changed = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i] ?? "";
		if (ch === "\\" && !inSingle && i + 1 < command.length) {
			out += ch + command[i + 1];
			i++;
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			out += ch;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			out += ch;
			continue;
		}
		if (!inSingle && !inDouble && ch === "$" && command[i + 1] === "'") {
			let j = i + 2;
			let closed = false;
			while (j < command.length) {
				if (command[j] === "\\" && j + 1 < command.length) {
					j += 2;
					continue;
				}
				if (command[j] === "'") {
					closed = true;
					break;
				}
				j++;
			}
			if (closed) {
				const decoded = decodeCEscapes(command.slice(i + 2, j));
				changed = true;
				if (/^[A-Za-z0-9_.,/:=@%+-]+$/.test(decoded)) {
					out += decoded;
				} else {
					out += `'${decoded.replace(/'/g, "'\\''")}'`;
				}
				i = j;
				continue;
			}
		}
		out += ch;
	}
	return changed ? out : command;
}

function isPrintablePayload(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/.test(trimmed);
}

function decodeBase64Payload(raw: string): string | null {
	const cleaned = unquoteSimple(raw).replace(/\s+/g, "");
	if (cleaned.length < 4) return null;
	let norm = cleaned.replace(/-/g, "+").replace(/_/g, "/");
	const rem = norm.length % 4;
	if (rem === 1) return null;
	if (rem > 0) norm += "=".repeat(4 - rem);
	if (!/^[A-Za-z0-9+/]{4,}={0,2}$/.test(norm)) return null;
	const decoded = Buffer.from(norm, "base64").toString("utf8");
	return isPrintablePayload(decoded) ? decoded.trim() : null;
}

function decodeHexPayload(raw: string): string | null {
	const cleaned = unquoteSimple(raw).replace(/\s+/g, "");
	if (!/^(?:[0-9a-fA-F]{2}){2,}$/.test(cleaned)) return null;
	const decoded = Buffer.from(cleaned, "hex").toString("utf8");
	return isPrintablePayload(decoded) ? decoded.trim() : null;
}

/** Expand local `VAR=val` / `export VAR=val` assignments into `$VAR` / `${VAR}` outside single quotes. */
function expandShellVariables(command: string): string | null {
	if (!command.includes("$") || !command.includes("=")) return null;
	const vars = new Map<string, string>();

	const expandKnownVars = (input: string, allowSingleQuotes: boolean): { text: string; replaced: boolean } => {
		if (vars.size === 0) return { text: input, replaced: false };
		let out = "";
		let inSingle = false;
		let inDouble = false;
		let replaced = false;
		for (let i = 0; i < input.length; i++) {
			const ch = input[i] ?? "";
			if (ch === "\\" && !inSingle && i + 1 < input.length) {
				out += ch + input[i + 1];
				i++;
				continue;
			}
			if (!allowSingleQuotes && ch === "'" && !inDouble) {
				inSingle = !inSingle;
				out += ch;
				continue;
			}
			if (ch === '"' && !inSingle) {
				inDouble = !inDouble;
				out += ch;
				continue;
			}
			if (!inSingle && ch === "$") {
				const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(input.slice(i));
				const name = m?.[1] ?? m?.[2];
				if (m && name && vars.has(name)) {
					out += vars.get(name)!;
					i += m[0].length - 1;
					replaced = true;
					continue;
				}
			}
			out += ch;
		}
		return { text: out, replaced };
	};

	const segments: string[] = [];
	const delims: string[] = [];
	let start = 0;
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i] ?? "";
		if (ch === "\\" && !inSingle && i + 1 < command.length) {
			i++;
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			continue;
		}
		if (!inSingle && !inDouble) {
			if (ch === ";" || ch === "\n" || (ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
				const dlen = ch === "&" || ch === "|" ? 2 : 1;
				segments.push(command.slice(start, i));
				delims.push(command.slice(i, i + dlen));
				start = i + dlen;
				if (dlen === 2) i++;
			}
		}
	}
	segments.push(command.slice(start));

	let anyReplaced = false;
	const rebuilt: string[] = [];
	const assignRe =
		/^(?:\s*(?:export|local|readonly|declare(?:\s+-[a-zA-Z]+)*)\s+)?\s*([A-Za-z_][A-Za-z0-9_]*)=(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s;|&()\n]*))/;

	for (let sIdx = 0; sIdx < segments.length; sIdx++) {
		const seg = segments[sIdx] ?? "";
		const expandedSeg = expandKnownVars(seg, false);
		if (expandedSeg.replaced) anyReplaced = true;
		rebuilt.push(expandedSeg.text);

		let rest = seg;
		while (true) {
			const m = assignRe.exec(rest);
			if (!m) break;
			const varName = m[1]!;
			let val: string;
			if (m[2] !== undefined) {
				val = expandKnownVars(m[2].replace(/\\(["\\$])/g, "$1"), true).text;
			} else if (m[3] !== undefined) {
				val = m[3];
			} else {
				val = expandKnownVars(m[4] ?? "", false).text;
			}
			vars.set(varName, val);
			rest = rest.slice(m[0].length);
		}
	}

	if (!anyReplaced) return null;
	let joined = "";
	for (let i = 0; i < rebuilt.length; i++) {
		joined += rebuilt[i] + (delims[i] ?? "");
	}
	return joined;
}

/** Extract payloads from `echo`/`printf` piped to base64/hex decoders or directly to a shell, plus `eval $(...)` / `sh -c $(...)`. */
function extractEncodedAndPipedShellPayloads(command: string): string[] {
	if (!command.includes("|")) return [];
	const results: string[] = [];

	const unwrapGenerator = (gen: string): { text: string; isHexEscape: boolean } | null => {
		const trimmed = gen.trim();
		const mEcho = /^(?:(?:env|sudo|command)\s+)*echo((?:\s+-[neE]+)*)\s+([\s\S]+)$/.exec(trimmed);
		if (mEcho) {
			const flags = mEcho[1] ?? "";
			const body = unquoteSimple(mEcho[2] ?? "");
			return { text: flags.includes("e") || /\\x[0-9a-fA-F]{2}/.test(body) ? decodeCEscapes(body) : body, isHexEscape: flags.includes("e") };
		}
		const mPrintf = /^(?:(?:env|sudo|command)\s+)*printf(?:\s+-[a-zA-Z]+)*\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))(?:\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(.+)))?$/.exec(trimmed);
		if (mPrintf) {
			const first = mPrintf[1] ?? mPrintf[2] ?? mPrintf[3] ?? "";
			const second = mPrintf[4] ?? mPrintf[5] ?? mPrintf[6] ?? "";
			if (/^%(?:s|b)(?:\\n)?$/.test(first) && second) {
				return { text: first.includes("b") || /\\x[0-9a-fA-F]{2}/.test(second) ? decodeCEscapes(second) : second, isHexEscape: true };
			}
			const combined = second ? `${first} ${second}` : first;
			return { text: decodeCEscapes(combined), isHexEscape: true };
		}
		return null;
	};

	const decodeSubPipeline = (pipeline: string): string | null => {
		const b64HereRe =
			/^(?:(?:env|sudo|command)\s+)*(?:base64\s+(?:-d|-D|--decode)|openssl\s+(?:enc\s+)?-base64\s+-d)\s*<<<\s*(?:"([^"]*)"|'([^']*)'|(\S+))(?:\s|$)/;
		const mHere = b64HereRe.exec(pipeline.trim());
		if (mHere) {
			return decodeBase64Payload(mHere[1] ?? mHere[2] ?? mHere[3] ?? "");
		}
		const parts = pipeline.split("|").map((p) => p.trim());
		if (parts.length < 2) return null;
		const gen = unwrapGenerator(parts[0] ?? "");
		if (!gen) return null;
		const dec = parts[1] ?? "";
		if (/^(?:(?:env|sudo|command)\s+)*(?:base64\b.*\s(?:-d|-D|--decode)|openssl\s+(?:enc\s+)?-base64\s+-d)\b/.test(dec)) {
			return decodeBase64Payload(gen.text);
		}
		if (/^(?:(?:env|sudo|command)\s+)*xxd\b.*-r\b.*-p\b|^(?:(?:env|sudo|command)\s+)*xxd\b.*-p\b.*-r\b/.test(dec)) {
			return decodeHexPayload(gen.text);
		}
		return null;
	};

	// 1. `<producer> | <decoder> | <shell>` or `<producer> | <shell>` across statement chains
	const statements = command.split(/(?:;|&&|\|\||\n)/);
	for (const stmt of statements) {
		const stages = stmt.split("|").map((s) => s.trim()).filter(Boolean);
		if (stages.length < 2) continue;
		const lastStage = stages[stages.length - 1] ?? "";
		const lastProg = base(lastStage.replace(/^(?:(?:env|sudo|command)\s+)+/, "").split(/\s+/)[0] ?? "");
		if (!SHELL_INTERP.test(lastProg)) continue;

		if (stages.length >= 3) {
			const decoded = decodeSubPipeline(stages.slice(0, -1).join(" | "));
			if (decoded) results.push(decoded);
		} else if (stages.length === 2) {
			const s0 = stages[0] ?? "";
			if (/(?:base64|xxd)\b/.test(s0) && s0.includes("<<<")) {
				const decoded = decodeSubPipeline(s0);
				if (decoded) results.push(decoded);
			} else {
				const gen = unwrapGenerator(s0);
				if (gen && gen.text.trim()) results.push(gen.text.trim());
			}
		}
	}

	// 2. Command-position or eval/shell-c/here-string $(... | base64 -d / xxd -r -p)
	const subPipeRe = /\$\(\s*([^)]+\|\s*(?:base64|openssl|xxd)[^)]+)\)/g;
	for (const m of command.matchAll(subPipeRe)) {
		const inner = m[1] ?? "";
		const idx = m.index ?? 0;
		const before = command.slice(Math.max(0, idx - 48), idx).trimEnd();
		const inExecCtx =
			before === "" ||
			/(?:^|[;&|\n])$/.test(before) ||
			/\b(?:eval|<<<)$/.test(before) ||
			/(?:bash|sh|zsh|dash|ash|ksh|fish)\s+-[a-z]*c\s*["']?$/.test(before) ||
			/\beval\s+["']?$/.test(before);
		if (!inExecCtx) continue;
		const decoded = decodeSubPipeline(inner);
		if (decoded) results.push(decoded);
	}

	return results;
}

/** Extract shell here-docs (`sh <<EOF ... EOF`, `cat <<EOF | sh`) and process substitutions (`bash < <(echo ...)`). */
function extractHereDocsAndProcSubst(command: string): string[] {
	const hasProc = command.includes("<(");
	const hasHere = command.includes("<<");
	if (!hasProc && !hasHere) return [];
	const results: string[] = [];

	// Process substitution into shells or source / `.`: `bash < <(echo "...")`, `source <(echo ...)`
	if (hasProc) {
		const procSubRe = /(?:^|[;\n|&]\s*)(?:(?:env|sudo|command)\s+)*(bash|sh|zsh|dash|ash|ksh|fish|source|\.)\b[^;\n|&]*<\(([^)]+)\)/g;
		for (const m of command.matchAll(procSubRe)) {
			const inner = (m[2] ?? "").trim();
			if (!inner) continue;
			const nested = extractEncodedAndPipedShellPayloads(`${inner} | sh`);
			if (nested.length > 0) results.push(...nested);
			else results.push(inner);
		}
	}

	if (hasHere) {
		// Shell here-docs: `sh <<EOF ...` or `cat <<EOF | sh ...`
		const shellHereDocRe =
			/(?:^|[;\n|&]\s*)(?:(?:env|sudo|command)\s+)*(?:bash|sh|zsh|dash|ash|ksh|fish)\b[^\n]*<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_-]*)['"]?[^\n]*\n([\s\S]*?)\n[ \t]*\1(?=\s|$)/g;
		for (const m of command.matchAll(shellHereDocRe)) {
			const body = (m[2] ?? "").trim();
			if (body) results.push(body);
		}

		const catPipeHereDocRe =
			/(?:^|[;\n|&]\s*)(?:(?:env|sudo|command)\s+)*cat\b[^\n]*<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_-]*)['"]?[^\n]*\|\s*(?:(?:env|sudo|command)\s+)*(?:bash|sh|zsh|dash|ash|ksh|fish)\b[^\n]*\n([\s\S]*?)\n[ \t]*\1(?=\s|$)/g;
		for (const m of command.matchAll(catPipeHereDocRe)) {
			const body = (m[2] ?? "").trim();
			if (body) results.push(body);
		}
	}

	return results;
}

/**
 * Return additional unwrapped shell commands implied by obfuscation/indirection
 * in `command`. Returns an empty array for normal, non-obfuscated commands so
 * benign dev/ops invocations incur zero extra evaluation overhead.
 */
export function expandObfuscatedShellCommands(command: string): string[] {
	if (!command || command.length > 262144) return [];
	const stripped = stripUnquotedComments(command);
	const out = new Set<string>();
	const add = (candidate: string) => {
		const trimmed = candidate.trim();
		if (trimmed && trimmed !== command.trim() && trimmed !== stripped.trim()) out.add(trimmed);
	};

	// 1. Unquoted $IFS / ${IFS} word splitting & ANSI-C $'...' escapes
	const ifsNorm = normalizeUnquotedIfs(stripped);
	if (ifsNorm !== stripped) add(ifsNorm);

	const ansiNorm = decodeAnsiCStrings(ifsNorm);
	if (ansiNorm !== ifsNorm) add(ansiNorm);

	const src = ansiNorm;

	// 2. Shell variable assignment & concatenation expansion (`A=res; B=tic; $A$B ...`)
	const varExpanded = expandShellVariables(src);
	if (varExpanded !== null) add(varExpanded);

	const active = varExpanded ?? src;

	// 3. Literal command-name substitution: $(printf restic) forget --prune, `echo wrangler` deploy
	const substResolved =
		active.includes("$(") || active.includes("`")
			? active.replace(
					/(?:\$\(\s*(?:printf|echo)(?:\s+-[ne]+)*\s+['"]?([A-Za-z0-9_./-]+)['"]?\s*\)|`\s*(?:printf|echo)(?:\s+-[ne]+)*\s+['"]?([A-Za-z0-9_./-]+)['"]?\s*`)/g,
					(_m, a, b) => a ?? b ?? _m,
				)
			: active;
	if (substResolved !== active) add(substResolved);

	// 4. Here-strings fed into a shell interpreter: bash <<< "restic forget --prune"
	if (substResolved.includes("<<<")) {
		const hereStringRe = /\b(?:bash|sh|zsh|dash|ash|ksh|fish)\b[^;\n|&]*<<<\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&]+))/g;
		for (const m of substResolved.matchAll(hereStringRe)) {
			const payload = m[1] ?? m[2] ?? m[3] ?? "";
			if (payload) add(payload);
		}
	}

	// 5. Here-docs (`sh <<EOF`, `cat <<EOF | sh`) and process substitution (`bash < <(echo ...)`)
	for (const payload of extractHereDocsAndProcSubst(substResolved)) {
		add(payload);
	}

	// 6. eval indirection: eval "restic forget --prune" or eval restic forget --prune
	if (substResolved.includes("eval")) {
		const evalRe = /(?:^|[;&|]\s*)(?:(?:env|sudo|command)\s+)*eval\s+(.+?)(?=(?:\s*(?:&&|\|\||;|\||$)))/g;
		for (const m of substResolved.matchAll(evalRe)) {
			const rawPayload = (m[1] ?? "").trim();
			if (rawPayload) add(unquoteSimple(rawPayload));
		}
	}

	// 7. echo/printf/base64/hex piped to shell or inside exec $(...)
	for (const payload of extractEncodedAndPipedShellPayloads(substResolved)) {
		add(payload);
	}

	return [...out];
}
