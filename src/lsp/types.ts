// Minimal Language Server Protocol type subset, only the surface Svelka's LSP
// client foundation uses (initialize handshake, document lifecycle,
// publishDiagnostics). LSP rides the SAME JSON-RPC 2.0 envelope as MCP, so the
// envelope types are reused from mcp/types.ts; the only wire difference is the
// Content-Length framing handled in transport.ts.

export type {
	JsonRpcError,
	JsonRpcNotification,
	JsonRpcRequest,
	JsonRpcResponse,
} from "../mcp/types.ts";

/** Zero-based line/character offset into a document. */
export interface Position {
	line: number;
	character: number;
}

/** A half-open [start, end) span of a document. */
export interface Range {
	start: Position;
	end: Position;
}

/** A range within a specific document. */
export interface Location {
	uri: string;
	range: Range;
}

/** LSP DiagnosticSeverity (note: 1 is the most severe). */
export enum DiagnosticSeverity {
	Error = 1,
	Warning = 2,
	Information = 3,
	Hint = 4,
}

export interface Diagnostic {
	range: Range;
	/** Omitted by some servers; treat absent as unspecified, not Error. */
	severity?: DiagnosticSeverity;
	/** Human-readable description of the problem. */
	message: string;
	/** Diagnostic source, e.g. "tsserver", "eslint". */
	source?: string;
	/** Rule/error code; servers use numbers or strings. */
	code?: number | string;
}

/** One configured language server (mirrors McpServerConfig in shape). */
export interface LspServerConfig {
	/** Stable name from the config key; used for client keying and logs. */
	name?: string;
	command: string;
	args: string[];
	env: Record<string, string>;
	/**
	 * File extensions (with leading dot, lowercase) this server handles, e.g.
	 * [".ts", ".tsx"]. The manager routes an edited file to the server whose
	 * extension list contains the file's extension.
	 */
	extensions?: string[];
	/** Workspace root as a file:// URI; null for a single-file/no-root session. */
	rootUri?: string | null;
}

/** textDocument/definition can answer with the newer LocationLink shape. */
export interface LocationLink {
	targetUri: string;
	targetRange: Range;
	targetSelectionRange?: Range;
}

/** Markdown or plaintext block (hover contents, completion docs, etc.). */
export interface MarkupContent {
	kind: "plaintext" | "markdown";
	value: string;
}

/** Result of textDocument/hover; `contents` shape varies by server. */
export interface Hover {
	contents: MarkupContent | string | { language?: string; value: string } | Array<string | { language?: string; value: string }>;
	range?: Range;
}

/** LSP SymbolKind (1-based). Only the names we render are mapped. */
export enum SymbolKind {
	File = 1, Module = 2, Namespace = 3, Package = 4, Class = 5, Method = 6,
	Property = 7, Field = 8, Constructor = 9, Enum = 10, Interface = 11,
	Function = 12, Variable = 13, Constant = 14, String = 15, Number = 16,
	Boolean = 17, Array = 18, Object = 19, Key = 20, Null = 21, EnumMember = 22,
	Struct = 23, Event = 24, Operator = 25, TypeParameter = 26,
}

/** textDocument/documentSymbol (hierarchical) result node. */
export interface DocumentSymbol {
	name: string;
	kind: SymbolKind;
	range: Range;
	selectionRange: Range;
	detail?: string;
	children?: DocumentSymbol[];
}

/** textDocument/documentSymbol (flat) result node, the older SymbolInformation shape. */
export interface SymbolInformation {
	name: string;
	kind: SymbolKind;
	location: Location;
	containerName?: string;
}
/** Result of the `initialize` request; we only read `capabilities`. */
export interface InitializeResult {
	capabilities: Record<string, unknown>;
	serverInfo?: { name?: string; version?: string };
}/** Server-pushed diagnostics for one document (textDocument/publishDiagnostics). */
export interface PublishDiagnosticsParams {
	uri: string;
	diagnostics: Diagnostic[];
	/** The document version these diagnostics were computed against, if known. */
	version?: number;
}
