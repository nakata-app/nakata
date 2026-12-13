// Smoke: the /security-review brief builder. Pure functions, hermetic (no
// network, no model). Asserts the brief is deterministic, defaults to the whole
// diff, narrows on a scope argument, surfaces every vulnerability class +
// severity level + review rule, and that the command wires through.

import { dispatchCommand } from "../src/commands/dispatch.ts";
import { buildCommandRegistry } from "../src/commands/index.ts";
import type { CommandContext } from "../src/commands/types.ts";
import {
	buildSecurityReviewPrompt,
	REVIEW_RULES,
	SEVERITY_RUBRIC,
	VULNERABILITY_CLASSES,
} from "../src/director/security-review.ts";

let pass = 0;
let fail = 0;
function check(name: string, cond: boolean): void {
	if (cond) {
		pass++;
		console.error(`  ok   ${name}`);
	} else {
		fail++;
		console.error(`  FAIL ${name}`);
	}
}

// ── brief builder ────────────────────────────────────────────────────────────
const brief = buildSecurityReviewPrompt("");

check("brief names the three phases", brief.includes("Phase 1: gather the changes") && brief.includes("Phase 2: audit against the taxonomy") && brief.includes("Phase 3: report"));
check(
	"every vulnerability class reaches the brief (label + id)",
	VULNERABILITY_CLASSES.every((v) => brief.includes(v.label) && brief.includes(`\`${v.id}\``)),
);
check(
	"every severity level reaches the brief",
	SEVERITY_RUBRIC.every((r) => brief.includes(r)) &&
		["CRITICAL", "HIGH", "MEDIUM", "LOW"].every((s) => brief.includes(s)),
);
check(
	"every review rule reaches the brief",
	REVIEW_RULES.every((r) => brief.includes(r)),
);
check("brief tells the Director to capture the diff", brief.includes("git diff"));
check("vulnerability ids are unique", new Set(VULNERABILITY_CLASSES.map((v) => v.id)).size === VULNERABILITY_CLASSES.length);

// default scope = whole branch diff
check("no-arg brief defaults to the whole branch diff", brief.includes("the pending changes on the current branch"));

// scoped review narrows
const scoped = buildSecurityReviewPrompt("src/auth");
check("scoped brief narrows to the path", scoped.includes("Scope: src/auth") && !scoped.includes("Scope: the pending changes on the current branch"));

// whitespace-only args fall back to the whole-branch default (the scope is
// trimmed). The empty-string test above never exercises the .trim(), so a
// regression dropping it would emit a blank "Scope:    " instead of the default.
check("whitespace-only args fall back to the whole-branch default", buildSecurityReviewPrompt("   ") === brief);

// determinism
check("brief is deterministic", buildSecurityReviewPrompt("") === brief);

// honesty: the no-fabrication rule must be present verbatim
check("brief forbids fabricating findings", brief.includes("Never fabricate a vulnerability") && brief.includes("Zero findings is a valid"));

// ── command wiring ───────────────────────────────────────────────────────────
const reg = buildCommandRegistry();
check("'/security-review' is registered", reg.has("security-review"));

const ctx: CommandContext = {
	cwd: "/tmp",
	sessionId: "smoke",
	sessionPath: "/tmp/smoke.jsonl",
	model: "deepseek-v4-pro",
	settings: {},
	toolNames: ["Read", "Bash", "Glob"],
	commands: reg.infos(),
};

const res = await dispatchCommand(reg, "security-review", [], "/security-review", ctx);
check(
	"'/security-review' → prompt expansion (default branch scope)",
	res.kind === "prompt" && res.prompt.includes("the pending changes on the current branch"),
);

const resScoped = await dispatchCommand(reg, "security-review", ["src/image"], "/security-review src/image", ctx);
check(
	"'/security-review <path>' → prompt expansion scoped to the path",
	resScoped.kind === "prompt" && resScoped.prompt.includes("Scope: src/image"),
);

console.error(`\nsmoke-security-review: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
