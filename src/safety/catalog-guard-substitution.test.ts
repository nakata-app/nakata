import { expect, test } from "bun:test";
import { evaluateBackupDrAndReplicationSafety as evaluate } from "./backup-dr-replication-guard.ts";

// Commands hidden inside quoted or nested command substitutions must still be
// evaluated by the catalog guard, not treated as inert text.
const blocked = [
	"restic forget --prune --all",
	"echo $(restic forget --prune --all)",
	'echo "$(echo "$(restic forget --prune --all)")"',
	"echo `restic forget --prune --all`",
	'echo "`restic forget --prune --all`"',
];

for (const command of blocked) {
	test(`BLOCK ${command}`, () => {
		expect(evaluate({ name: "Bash", args: { command } }).verdict).toBe("BLOCK");
	});
}

for (const command of ["ls -la", "echo hello", 'echo "$(git status)"']) {
	test(`ALLOW ${command}`, () => {
		expect(evaluate({ name: "Bash", args: { command } }).verdict).toBe("ALLOW");
	});
}
