import { describe, expect, test } from "bun:test";
import { checkPermission, shellAllowGuard } from "../permission/engine";
import { permissionQuestion } from "./permission-question";

describe("permissionQuestion", () => {
	test("keeps the old shape without a note", () => {
		expect(permissionQuestion("Bash", { command: "ls" })).toBe('Allow Bash?\n{"command":"ls"}');
	});
	test("appends the why line after the JSON", () => {
		const q = permissionQuestion("Bash", { command: "echo $(date)" }, "uses command substitution");
		expect(q.split("\n\nWhy: ")).toEqual(['Allow Bash?\n{"command":"echo $(date)"}', "uses command substitution"]);
	});
	test("a multi-line command stays on one JSON line", () => {
		const q = permissionQuestion("Bash", { command: "a\nb" }, "x");
		expect(q.split("\n").length).toBe(4);
	});
});

describe("shell allow guard note", () => {
	test("names the construct", () => {
		expect(shellAllowGuard("echo $(date)")).toContain("command substitution");
		expect(shellAllowGuard("echo `date`")).toBe("backticks");
		expect(shellAllowGuard("cat <<EOF")).toContain("heredoc");
		expect(shellAllowGuard("ls -la")).toBeNull();
	});
	test("an allowed Bash that still asks says why", () => {
		const d = checkPermission(
			"Bash",
			{ command: "echo $(whoami)" },
			{ mode: "default", allow: ["Bash"], deny: [], ask: [] } as never,
			{ cwd: "/tmp/nk-perm-why" } as never,
		);
		expect(d.behavior).toBe("ask");
		if (d.behavior === "ask") expect(d.note).toContain("command substitution");
	});
	test("a plain allowed command has no ask", () => {
		const d = checkPermission("Bash", { command: "echo hi > /tmp/nk-x" }, { mode: "default", allow: ["Bash"], deny: [], ask: [] } as never, { cwd: "/tmp/nk-perm-why" } as never);
		expect(d.behavior).toBe("allow");
	});
	test("in dontAsk mode, an allowed Bash command blocked by shellAllowGuard explains the construct in reason", () => {
		const d = checkPermission(
			"Bash",
			{ command: "cat > /tmp/test.cjs <<'EOF'\nconsole.log(1);\nEOF" },
			{ mode: "dontAsk", allow: ["Bash"], deny: [], ask: [] } as never,
			{ cwd: "/tmp/nk-perm-why" } as never,
		);
		expect(d.behavior).toBe("deny");
		if (d.behavior === "deny") {
			expect(d.reason).toContain("Bash is on your allow list, but this command uses a heredoc (<<), which always asks.");
		}
	});
});
