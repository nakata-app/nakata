import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isGitDirectorySync } from "../utils/git-detect.ts";
import type { EngineEvent } from "../agent/engine.ts";
import type { ToolCall, ToolDefinition } from "../types/core.ts";
import type {
	CheckCategory,
	CompletionEvidence,
	EpisodeOutcome,
	EpisodeOutcomeStatus,
	ToolTraceEntry,
	VerificationCheck,
	WorkspaceMutation,
} from "./types.ts";

interface WorkspaceSnapshot {
	hash: string;
	files: Map<string, string>;
	complete: boolean;
}

const MUTATING_TOOLS = new Set([
	"Write",
	"Edit",
	"MultiEdit",
	"NotebookEdit",
	"write",
	"edit",
	"apply_patch",
]);

function digest(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function digestJson(value: unknown): string {
	try {
		return digest(JSON.stringify(value));
	} catch {
		return digest("[unserializable]");
	}
}

function safeRelative(cwd: string, path: string): string | null {
	const absolute = resolve(cwd, path);
	const rel = relative(resolve(cwd), absolute);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
		return null;
	return rel;
}

/** Directory-walk fallback for workspaces where git is unavailable (git not
 *  installed, or the cwd is outside any repo). Capped by depth and file count
 *  so huge trees (node_modules) cannot stall a turn; caps mark the snapshot
 *  incomplete instead of silently under-reporting. */
function captureWorkspaceStateWalk(cwd: string): WorkspaceSnapshot {
	const files = new Map<string, string>();
	const SKIP_DIRS = new Set([
		".git",
		"node_modules",
		".svelka",
		"dist",
		"build",
		".cache",
		"target",
	]);
	let complete = true;
	let count = 0;
	const MAX_FILES = 20_000;
	const MAX_DEPTH = 6;
	const stack: { dir: string; depth: number }[] = [{ dir: cwd, depth: 0 }];
	while (stack.length > 0) {
		const { dir, depth } = stack.pop()!;
		if (depth > MAX_DEPTH || count >= MAX_FILES) {
			complete = false;
			continue;
		}
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			complete = false;
			continue;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				const rel = safeRelative(cwd, full);
				if (rel) {
					files.set(rel, digest("symlink-refused"));
					count += 1;
				}
				complete = false;
				continue;
			}
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				stack.push({ dir: full, depth: depth + 1 });
				continue;
			}
			if (!entry.isFile()) continue;
			const rel = safeRelative(cwd, full);
			if (!rel) continue;
			let stat;
			try {
				stat = lstatSync(full);
			} catch {
				complete = false;
				continue;
			}
			files.set(rel, digest(`stat:${stat.size}:${stat.mtimeMs}`));
			count += 1;
		}
	}
	const hash = digest(
		[...files.entries()]
			.map(([path, contentHash]) => `${path}\0${contentHash}`)
			.join("\0"),
	);
	return { hash, files, complete };
}

export function captureWorkspaceState(cwd: string): WorkspaceSnapshot {
	if (!isGitDirectorySync(cwd)) {
		return captureWorkspaceStateWalk(cwd);
	}
	const files = new Map<string, string>();
	let complete = true;
	let names: string[] = [];
	try {
		names = execFileSync(
			"git",
			["-C", cwd, "ls-files", "-co", "--exclude-standard", "-z"],
			{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
		)
			.split("\0")
			.filter(Boolean);
	} catch {
		return captureWorkspaceStateWalk(cwd);
	}
	for (const name of names.sort()) {
		const rel = safeRelative(cwd, name);
		if (!rel) continue;
		const path = resolve(cwd, rel);
		try {
			if (!existsSync(path)) continue;
			const stat = lstatSync(path);
			if (stat.isSymbolicLink()) {
				files.set(rel, digest("symlink-refused"));
				complete = false;
				continue;
			}
			if (!stat.isFile()) continue;
			// Fast path: hash stat metadata (size + mtime) instead of reading and
			// SHA-256-ing every file. This repo has ~2.3k tracked files; reading
			// +digesting all of them cost ~26s per turn on the 8GB-RAM machine,
			// the dominant cause of "svelka thinks too long" between turns.
			// size+mtime is a reliable mutation signal (a changed file has a
			// different size or mtime) and avoids the disk read entirely. Rare
			// same-size+same-mtime content change only skips one mutation record
			// (no data loss; git checkout / touch -d are the realistic cases).
			files.set(rel, digest(`stat:${stat.size}:${stat.mtimeMs}`));
		} catch {
			files.set(rel, digest("unreadable"));
			complete = false;
		}
	}
	const hash = digest(
		[...files.entries()]
			.map(([path, contentHash]) => `${path}\0${contentHash}`)
			.join("\0"),
	);
	return { hash, files, complete };
}

export function diffWorkspace(
	before: WorkspaceSnapshot,
	after: WorkspaceSnapshot,
): WorkspaceMutation[] {
	const mutations: WorkspaceMutation[] = [];
	const paths = new Set([...before.files.keys(), ...after.files.keys()]);
	for (const path of [...paths].sort()) {
		const beforeHash = before.files.get(path);
		const afterHash = after.files.get(path);
		if (beforeHash === afterHash) continue;
		mutations.push({
			path: `<workspace>/${path}`,
			kind:
				beforeHash === undefined
					? "added"
					: afterHash === undefined
						? "deleted"
						: "modified",
			beforeHash,
			afterHash,
		});
	}
	return mutations;
}

function repositoryHead(cwd: string): string | null {
	if (!isGitDirectorySync(cwd)) return null;
	try {
		return execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return null;
	}
}

function repositoryAttestation(cwd: string): EpisodeOutcome["repository"] {
	const head = repositoryHead(cwd);
	return {
		cwdDigest: digest(resolve(cwd)),
		initialHead: head,
		attestation: head ? `git:${digest(head)}` : "not-a-git-repository",
	};
}

export function mutatesWorkspace(call: ToolCall): boolean {
	if (MUTATING_TOOLS.has(call.name)) return true;
	if (!/^(Bash|bash)$/i.test(call.name)) return false;
	const command = String(call.input.command ?? "");
	// Discard only sink/fd redirects, not output redirected to real files.
	// In particular, '2>&1 >/dev/null' and '&>/dev/null' are read-only.
	const withoutHarmlessRedirects = command
		.replace(/(?:\d+|&)?>>?\s*\/dev\/null(?![\w./-])/g, "")
		.replace(/(?:\d+)?>>?&\d+\b/g, "");
	if (/(^|[^<])(?:\d+|&)?>>?\s*[^&\s]/.test(withoutHarmlessRedirects)) return true;

	if (/(^|[;&|\n]\s*)(?:rm|mv|cp|mkdir|touch|chmod|chown|patch|truncate|git\s+(?:add|commit|apply|checkout|switch|merge|rebase|reset|revert|cherry-pick|stash\s+(?:push|pop|apply|drop))|(?:npm|pnpm|yarn)\s+(?:add|install|remove|uninstall)|bun\s+(?:add|install|remove))\b/i.test(command)) return true;
	if (/(^|[;&|\n]\s*)(?:sed\s+(?:(?:-\S+)\s+)*(?:-i\b|--in-place\b)|perl\s+(?:(?:-\S+)\s+)*-\w*i\w*\b)/i.test(command)) return true;
	// tee without file operands (or only /dev/null operands) writes no file.
	for (const match of withoutHarmlessRedirects.matchAll(/(?:^|[;&|\n]\s*)tee\b([^;&|\n]*)/gi)) {
		const operands = match[1]!.trim().split(/\s+/).filter((part) =>
			part !== "" && part !== "--" && !part.startsWith("-") && part !== "/dev/null",
		);
		if (operands.length > 0) return true;
	}
	return false;
}

/**
 * True when the model's closing text explicitly asserts it COMPLETED a task
 * ("done", "fixed it", "I've updated the file", "tamamlandı", ...). Deliberately
 * narrow: it matches finished-action phrasing, not future/intent phrasing ("I
 * will fix", "let me update") and not questions, so a normal answer or a
 * read-only "here is what I found" turn does not trip it. Pure + testable.
 */
function normalizeClosingText(text: string): string {
	// Markdown emphasis/code wrappers and trailing progress punctuation do not
	// change whether the closing statement is a question, claim or next step.
	return text.replace(/\*\*|__|[`*]/g, "").trim().replace(/(?:\.{2,}|…|:)\s*$/u, ".");
}

export function assertsCompletion(text: string): boolean {
	const normalized = normalizeClosingText(text);
	const t = normalized.toLowerCase();
	const turkish = normalized.toLocaleLowerCase("tr-TR");
	if (!t || /\?\s*$/.test(t)) return false;
	return (
		/\b(i(?:'ve| have)?\s+(?:fixed|updated|changed|added|removed|implemented|created|applied|completed|done)\b)/.test(t) ||
		/\b(fixed|updated|changed|added|removed|implemented|created|applied|completed)\s+(?:it|the|this|that|all)\b/.test(t) ||
		/\b(all\s+(?:done|set|fixed)|task\s+(?:is\s+)?(?:complete|done|finished)|it'?s\s+done|now\s+(?:complete|done|working))\b/.test(t) ||
		/(?:^|[.!;\n]\s*)[^.!?\n]{0,160}(?:düzelttim|güncelledim|ekledim|oluşturdum|uyguladım|kaldırdım|sildim|tamamladım|bitirdim|hallettim|çözdüm|onardım|entegre\s+ettim)\s*[.!]?\s*$/u.test(
			turkish,
		) ||
		/(?:^|[.!;\n]\s*)(?:(?:iş|görev|değişiklik|düzeltme|yama|kurulum|her şey)\s+)?(?:hazır|bitti|tamamlandı)\s*[.!]?\s*$/u.test(
			turkish,
		)
	);
}

/**
 * True when the assistant's closing text ANNOUNCES more work it intends to do
 * this turn — a progress/continuation statement, not a final answer. Detecting
 * this is what lets the runtime enforce "a progress update never ends the turn":
 * when the model says "şimdi X'e geçiyorum / devam ediyorum / next I'll run the
 * tests" but stops without a tool call, the engine must keep executing instead
 * of finalizing.
 *
 * Deliberately narrow — it requires an explicit forward-looking phrase, so a
 * genuine final summary ("I fixed it; let me know if…") does NOT trip it and a
 * completed turn still finalizes. EN + TR.
 */
// Turkish first-person "I am doing / I will do X" verb forms, built from
// stems so the list stays readable. It used to be a short hand-written
// whitelist (devam et-, geç-, bak-, ...) and "WhatsApp'a gönderiyorum."
// slipped through three turns in a row (2026-10-03): the engine finalized on
// an announcement and never nudged the model to act.
//
// Morphology handled per stem:
// - vowel-final stems drop the vowel in the progressive (tetikle → tetikliyorum)
//   and take a buffer "y" in the future (tetikle → tetikleyeceğim), so the
//   final vowel and the "y" are both optional in the pattern;
// - "-et" stems voice to "-ed" before a vowel (kaydet → kaydediyorum), spelled
//   as "kayde[td]" below.
// Deliberately NOT "-ebilirim/-abilirim" (ability, not intent).
const TR_ACTION_STEMS = [
	"devam e[td]", "geç", "bak", "ar", "bul", "gör", "oku", "yap", "çalıştır",
	"incele", "doğrula", "kontrol e[td]", "test e[td]", "gönder", "yolla",
	"ile[td]", "paylaş", "yaz", "oluştur", "kayde[td]", "başla", "başlat",
	"dene", "kur", "aç", "ekle", "güncelle", "düzel[td]", "sil", "taşı",
	"uygula", "halle[td]", "tamamla", "bitir", "indir", "yükle", "derle",
	"dağıt", "ölç", "hesapla", "çağır", "tetikle",
];
const TR_PROGRESSIVE = "[ıiuü]?yo(?:ru)?(?:m|z)"; // -iyorum / -iyoruz / -iyom
const TR_FUTURE = "y?(?:[ae]c[ae][ğg][ıi]m|[ıiuü]y?c[ae]m|[ae]y[ıi]m)"; // -eceğim / -icem / -eyim
const TR_HORTATIVE = "y?[ae]l[ıi]m"; // -alım / -elim / -yelim
function trIntentVerb(stem: string): string {
	const m = /^(.*?)([aeıioöuü])$/u.exec(stem);
	const base = m ? `${m[1]}(?:${m[2]})?` : stem;
	return `${base}(?:${TR_PROGRESSIVE}|${TR_FUTURE}|${TR_HORTATIVE})`;
}
const TR_INTENT_VERB = `(?:${TR_ACTION_STEMS.map(trIntentVerb).join("|")})`;
// The intent verb must close the last sentence, optionally followed by ONE
// comma clause ("şimdi gönderiyorum, turn kapanmayacak"). A reporting clause
// ("... gönderiyorum dedi") does not match: nothing but a comma clause may
// follow the verb.
const TR_CONTINUATION = new RegExp(
	// String.raw: the pattern is written once, as regex source. A plain
	// template literal would turn \b into a backspace and \s into "s" (that is
	// exactly how the first draft of this rule silently matched nothing).
	// (?<![\p{L}]) is a Unicode-aware word start: ASCII \b would split stems
	// that begin with ç/ş/ö/ü/ğ/ı (çalıştır-, ölç-).
	String.raw`(?:^|[.!;\n])\s*[^.!?\n]{0,160}(?<![\p{L}])` +
		TR_INTENT_VERB +
		String.raw`(?:\s*(?:,|;|\s[—–-])\s*[^.!?\n]{0,120})?\s*[.!]?\s*$`,
	"u",
);

// English action verb / gerund pairs shared by forward-looking continuation guards.
const EN_ACTION_PAIRS: ReadonlyArray<readonly [verb: string, gerund: string]> = [
	["continue", "continuing"], ["proceed", "proceeding"], ["check", "checking"],
	["inspect", "inspecting"], ["read", "reading"], ["run", "running"],
	["edit", "editing"], ["implement", "implementing"], ["verify", "verifying"],
	["test", "testing"], ["fix", "fixing"], ["start", "starting"],
	["look", "looking"], ["examine", "examining"], ["send", "sending"],
	["upload", "uploading"], ["post", "posting"], ["deploy", "deploying"],
	["create", "creating"], ["write", "writing"], ["apply", "applying"],
	["update", "updating"], ["delete", "deleting"], ["move", "moving"],
	["install", "installing"], ["build", "building"], ["compile", "compiling"],
	["search", "searching"], ["find", "finding"], ["patch", "patching"],
	["remove", "removing"], ["open", "opening"], ["add", "adding"],
	["save", "saving"], ["share", "sharing"], ["forward", "forwarding"],
	["trigger", "triggering"], ["call", "calling"], ["try", "trying"],
];
const EN_ACTION_VERB = `(?:${EN_ACTION_PAIRS.map(([v]) => v).join("|")})`;
const EN_ACTION_GERUND = `(?:${EN_ACTION_PAIRS.map(([, g]) => g).join("|")})`;
const EN_WILL_INTENT_RE = new RegExp(
	String.raw`\bi(?:'?ll| will| am going to| am about to)\s+(?:now\s+)?${EN_ACTION_VERB}\b`,
);
const EN_AM_GERUND_RE = new RegExp(
	String.raw`\bi(?:'?m| am)\s+(?:now\s+)?${EN_ACTION_GERUND}\b`,
);
const EN_GERUND_NOW_RE = new RegExp(
	String.raw`\b${EN_ACTION_GERUND}\s+(?:it\s+|that\s+|them\s+|this\s+|the\s+\w+\s+)?now\b`,
);
const EN_NOW_GERUND_RE = new RegExp(
	String.raw`(?:^|[.!;\n])\s*(?:now|next|then)\s+${EN_ACTION_GERUND}\b`,
);
const EN_LET_ME_RE = new RegExp(
	String.raw`\blet me\s+(?:now\s+)?${EN_ACTION_VERB}\b`,
);

export function assertsContinuation(text: string): boolean {
	const normalized = normalizeClosingText(text);
	const t = normalized.toLowerCase();
	const turkish = normalized.toLocaleLowerCase("tr-TR");
	if (!t || /\?\s*$/.test(t)) return false;
	return (
		// English forward-looking intent.
		/\b(?:now|next|then)\s+i(?:'?ll| will| am going to| am about to)\b/.test(t) ||
		EN_WILL_INTENT_RE.test(t) ||
		EN_AM_GERUND_RE.test(t) ||
		/\b(?:continuing|proceeding|moving on)\b/.test(t) ||
		EN_GERUND_NOW_RE.test(t) ||
		EN_NOW_GERUND_RE.test(t) ||
		/\b(?:next|first|then)\s+step\b/.test(t) ||
		/\bi\s+have\s+not\s+(?:stopped|abandoned|given up)\b/.test(t) ||
		EN_LET_ME_RE.test(t) ||
		/\blet me\s+now\s+\w+\b/.test(t) ||
		/\blet's\s+(?:continue|proceed|check|inspect|run|verify|test|fix|update|send|try)\b/.test(t) ||
		/\bwe(?:'ll| will)\s+(?:now\s+)?(?:continue|proceed|check|inspect|run|verify|test|fix|update|send|try|build|apply|create|start|review|look)\b/.test(t) ||
		TR_CONTINUATION.test(turkish)
	);
}

export class EvolutionObserver {
	readonly episodeId = randomUUID();
	readonly startedAt = new Date().toISOString();
	private readonly startedMs = performance.now();
	private readonly before: WorkspaceSnapshot;
	private readonly repository: EpisodeOutcome["repository"];
	private readonly toolTrace: ToolTraceEntry[] = [];
	private readonly calls = new Map<
		string,
		{ call: ToolCall; started: number }
	>();
	private checks: VerificationCheck[] = [];
	private readonly authoritativeToolEvidence: { sequence: number; name: string; resultHash: string }[] = [];
	private sawMutatingTool = false;
	private latestAfter: WorkspaceSnapshot | null = null;
	// Tail of the CURRENT model attempt's assistant text. A single runQuery
	// EXECUTION can contain many provider ATTEMPTS (turns); attempt-scoped signals
	// (a completion claim, a continuation announcement) must NEVER leak from one
	// attempt into the next, or the completion gate would evaluate the wrong turn's
	// prose. `turn_started` resets this buffer so each attempt's evidence is its
	// own. Capped so a long stream never balloons the observer's footprint.
	private assistantTextTail = "";

	constructor(
		private readonly options: {
			sessionId: string;
			cwd: string;
			model: string;
			systemPrompt: string;
			tools: ToolDefinition[] | (() => ToolDefinition[]);
			messages: import("../types/core.ts").ConversationMessage[];
			taskFingerprint?: string;
			strategy?: "explore-first" | "verify-first" | "minimal-change";
		},
	) {
		this.before = captureWorkspaceState(options.cwd);
		this.repository = repositoryAttestation(options.cwd);
	}

	observe(event: EngineEvent): void {
		// Attempt boundary: a new provider turn begins. Reset the attempt-scoped
		// text tail so a prior attempt's completion/continuation phrasing cannot be
		// misattributed to this attempt's evidence (Attempt ≠ Execution).
		if (event.type === "turn_started") {
			this.assistantTextTail = "";
		}
		if (event.type === "text" && event.content) {
			const next = this.assistantTextTail + event.content;
			// Keep only the last 2KB: a completion claim, if any, is in the closing
			// lines of the turn, not buried thousands of chars back.
			this.assistantTextTail =
				next.length > 2048 ? next.slice(next.length - 2048) : next;
		}
		if (event.type === "tool_call" && event.toolCall) {
			this.calls.set(event.toolCall.id, {
				call: event.toolCall,
				started: performance.now(),
			});
			if (mutatesWorkspace(event.toolCall)) this.sawMutatingTool = true;
		}
		if (event.type === "tool_result" && event.toolResult) {
			const pending = this.calls.get(event.toolResult.toolCallId);
			if (!pending) return;
			const entry: ToolTraceEntry = {
				sequence: this.toolTrace.length + 1,
				name: pending.call.name,
				inputHash: digestJson(pending.call.input ?? {}),
				resultHash: digest(event.toolResult.content),
				isError: Boolean(event.toolResult.isError),
				durationMs: Math.max(
					0,
					Math.round(performance.now() - pending.started),
				),
			};
			this.toolTrace.push(entry);
			// Non-error, non-mutating tool results are authoritative external
			// evidence the completion gate can trust over the model's self-report.
			if (!event.toolResult.isError && !mutatesWorkspace(pending.call)) {
				this.authoritativeToolEvidence.push({
					sequence: entry.sequence,
					name: entry.name,
					resultHash: entry.resultHash,
				});
			}
			if (/^(Bash|bash)$/i.test(pending.call.name)) {
				const command = String(pending.call.input.command ?? "");
				// EXPLICIT check metadata for the goal lifecycle. A command may declare
				// the check it produces with deliberate leading tokens:
				//   NAKATA_CHECK_ID=<id> NAKATA_CHECK_SCOPE=<PROJECT|GOAL|ACT|ADVISORY> <cmd>
				// These are author-chosen tokens, NOT name guesses, so the reconciler
				// binds results to criteria by identity and decides blocking behavior by
				// explicit scope — never by regexing the command text. Tokens are
				// stripped for display; the shell sees harmless env assignments.
				// Parse all leading metadata assignments in any order (including
				// mixed NAKATA/SVELKA prefixes). Keep the actual command as the
				// human-readable check identity.
				const metadata: Partial<Record<"ID" | "SCOPE" | "CATEGORY", string>> = {};
				let rest = command.trimStart();
				const leadingToken = /^(?:NAKATA|SVELKA)_CHECK_(ID|SCOPE|CATEGORY)=([A-Za-z0-9_.:-]{1,128})(?=\s|$)\s*/;
				let token: RegExpMatchArray | null;
				while ((token = rest.match(leadingToken))) {
					metadata[token[1] as "ID" | "SCOPE" | "CATEGORY"] = token[2];
					rest = rest.slice(token[0].length).trimStart();
				}
				const checkId = metadata.ID;
				const scope = /^(?:PROJECT|GOAL|ACT|ADVISORY)$/.test(metadata.SCOPE ?? "")
					? metadata.SCOPE as "PROJECT" | "GOAL" | "ACT" | "ADVISORY"
					: undefined;
				const validCategory = /^(?:TYPECHECK|BUILD|COMPILE|TEST|LINT|RUNTIME|INTEGRATION|VISUAL|CUSTOM)$/.test(metadata.CATEGORY ?? "")
					? metadata.CATEGORY as CheckCategory
					: undefined;
				const display = rest;
				const looksLikeTest =
					/\b(?:test|typecheck|lint|verify|build|compile|pytest|vitest|jest|tsc|biome|eslint|ruff|mypy|pyright|flake8|golangci-lint)\b|\bcargo\s+(?:check|clippy|build|test)\b|\bgo\s+(?:vet|build|test)\b|\b(?:dotnet|mvn|gradle|mix)\s+test\b/i.test(display);
				const category: CheckCategory | undefined = validCategory ??
					(/\b(?:tsc|typecheck|mypy|pyright)\b|\bcargo\s+check\b/i.test(display) ? "TYPECHECK"
						: /\b(?:lint|biome|eslint|ruff|flake8|clippy|golangci-lint)\b|\bgo\s+vet\b/i.test(display) ? "LINT"
						: /\b(?:build|compile)\b/i.test(display) ? "BUILD"
						: /\b(?:test|pytest|vitest|jest)\b/i.test(display) ? "TEST"
						: undefined);
				// Untagged legacy checks remain scope-less, while valid explicit
				// category metadata is sufficient to record a custom check.
				if (checkId !== undefined || scope !== undefined || validCategory !== undefined || looksLikeTest) {
					this.checks.push({
						name: display.slice(0, 120),
						status: entry.isError ? "failed" : "passed",
						required: true,
						durationMs: entry.durationMs,
						outputHash: entry.resultHash,
						...(checkId !== undefined && { checkId }),
						...(scope !== undefined && { scope }),
						...(category !== undefined && { category }),
					});
				}
			}
			this.calls.delete(event.toolResult.toolCallId);
		}
	}

	collect(
		stopReason?: string,
	): CompletionEvidence {
		const after = captureWorkspaceState(this.options.cwd);
		this.latestAfter = after;
		// Only attribute workspace mutations to the agent when it actually invoked
		// a mutating tool. Background files (.zcompdump, .DS_Store, logs, caches)
		// change on their own during a conversational turn; counting them as agent
		// mutations makes a plain "selam" look like verified work and spawns a
		// learned skill + completion receipt for a turn that did nothing.
		const mutations = this.sawMutatingTool
			? diffWorkspace(this.before, after)
			: [];
		// Only a turn that actually invoked a mutating tool may be held to a
		// mutation requirement. Relying on prompt keywords is unsafe: ordinary
		// chat turns ("write me a poem") would otherwise be misread as code
		// work and spuriously pushed into a corrective-retry loop in a git repo.
		const expectedMutation = this.sawMutatingTool;
		// Completion prose is only evidence after an attempted workspace mutation.
		// A plain conversational answer must never enter the completion-claim path,
		// even if it happens to contain words such as "bitti" or "hazır".
		const continuationIntent = assertsContinuation(this.assistantTextTail);
		const claimedCompletionWithoutWork =
			this.sawMutatingTool &&
			!continuationIntent &&
			assertsCompletion(this.assistantTextTail);
		// Continuation intent: the closing text ANNOUNCES more work but the turn
		// ended without a tool call. This is an ATTEMPT-scoped proposal that the
		// EXECUTION is not finished — the "devam ediyorum / next I'll run the tests"
		// case the runtime must not finalize. It intentionally WINS over a completion
		// phrase, because such a phrase almost always describes an INTERMEDIATE
		// action ("I've applied the patch. Next I'll run the tests.") rather than the
		// whole task: a genuine final answer does not trip assertsContinuation (it is
		// deliberately narrow — future-looking only), so honoring continuation here
		// cannot swallow a real "done". The completion gate — not either phrase — owns
		// the terminal decision; this is only the evidence it reads, and it is bounded
		// by maxCorrectiveRetries.
		const tests =
			this.checks.length > 0
				? [...this.checks]
				: [
						{
							name: "repository-tests",
							status: "not_applicable" as const,
							required: false,
							durationMs: 0,
						},
					];
		return {
			// Without a git repo (initialHead null) this turn's evidence should
			// not count as incomplete: the workspace walk is "unattested"
			// (git-external), not incomplete. A large/symlink-heavy tree makes the
			// walk report complete=false, which must NOT cascade into
			// INCONCLUSIVE → FAILED → "Run failed" and stop the model mid-work.
			evidenceComplete: this.repository.initialHead === null
				? true
				: this.before.complete && after.complete,
			expectedMutation,
			mutations,
			tests,
			repository: {
				initialHead: this.repository.initialHead,
				currentHead: repositoryHead(this.options.cwd),
			},
			workspace: {
				beforeHash: this.before.hash,
				afterHash: after.hash,
			},
			stopReason,
			// Keep successful completion evidence separate from raw attempt count.
			// Failed/denied/cancelled calls are not proof, but they still mean the
			// turn was work rather than a pure conversational exchange.
			toolCallCount: this.toolTrace.filter((entry) => !entry.isError).length,
			attemptedToolCallCount: this.toolTrace.length + this.calls.size,
			sawMutatingTool: this.sawMutatingTool,
			authoritativeToolEvidence: [...this.authoritativeToolEvidence],
			userInputRequired: stopReason === "user_input_required",
			claimedCompletionWithoutWork,
			continuationIntent,
		};
	}

	finish(
		event: EngineEvent,
		costUsd = 0,
	): EpisodeOutcome {
		const evidence =
			event.completionEvidence ?? this.collect(event.stopReason);
		const after = this.latestAfter ?? captureWorkspaceState(this.options.cwd);
		const tools =
			typeof this.options.tools === "function"
				? this.options.tools()
				: this.options.tools;
		return {
			version: 1,
			episodeId: this.episodeId,
			sessionId: this.options.sessionId,
			repository: this.repository,
			hashes: {
				model: digest(this.options.model),
				prompt: digest(this.options.systemPrompt),
				toolSchema: digestJson(tools),
			},
			toolTrace: [...this.toolTrace],
			workspace: { beforeHash: this.before.hash, afterHash: after.hash },
			mutations: evidence.mutations,
			checks: evidence.tests,
			stopReason: event.stopReason ?? event.error ?? "unknown",
			taskFingerprint: this.options.taskFingerprint,
			strategy: this.options.strategy,
			durationMs: Math.max(0, Math.round(performance.now() - this.startedMs)),
			tokens: {
				input: event.usage?.input ?? 0,
				output: event.usage?.output ?? 0,
			},
			costUsd,
			outcome:
				event.outcome ?? (event.type === "error" ? "FAILED" : "INCONCLUSIVE"),
			startedAt: this.startedAt,
			finishedAt: new Date().toISOString(),
		};
	}
}

export function terminalOutcomeForError(
	event: EngineEvent,
): EpisodeOutcomeStatus {
	if (event.error?.includes("user input")) return "BLOCKED";
	return "FAILED";
}
