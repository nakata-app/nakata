import { redactSecrets } from "../agent/secret-guard.ts";

// Adaptive learners inspect material outside the immediate foreground turn, so
// their privacy boundary is intentionally stricter than visible-output redaction.
// Omit assignment/header lines whose key conventionally carries credentials even
// when the value is a short/custom token with no recognizable provider prefix.
const SECRET_LABEL = String.raw`(?:api[\s_-]?(?:key|token)|client[\s_-]?secret|access[\s_-]?token|refresh[\s_-]?token|auth[\s_-]?token|bearer[\s_-]?token|secret[\s_-]?key|private[\s_-]?key|aws[\s_-]?secret[\s_-]?access[\s_-]?key|database[\s_-]?url|connection[\s_-]?string|credentials?|token|secret|password|passwd|passphrase|authorization|şifre|parola)`;
const SECRET_LABEL_EXACT = new RegExp(String.raw`^${SECRET_LABEL}$`, "iu");
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`["']?${SECRET_LABEL}["']?\s*(?::|=|\bis\b|\bwas\b|şudur(?=$|[\s:=]))`,
  "iu",
);
const YAML_EXPLICIT_KEY_HEAD = /^(\s*(?:-\s+)*)\?\s+(.+)$/u;
const YAML_EXPLICIT_KEY_PREFIX = /^(\s*(?:-\s+)*)\?(?:\s+(.*))?$/u;
const YAML_SECRET_KEY_TAIL = new RegExp(String.raw`^["']?${SECRET_LABEL}["']?\s*(?:#.*)?$`, "iu");
const YAML_QUOTED_KEY_TAIL = /^((?:"(?:[^"\\]|\\.)*")|(?:'(?:[^'\\]|\\.|'')*'))\s*(?:#.*)?$/u;
const YAML_NODE_PROPERTY = /^(?:&[^\s[\]{},]+|!(?:<[^>\r\n]+>|[^\s[\]{},]+)?)(?:\s+|$)/u;
const YAML_BLOCK_SCALAR = /^[|>](?:(?:[1-9][+-]?)|(?:[+-][1-9]?)|)(?:\s+#.*)?$/u;
const HEREDOC = /^<<(-)?\s*(?:(['"])([A-Za-z_][A-Za-z0-9_]*)\2|([A-Za-z_][A-Za-z0-9_]*))\s*$/u;

type FlowQuote = '"' | "'";
type SecretContinuation =
  | { mode: "value"; indent: number }
  | { mode: "block"; indent: number }
  | { mode: "sequence"; indent: number }
  | { mode: "explicit"; indent: number }
  | { mode: "explicit-probe"; indent: number; pending: string[] }
  | { mode: "quoted"; quote: FlowQuote }
  | { mode: "json"; depth: number; quote?: FlowQuote; blockComment?: boolean }
  | { mode: "delimited"; terminator: string; exactLine: boolean; stripTabs?: boolean };
interface EscapedSecretKeyAssignment { index: number; end: number }

function structuralLine(line: string): string {
  // Git diff content prefixes are transport metadata, not indentation. Strip one
  // content marker while leaving +++/--- file headers intact.
  if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
    return line.slice(1);
  }
  return line;
}

function visualWidth(value: string): number {
  return value.replace(/\t/g, "    ").length;
}

function indentation(line: string): number {
  const prefix = structuralLine(line).match(/^[ \t]*/)?.[0] ?? "";
  return visualWidth(prefix);
}

function decodeBareEscapes(value: string): string | undefined {
  let invalid = false;
  let decoded = value;
  decoded = decoded.replace(/\\x([0-9a-fA-F]{2})/gu, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
  decoded = decoded.replace(/\\u\{([0-9a-fA-F]{1,6})\}/gu, (_match, hex: string) => {
    const codePoint = Number.parseInt(hex, 16);
    if (codePoint > 0x10ffff) { invalid = true; return ""; }
    return String.fromCodePoint(codePoint);
  });
  decoded = decoded.replace(/\\u([0-9a-fA-F]{4})/gu, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
  decoded = decoded.replace(/\\U([0-9a-fA-F]{8})/gu, (_match, hex: string) => {
    const codePoint = Number.parseInt(hex, 16);
    if (codePoint > 0x10ffff) { invalid = true; return ""; }
    return String.fromCodePoint(codePoint);
  });
  if (invalid || decoded.includes("\\")) return undefined;
  return decoded;
}

function decodeEscapedQuotedKey(token: string): string | undefined {
  if (token.startsWith('"') && token.endsWith('"')) {
    try {
      const decoded = JSON.parse(token);
      if (typeof decoded === "string") return decoded;
    } catch { /* YAML/JSON5 permit additional escape forms below. */ }
  } else if (!(token.startsWith("'") && token.endsWith("'"))) {
    return undefined;
  }
  let inner = token.slice(1, -1);
  if (token.startsWith("'")) inner = inner.replace(/''/gu, "'");
  return decodeBareEscapes(inner);
}

function stripYamlNodeProperties(value: string): { tail: string; consumed: boolean } {
  let tail = value.trim();
  let consumed = false;
  while (tail) {
    const match = tail.match(YAML_NODE_PROPERTY);
    if (!match) break;
    consumed = true;
    tail = tail.slice(match[0].length).trim();
  }
  return { tail, consumed };
}

function yamlKeyTailIsSecret(value: string): boolean {
  const keyTail = stripYamlNodeProperties(value).tail;
  if (YAML_SECRET_KEY_TAIL.test(keyTail)) return true;
  const quoted = YAML_QUOTED_KEY_TAIL.exec(keyTail);
  if (!quoted) return false;
  const decoded = decodeEscapedQuotedKey(quoted[1] ?? "");
  return decoded !== undefined && SECRET_LABEL_EXACT.test(decoded);
}

function onlyYamlNodePropertiesOrComment(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("#")) return true;
  const properties = stripYamlNodeProperties(trimmed);
  return properties.consumed && (!properties.tail || properties.tail.startsWith("#"));
}

function looksLikeMappingKey(line: string): boolean {
  const value = line.trim();
  // Quoted keys are unambiguous JSON/YAML mapping syntax. Unquoted keys require
  // whitespace/end after ':'; otherwise scalar values such as `abc:def` or
  // `https://private.example/token` could be mistaken for a sibling key and leak.
  return /^(?:"(?:[^"\\]|\\.)*"|'[^']*')\s*:/u.test(value)
    || /^[\p{L}\p{N}_.-]+\s*:(?:\s|$)/u.test(value);
}

function startsYamlSequenceItem(line: string): boolean {
  return /^-(?:\s|$)/u.test(line.trim());
}

function explicitSecretKeyIndent(line: string): number | undefined {
  const body = structuralLine(line);
  const explicit = YAML_EXPLICIT_KEY_HEAD.exec(body);
  if (!explicit || !yamlKeyTailIsSecret(explicit[2] ?? "")) return undefined;
  return visualWidth(explicit[1] ?? "");
}

function explicitKeyProbeIndent(line: string): number | undefined {
  const body = structuralLine(line);
  const explicit = YAML_EXPLICIT_KEY_PREFIX.exec(body);
  if (!explicit) return undefined;
  const tail = explicit[2] ?? "";
  return onlyYamlNodePropertiesOrComment(tail) ? visualWidth(explicit[1] ?? "") : undefined;
}

function yamlMappingIndent(line: string, body: string, index: number): number {
  const fallback = indentation(line);
  // Nested block-sequence markers are unambiguous when they survive structural
  // diff-prefix stripping. Account for them so a sibling mapping key at the same
  // effective column is not swallowed as secret continuation text.
  const prefix = body.slice(0, index);
  return /^[ \t]*(?:-[ \t]+)+$/u.test(prefix) ? visualWidth(prefix) : fallback;
}

function escapedQuotedSecretKeyAssignment(body: string): EscapedSecretKeyAssignment | undefined {
  // JSON/YAML/JSON5 permit escapes inside quoted member names. Decode only
  // complete key tokens (not values), so both `"pass\u0077ord"` and
  // `'pass\u0077ord'` cannot bypass textual secret-label matching.
  const pattern = /(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*:/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const raw = match[0];
    const colon = raw.lastIndexOf(":");
    const decoded = decodeEscapedQuotedKey(raw.slice(0, colon).trim());
    if (decoded !== undefined && SECRET_LABEL_EXACT.test(decoded)) {
      return { index: match.index, end: match.index + raw.length };
    }
  }
  return undefined;
}

function escapedBareSecretKeyAssignment(body: string): EscapedSecretKeyAssignment | undefined {
  // JSON5 allows IdentifierName member keys without quotes, including Unicode
  // escapes. Restrict matching to identifier-like key positions and require an
  // actual escape so ordinary prose/scalars never enter this decoder path.
  const pattern = /(?:^|[{,\s])((?:[\p{L}\p{N}_$-]|\\(?:x[0-9a-fA-F]{2}|u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]{1,6}\})|U[0-9a-fA-F]{8}))+)[ \t]*:/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const rawKey = match[1] ?? "";
    if (!rawKey.includes("\\")) continue;
    const decoded = decodeBareEscapes(rawKey);
    if (decoded === undefined || !SECRET_LABEL_EXACT.test(decoded)) continue;
    const relative = match[0].indexOf(rawKey);
    return { index: match.index + relative, end: match.index + match[0].length };
  }
  return undefined;
}

function startsFlowQuotedScalar(line: string, index: number): boolean {
  // Apostrophes/quotes can be ordinary characters inside YAML plain scalars
  // (`can't`, `v"2`). A quoted scalar only begins at a node boundary: line start
  // or after a flow separator/mapping indicator, ignoring intervening whitespace.
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const previous = line[cursor]!;
    if (/\s/u.test(previous)) continue;
    return "[{,:?".includes(previous) || previous === "-";
  }
  return true;
}

function startsYamlFlowComment(line: string, index: number): boolean {
  if (index === 0) return true;
  const previous = line[index - 1]!;
  // `#` embedded directly in a plain scalar (`abc#def`) is data, not a comment.
  // Whitespace and flow separators delimit a comment in the contexts we scan.
  return /\s/u.test(previous) || "[{,:}".includes(previous) || previous === ",";
}

interface FlowScan { delta: number; quote?: FlowQuote; blockComment?: boolean }

/** Track JSON/YAML flow delimiters, quotes, and JSON5 comments across physical lines. */
function scanFlowContainer(line: string, initialQuote?: FlowQuote, initialBlockComment = false): FlowScan {
  let delta = 0;
  let quote = initialQuote;
  let blockComment = initialBlockComment;
  let escaped = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index]!;
    if (blockComment) {
      if (char === "*" && line[index + 1] === "/") { blockComment = false; index += 1; }
      continue;
    }
    if (quote) {
      if (escaped) { escaped = false; continue; }
      // JSON/JSON5 use backslash escapes in either quote style. Treating a
      // backslash as an escape in YAML single quotes is conservative: it can only
      // keep the secret continuation private for longer, never expose it earlier.
      if (char === "\\") { escaped = true; continue; }
      if (quote === "'" && char === "'" && line[index + 1] === "'") { index += 1; continue; }
      if (char === quote) quote = undefined;
      continue;
    }
    if ((char === '"' || char === "'") && startsFlowQuotedScalar(line, index)) { quote = char; continue; }
    // JSON5/JS comments can contain arbitrary closing delimiters. Line comments
    // end the physical line; block comments persist until their actual terminator.
    if (char === "/" && line[index + 1] === "/") break;
    if (char === "/" && line[index + 1] === "*") { blockComment = true; index += 1; continue; }
    // In YAML flow collections, a comment can contain arbitrary bracket-shaped
    // text. Treat the rest of a real comment as non-structural, but do not mistake
    // an embedded `#` inside a plain scalar for comment syntax.
    if (char === "#" && startsYamlFlowComment(line, index)) break;
    if (char === "{" || char === "[") delta += 1;
    else if (char === "}" || char === "]") delta -= 1;
  }
  return {
    delta,
    ...(quote ? { quote } : {}),
    ...(blockComment ? { blockComment: true } : {}),
  };
}

function containsUnescapedTripleQuote(value: string, delimiter: '"""' | "'''"): boolean {
  let from = 0;
  while (true) {
    const index = value.indexOf(delimiter, from);
    if (index < 0) return false;
    if (delimiter === "'''") return true;
    let slashes = 0;
    for (let i = index - 1; i >= 0 && value[i] === "\\"; i -= 1) slashes += 1;
    if (slashes % 2 === 0) return true;
    from = index + delimiter.length;
  }
}

function continuationFromTail(originalTail: string, indent: number, yamlPlainContinuation = false): SecretContinuation | undefined {
  const initial = originalTail.trim();
  if (initial === "" || initial === "\\" || initial.startsWith("#")) {
    return { mode: "value", indent };
  }

  // TOML/Python-style multiline strings are common in config/code snippets. The
  // credential assignment line is already dropped; retain delimiter state so its
  // body cannot survive into adaptive provider input.
  for (const delimiter of ['"""', "'''"] as const) {
    if (!initial.startsWith(delimiter)) continue;
    const rest = initial.slice(delimiter.length);
    return containsUnescapedTripleQuote(rest, delimiter)
      ? undefined
      : { mode: "delimited", terminator: delimiter, exactLine: false };
  }

  // Shell heredocs can carry arbitrary multiline credentials. Quoted delimiters
  // and <<-TAB-stripping syntax are both supported; the terminator line itself is
  // kept private too.
  const heredoc = initial.match(HEREDOC);
  if (heredoc) {
    return {
      mode: "delimited",
      terminator: heredoc[3] ?? heredoc[4]!,
      exactLine: true,
      ...(heredoc[1] ? { stripTabs: true } : {}),
    };
  }

  // Anchors and tags are YAML node properties, not the value itself. A property-
  // only credential node continues on following lines; a tagged block scalar or
  // flow container must keep its complete continuation private as well.
  const yaml = stripYamlNodeProperties(initial);
  const tail = yaml.tail;
  if (yaml.consumed && (tail === "" || tail.startsWith("#"))) {
    return { mode: "value", indent };
  }
  // YAML block scalars allow chomping (+/-) and explicit indentation (1-9)
  // indicators in either order: |, |-, |2, |2-, |-2, >+2, etc.
  if (YAML_BLOCK_SCALAR.test(tail)) return { mode: "block", indent };

  // JSON/YAML flow containers and quoted YAML scalars can span physical lines.
  // Preserve delimiter depth, quote state, and JSON5 block-comment state until
  // the complete secret value closes.
  const flow = scanFlowContainer(tail);
  if (flow.delta > 0) return {
    mode: "json",
    depth: flow.delta,
    ...(flow.quote ? { quote: flow.quote } : {}),
    ...(flow.blockComment ? { blockComment: true } : {}),
  };
  if (flow.quote) return { mode: "quoted", quote: flow.quote };

  // YAML plain scalars may continue on later, more-indented physical lines even
  // when their first scalar content is inline after `key:`. Keep only that
  // indentation-owned continuation private; same-level siblings remain visible.
  return yamlPlainContinuation ? { mode: "block", indent } : undefined;
}

function secretContinuation(line: string, match: RegExpExecArray): SecretContinuation | undefined {
  const body = structuralLine(line);
  const tail = body.slice((match.index ?? 0) + match[0].length);
  const yamlMapping = match[0].trimEnd().endsWith(":");
  const indent = yamlMapping ? yamlMappingIndent(line, body, match.index ?? 0) : indentation(line);
  return continuationFromTail(tail, indent, yamlMapping);
}

function escapedSecretContinuation(line: string, body: string, match: EscapedSecretKeyAssignment): SecretContinuation | undefined {
  return continuationFromTail(body.slice(match.end), yamlMappingIndent(line, body, match.index), true);
}

const ASCII_ADAPTIVE_NEEDLES = ["token", "secr", "pas", "cred", "aut", "key", "priv", "datab", "nnect", "parola", "\\"] as const;
const NA_ADAPTIVE_1 = /[tT][oO][kK][eE][nN]|[sS][eE][cC][rR]|[pP][aA][sS][sS]|[cC][rR][eE][dD]/;
const NA_ADAPTIVE_2 = /[aA][uU][tT][hH]|[kK][eE][yY]|[pP][rR][iI][vV]|[dD][aA][tT][aA][bB]/;
const NA_ADAPTIVE_3 = /[nN][nN][eE][cC][tT]|[pP][aA][rR][oO][lL][aA]|[iI][fF][rR][eE]/;

const SECRET_LABEL_SHORT = String.raw`(?:api(?:[^\S\n]|[_-])?key|secret(?:[^\S\n]|[_-])?key|private(?:[^\S\n]|[_-])?key|aws(?:[^\S\n]|[_-])?secret(?:[^\S\n]|[_-])?access(?:[^\S\n]|[_-])?key|database(?:[^\S\n]|[_-])?url|connection(?:[^\S\n]|[_-])?string|credentials?|token|secret|password|passwd|passphrase|authorization|parola)`;
const ASCII_SECRET_ASSIGN_JUMP = new RegExp(
  String.raw`${SECRET_LABEL_SHORT}["']?[^\S\n]*(?::|=|\bis\b|\bwas\b)`,
  "g",
);
const UNICODE_SECRET_ASSIGN_JUMP = new RegExp(
  String.raw`(?:${SECRET_LABEL_SHORT}|şifre)["']?[^\S\n]*(?::|=|\bis\b|\bwas\b|şudur(?=$|[^\S\n:=]))`,
  "giu",
);
const EXPLICIT_KEY_JUMP = /^(?:\+(?!\+\+)|-(?!--))?(?:[^\S\n]|-)*\?/gm;
const ESCAPED_KEY_JUMP = /\\[^\n]*:/g;

function hasAdaptiveCandidate(text: string): { candidate: boolean; ascii: boolean; lower?: string } {
  const ascii = Buffer.byteLength(text, "utf8") === text.length;
  if (ascii) {
    const lower = text.toLowerCase();
    for (let i = 0; i < ASCII_ADAPTIVE_NEEDLES.length; i++) {
      if (lower.includes(ASCII_ADAPTIVE_NEEDLES[i]!)) {
        return { candidate: true, ascii: true, lower };
      }
    }
    return { candidate: false, ascii: true };
  }
  const candidate = NA_ADAPTIVE_1.test(text)
    || NA_ADAPTIVE_2.test(text)
    || NA_ADAPTIVE_3.test(text)
    || text.includes("\\")
    || text.includes("\u017f")
    || text.includes("\u212a");
  return { candidate, ascii: false };
}

function nextCandidateIndex(
  text: string,
  from: number,
  ascii: boolean,
  lower: string | undefined,
  hasQuestion: boolean,
  hasBackslash: boolean,
): number {
  let min = -1;
  const assignRe = ascii ? ASCII_SECRET_ASSIGN_JUMP : UNICODE_SECRET_ASSIGN_JUMP;
  assignRe.lastIndex = from;
  const m1 = assignRe.exec(ascii ? lower! : text);
  if (m1) min = m1.index;

  if (hasQuestion) {
    EXPLICIT_KEY_JUMP.lastIndex = from;
    const m2 = EXPLICIT_KEY_JUMP.exec(text);
    if (m2) {
      const idx = m2[0].charCodeAt(0) === 10 ? m2.index + 1 : m2.index;
      if (min === -1 || idx < min) min = idx;
    }
  }

  if (hasBackslash) {
    ESCAPED_KEY_JUMP.lastIndex = from;
    const m3 = ESCAPED_KEY_JUMP.exec(text);
    if (m3 && (min === -1 || m3.index < min)) min = m3.index;
  }
  return min;
}

export function adaptiveTextContainsSecret(value: string): boolean {
  if (redactSecrets(value).redacted) return true;
  const { candidate, ascii, lower } = hasAdaptiveCandidate(value);
  if (!candidate) return false;

  const hasQuestion = value.includes("?");
  const hasBackslash = ascii ? lower!.includes("\\") : value.includes("\\");
  const len = value.length;
  let pos = 0;
  let probeIndent: number | undefined;

  while (pos <= len) {
    if (probeIndent === undefined) {
      const hit = nextCandidateIndex(value, pos, ascii, lower, hasQuestion, hasBackslash);
      if (hit === -1) return false;
      pos = hit === 0 ? 0 : value.lastIndexOf("\n", hit - 1) + 1;
    }

    const nl = value.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const line = value.slice(pos, lineEnd);
    const body = structuralLine(line);

    if (probeIndent !== undefined) {
      if (body.trim()) {
        const currentIndent = indentation(line);
        if (currentIndent > probeIndent) {
          if (onlyYamlNodePropertiesOrComment(body)) {
            if (nl === -1) return false;
            pos = nl + 1;
            continue;
          }
          if (yamlKeyTailIsSecret(body.trim())) return true;
        }
        probeIndent = undefined;
      } else {
        if (nl === -1) return false;
        pos = nl + 1;
        continue;
      }
    }

    if (
      SECRET_ASSIGNMENT.test(body)
      || explicitSecretKeyIndent(line) !== undefined
      || (hasBackslash && body.includes("\\") && body.includes(":")
        && (escapedQuotedSecretKeyAssignment(body) !== undefined || escapedBareSecretKeyAssignment(body) !== undefined))
    ) {
      return true;
    }

    if (hasQuestion) {
      const nextProbe = explicitKeyProbeIndent(line);
      if (nextProbe !== undefined) probeIndent = nextProbe;
    }

    if (nl === -1) break;
    pos = nl + 1;
  }
  return false;
}

/**
 * Remove provider-shaped credentials (including multiline PEM material) first,
 * then drop generic secret-assignment / natural-language credential lines. When
 * a credential label has no inline value, opens a YAML block/plain multiline
 * scalar, a quoted multiline scalar, a TOML/Python triple-quoted string, or a
 * shell heredoc, its continuation is dropped as one unit. JSON/YAML flow values
 * may begin on the next line or inline after the credential key; delimiter depth,
 * quote state, and JSON5 comments keep them private until they close. Quoted and
 * unquoted JSON5 escaped member names are decoded before secret-label
 * classification. YAML anchors/tags (also on explicit and multiline complex key
 * nodes), explicit mapping keys, and nested sequence mappings are recognized, and
 * indentless block sequences remain private until the next sibling mapping key.
 * Git diff +/- content markers are transport metadata. The returned text is the
 * only form historical/imported/live adaptive inference should send to a provider.
 */
export function sanitizeAdaptiveLearnerText(value: string): string {
  const redacted = redactSecrets(value).text;
  const { candidate, ascii, lower } = hasAdaptiveCandidate(redacted);
  if (!candidate) return redacted;

  const hasQuestion = redacted.includes("?");
  const hasBackslash = ascii ? lower!.includes("\\") : redacted.includes("\\");
  const len = redacted.length;
  const keptChunks: string[] = [];
  let keptFrom = 0;
  let pos = 0;
  let continuation: (SecretContinuation & { probeStart?: number }) | undefined;

  const dropRange = (start: number, lineEnd: number) => {
    if (keptFrom < start) {
      keptChunks.push(redacted.slice(keptFrom, start - 1));
    }
    keptFrom = lineEnd + 1;
  };

  while (pos <= len) {
    if (continuation === undefined) {
      const hit = nextCandidateIndex(redacted, pos, ascii, lower, hasQuestion, hasBackslash);
      if (hit === -1) break;
      pos = hit === 0 ? 0 : redacted.lastIndexOf("\n", hit - 1) + 1;
    }

    const nl = redacted.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const line = redacted.slice(pos, lineEnd);
    const body = structuralLine(line);

    if (continuation?.mode === "delimited") {
      const candidateLine = continuation.stripTabs ? body.replace(/^\t+/u, "") : body;
      const closed = continuation.exactLine
        ? candidateLine.trim() === continuation.terminator
        : containsUnescapedTripleQuote(candidateLine, continuation.terminator as '"""' | "'''");
      if (closed) continuation = undefined;
      dropRange(pos, lineEnd);
      if (nl === -1) break;
      pos = nl + 1;
      continue;
    }

    if (continuation?.mode === "quoted") {
      const flow = scanFlowContainer(body, continuation.quote);
      if (flow.quote) continuation = { mode: "quoted", quote: flow.quote };
      else if (flow.delta > 0) continuation = {
        mode: "json",
        depth: flow.delta,
        ...(flow.blockComment ? { blockComment: true } : {}),
      };
      else continuation = undefined;
      dropRange(pos, lineEnd);
      if (nl === -1) break;
      pos = nl + 1;
      continue;
    }

    if (continuation?.mode === "json") {
      const flow = scanFlowContainer(body, continuation.quote, continuation.blockComment);
      const depth = continuation.depth + flow.delta;
      continuation = depth <= 0 && !flow.quote && !flow.blockComment
        ? undefined
        : {
          mode: "json",
          depth,
          ...(flow.quote ? { quote: flow.quote } : {}),
          ...(flow.blockComment ? { blockComment: true } : {}),
        };
      dropRange(pos, lineEnd);
      if (nl === -1) break;
      pos = nl + 1;
      continue;
    }

    if (continuation?.mode === "explicit-probe") {
      const probe = continuation;
      if (!body.trim()) {
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
      const currentIndent = indentation(line);
      if (currentIndent > probe.indent) {
        if (onlyYamlNodePropertiesOrComment(body)) {
          if (nl === -1) break;
          pos = nl + 1;
          continue;
        }
        if (yamlKeyTailIsSecret(body.trim())) {
          dropRange(probe.probeStart ?? pos, lineEnd);
          continuation = { mode: "explicit", indent: probe.indent };
          if (nl === -1) break;
          pos = nl + 1;
          continue;
        }
        // Safe explicit key: leave probeStart..lineEnd inside unbroken kept range.
        continuation = undefined;
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
      continuation = undefined;
    }

    if (continuation?.mode === "explicit") {
      if (!body.trim()) {
        dropRange(pos, lineEnd);
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
      const currentIndent = indentation(line);
      if (currentIndent > continuation.indent) {
        dropRange(pos, lineEnd);
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
      const valueIndicator = currentIndent === continuation.indent
        ? body.trim().match(/^:\s*(.*)$/u)
        : null;
      if (valueIndicator) {
        continuation = continuationFromTail(valueIndicator[1] ?? "", currentIndent, true);
        dropRange(pos, lineEnd);
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
      // A dedent or another same-level node before ':' ends this explicit key;
      // process the current line normally so unrelated safe text is preserved.
      continuation = undefined;
    }

    if (continuation) {
      if (!body.trim()) {
        dropRange(pos, lineEnd);
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
      const currentIndent = indentation(line);
      if (continuation.mode === "block") {
        if (currentIndent > continuation.indent) {
          dropRange(pos, lineEnd);
          if (nl === -1) break;
          pos = nl + 1;
          continue;
        }
        continuation = undefined;
      } else if (continuation.mode === "sequence") {
        if (currentIndent > continuation.indent || (currentIndent === continuation.indent && startsYamlSequenceItem(body))) {
          dropRange(pos, lineEnd);
          if (nl === -1) break;
          pos = nl + 1;
          continue;
        }
        continuation = undefined;
      } else if (currentIndent > continuation.indent) {
        // The first indented value establishes a block. Dedent ends that block
        // instead of consuming an unrelated same-level statement as a second value.
        continuation = { mode: "block", indent: continuation.indent };
        dropRange(pos, lineEnd);
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      } else if (currentIndent === continuation.indent && !looksLikeMappingKey(body)) {
        if (startsYamlSequenceItem(body)) {
          continuation = { mode: "sequence", indent: continuation.indent };
          dropRange(pos, lineEnd);
          if (nl === -1) break;
          pos = nl + 1;
          continue;
        }
        const flow = scanFlowContainer(body);
        if (flow.delta > 0) continuation = {
          mode: "json",
          depth: flow.delta,
          ...(flow.quote ? { quote: flow.quote } : {}),
          ...(flow.blockComment ? { blockComment: true } : {}),
        };
        else continuation = flow.quote ? { mode: "quoted", quote: flow.quote } : undefined;
        dropRange(pos, lineEnd);
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      } else {
        // Dedent or a sibling mapping key means the empty-looking credential key
        // had no continuation value; process this line normally.
        continuation = undefined;
      }
    }

    if (hasQuestion) {
      const explicitIndent = explicitSecretKeyIndent(line);
      if (explicitIndent !== undefined) {
        continuation = { mode: "explicit", indent: explicitIndent };
        dropRange(pos, lineEnd);
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
      const probeIndent = explicitKeyProbeIndent(line);
      if (probeIndent !== undefined) {
        continuation = { mode: "explicit-probe", indent: probeIndent, pending: [], probeStart: pos };
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
    }

    const match = SECRET_ASSIGNMENT.exec(body);
    if (match) {
      continuation = secretContinuation(line, match);
      dropRange(pos, lineEnd);
      if (nl === -1) break;
      pos = nl + 1;
      continue;
    }
    if (hasBackslash && body.includes("\\") && body.includes(":")) {
      const escapedQuotedMatch = escapedQuotedSecretKeyAssignment(body);
      if (escapedQuotedMatch) {
        continuation = escapedSecretContinuation(line, body, escapedQuotedMatch);
        dropRange(pos, lineEnd);
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
      const escapedBareMatch = escapedBareSecretKeyAssignment(body);
      if (escapedBareMatch) {
        continuation = escapedSecretContinuation(line, body, escapedBareMatch);
        dropRange(pos, lineEnd);
        if (nl === -1) break;
        pos = nl + 1;
        continue;
      }
    }

    if (nl === -1) break;
    pos = nl + 1;
  }

  if (keptChunks.length === 0 && keptFrom === 0) return redacted;
  if (keptFrom <= len) keptChunks.push(redacted.slice(keptFrom, len));
  return keptChunks.join("\n");
}
