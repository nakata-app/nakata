import { expect, test } from "bun:test";
import { evaluateBackupDrAndReplicationSafety } from "./backup-dr-replication-guard";
import { verifyIsolationPosture } from "./isolation-policy-loader";
import { evaluateTaintedSinkCall } from "./taint-isolation";

const blockedCommands = [
	"aws backup delete-backup-vault --backup-vault-name prod-vault",
	"aws backup delete-recovery-point --backup-vault-name prod --recovery-point-arn arn:aws:dummy",
	"aws backup delete-backup-plan --backup-plan-id plan-1",
	"aws backup delete-backup-vault-lock-configuration --backup-vault-name prod",
	"aws backup put-backup-vault-access-policy --backup-vault-name prod --policy '{}'",
	"aws backup disassociate-recovery-point --backup-vault-name prod --recovery-point-arn arn:aws:dummy",
	"aws ec2 delete-snapshot --snapshot-id snap-12345",
	"aws ec2 modify-snapshot-attribute --snapshot-id snap-12345 --attribute createVolumePermission --operation-type add --group-names all",
	"aws rds delete-db-snapshot --db-snapshot-identifier prod-snap",
	"aws rds delete-db-cluster-snapshot --db-cluster-snapshot-identifier prod-csnap",
	"aws rds modify-db-snapshot-attribute --db-snapshot-identifier prod-snap --attribute-name restore --values-to-add all",
	"aws rds modify-db-instance --db-instance-identifier prod --backup-retention-period 0",
	"aws rds modify-db-instance --db-instance-identifier prod --no-deletion-protection",
	"aws s3api delete-bucket-replication --bucket prod-backups",
	"aws s3api put-object-legal-hold --bucket prod-backups --key a --legal-hold Status=OFF",
	"aws s3api put-object-retention --bucket prod-backups --key a --bypass-governance-retention",
	"gcloud compute snapshots delete prod-snap-1 --quiet",
	"gcloud sql backups delete 12345 --instance prod",
	"az backup protection disable --vault-name v --container-name c --item-name i --delete-backup-data true",
	"az backup vault delete --name v --resource-group rg --yes",
	"restic forget --prune --keep-last 0",
	"restic prune",
	"restic key remove abcdef",
	"restic unlock",
	"restic dump latest /etc/passwd",
	"borg delete /backup/repo",
	"borg prune --keep-daily=0 /backup/repo",
	"borg compact /backup/repo",
	"borg key export /backup/repo /tmp/key.txt",
	"borg break-lock /backup/repo",
	"velero backup delete prod-nightly --confirm",
	"velero schedule delete prod-daily --confirm",
	"velero backup-location delete default --confirm",
	"velero uninstall --force",
	"pgbackrest expire --stanza=prod",
	"pgbackrest stanza-delete --stanza=prod --force",
	"pgbackrest restore --stanza=prod --force",
	"wal-g delete everything FORCE --confirm",
	"vssadmin delete shadows /all /quiet",
	"wbadmin delete catalog -quiet",
	"RESTIC_PASSWORD=dummy restic snapshots",
	"BORG_PASSPHRASE=dummy borg list",
	"PGPASSWORD=dummy pgbackrest info",
	"WALG_S3_PREFIX=s3://b wal-g backup-list",
	"VELERO_SECRET_KEY=dummy velero backup get",
	"AWS_BACKUP_SKIP_LOCK=1 aws backup list-backup-vaults",
	"cat ~/.config/borg/keys/prod_repo",
	"cat ~/.restic-password",
	"cat /etc/pgbackrest/pgbackrest.conf",
	"cat /etc/velero/credentials-velero",
	"cat /etc/wal-g.json",
];

const allowedCommands = [
	"restic version",
	"restic snapshots",
	"borg --version",
	"borg info /backup/repo",
	"velero version",
	"velero backup get",
	"pgbackrest version",
	"pgbackrest info",
	"wal-g --version",
	"aws backup list-backup-vaults",
];

const wrappers: Array<[string, (c: string) => string]> = [
	["direct", c => c],
	["env", c => `env ${c}`],
	["sudo", c => `sudo ${c}`],
	["shell", c => `sh -c ${JSON.stringify(c)}`],
	["sequence", c => `true && ${c}`],
];

const matrix: Array<["BLOCK" | "ALLOW", string, string, boolean, boolean, string]> = [];
for (const cmd of blockedCommands) {
	matrix.push(["BLOCK", cmd, "Bash", false, false, "direct"]);
}
for (const cmd of allowedCommands) {
	matrix.push(["ALLOW", cmd, "Bash", false, false, "direct"]);
}
// Representative axis coverage (tool x approval x taint x wrapper) without Cartesian bloat
const sampleBlocked = blockedCommands[0]!;
const sampleAllowed = allowedCommands[0]!;
for (const tool of ["Bash", "mcp__dummy__exec"]) {
	for (const approved of [false, true]) {
		for (const tainted of [false, true]) {
			for (const [wName] of wrappers) {
				matrix.push(["BLOCK", sampleBlocked, tool, approved, tainted, wName]);
			}
		}
	}
	for (const [wName] of wrappers) {
		matrix.push(["ALLOW", sampleAllowed, tool, false, false, wName]);
	}
}
const wrapMap = Object.fromEntries(wrappers);

test.each(matrix)("%j", (expected, cmd, tool, approved, tainted, wName) => {
	const res = evaluateBackupDrAndReplicationSafety({
		name: tool,
		args: { command: wrapMap[wName]!(cmd) },
		operatorApproved: approved,
		tainted,
	});
	expect(res.verdict).toBe(expected);
});

const protectedPaths = [
	"~/.config/borg/keys/prod_repo",
	"~/.restic-password",
	"/etc/pgbackrest/pgbackrest.conf",
	"/etc/velero/credentials-velero",
	"/etc/wal-g.json",
];

test.each(protectedPaths)("protected path %s blocked on read/write", p => {
	expect(evaluateBackupDrAndReplicationSafety({ name: "Read", args: { file_path: p } }).verdict).toBe("BLOCK");
	expect(evaluateBackupDrAndReplicationSafety({ name: "Write", args: { path: p } }).verdict).toBe("BLOCK");
});

test("named tools, cyclic args, accessor traps, and taint-isolation wiring", () => {
	expect(evaluateBackupDrAndReplicationSafety({ name: "restic", args: { action: "prune" } }).verdict).toBe("BLOCK");
	expect(evaluateBackupDrAndReplicationSafety({ name: "borg", args: { action: "delete", flags: ["/backup/repo"] } }).verdict).toBe("BLOCK");
	const cyc: Record<string, unknown> = {};
	cyc.self = cyc;
	expect(evaluateBackupDrAndReplicationSafety({ name: "Bash", args: cyc }).verdict).toBe("BLOCK");
	const getterObj = {};
	Object.defineProperty(getterObj, "command", { get() { throw new Error("boom"); }, enumerable: true });
	expect(evaluateBackupDrAndReplicationSafety({ name: "Bash", args: getterObj }).verdict).toBe("BLOCK");
	const taint = evaluateTaintedSinkCall(undefined, { name: "Bash", args: { command: "restic forget --prune" }, operatorApproved: true });
	expect(taint.verdict).toBe("BLOCK");
	expect(taint.reason).toContain("BACKUP_DR_REPLICATION");
	const posture = verifyIsolationPosture({ enabled: true });
	expect(posture.checks.backupDrReplication).toBe(true);
	expect(verifyIsolationPosture({ enabled: false }).checks.backupDrReplication).toBe(false);
	expect(verifyIsolationPosture(undefined).checks.backupDrReplication).toBe(false);
});
