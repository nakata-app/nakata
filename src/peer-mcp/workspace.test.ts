import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePeerWorkspace } from "./workspace.ts";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

function repo(): string {
	const root = mkdtempSync(join(tmpdir(), "svelka-peer-workspace-"));
	roots.push(root);
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "peer-test@example.invalid"]);
	git(root, ["config", "user.name", "Peer Test"]);
	writeFileSync(join(root, "shared.txt"), "base\n");
	git(root, ["add", "shared.txt"]);
	git(root, ["commit", "-qm", "base"]);
	return root;
}

function peerWorktreeHome(): string {
	const home = mkdtempSync(join(tmpdir(), "svelka-peer-worktrees-"));
	roots.push(home);
	return home;
}

test("two peers get distinct branches and worktrees from the same base HEAD", () => {
	const root = repo();
	const worktreeHome = peerWorktreeHome();
	const base = git(root, ["rev-parse", "HEAD"]);
	const alpha = preparePeerWorkspace({
		root,
		peerId: "alpha",
		peerName: "A",
		worktreeHome,
	});
	const beta = preparePeerWorkspace({
		root,
		peerId: "beta",
		peerName: "B",
		worktreeHome,
	});

	expect(alpha.isolation).toBe("worktree");
	expect(beta.isolation).toBe("worktree");
	expect(alpha.cwd).not.toBe(beta.cwd);
	expect(alpha.branch).toBe("svelka-peer/alpha");
	expect(beta.branch).toBe("svelka-peer/beta");
	expect(alpha.actor).toBe("ChatGPT Peer A");
	expect(beta.actor).toBe("ChatGPT Peer B");
	expect(alpha.baseSha).toBe(base);
	expect(beta.baseSha).toBe(base);
	expect(git(alpha.cwd, ["rev-parse", "HEAD"])).toBe(base);
	expect(git(beta.cwd, ["rev-parse", "HEAD"])).toBe(base);

	writeFileSync(join(alpha.cwd, "shared.txt"), "alpha\n");
	writeFileSync(join(beta.cwd, "shared.txt"), "beta\n");
	expect(readFileSync(join(alpha.cwd, "shared.txt"), "utf8")).toBe("alpha\n");
	expect(readFileSync(join(beta.cwd, "shared.txt"), "utf8")).toBe("beta\n");
	expect(readFileSync(join(root, "shared.txt"), "utf8")).toBe("base\n");
});

test("restarting the same peer reuses its worktree without discarding dirty work", () => {
	const root = repo();
	const worktreeHome = peerWorktreeHome();
	const first = preparePeerWorkspace({ root, peerId: "resume-me", worktreeHome });
	writeFileSync(join(first.cwd, "shared.txt"), "dirty-peer-work\n");

	const second = preparePeerWorkspace({ root, peerId: "resume-me", worktreeHome });
	expect(second.reused).toBe(true);
	expect(second.cwd).toBe(first.cwd);
	expect(readFileSync(join(second.cwd, "shared.txt"), "utf8")).toBe(
		"dirty-peer-work\n",
	);
});

test("git repositories refuse shared peer mode so agents cannot mutate the integration checkout", () => {
	const root = repo();
	expect(() =>
		preparePeerWorkspace({ root, peerId: "shared-peer", isolation: "shared" }),
	).toThrow("shared peer mode is disabled for git repositories");
});

test("non-git roots fall back to shared mode in auto but fail when worktree is required", () => {
	const root = mkdtempSync(join(tmpdir(), "svelka-peer-nongit-"));
	roots.push(root);
	const auto = preparePeerWorkspace({ root, peerId: "plain" });
	expect(auto.isolation).toBe("shared");
	expect(auto.cwd).toBe(realpathSync(root));
	expect(() =>
		preparePeerWorkspace({
			root,
			peerId: "plain-2",
			isolation: "worktree",
		}),
	).toThrow("requires a git repository");
});

test("invalid explicit peer ids fail closed", () => {
	const root = repo();
	expect(() =>
		preparePeerWorkspace({ root, peerId: "../escape" }),
	).toThrow("invalid SVELKA_PEER_ID");
	expect(() =>
		preparePeerWorkspace({ root, peerId: "-option" }),
	).toThrow("invalid SVELKA_PEER_ID");
});
