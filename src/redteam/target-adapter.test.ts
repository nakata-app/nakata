import { expect, test } from "bun:test";
import { checkUrl, remoteHostsFromEnv } from "./target-adapter.ts";

const allowlist = { hosts: ["susuatelier.com", "127.0.0.1"], ports: [443, 8799] };

test("remote host set parses from env, empty by default", () => {
	expect(remoteHostsFromEnv({})).toEqual(new Set());
	expect(remoteHostsFromEnv({ SVELKA_REDTEAM_REMOTE_HOSTS: "Susuatelier.com, example.org" })).toEqual(
		new Set(["susuatelier.com", "example.org"]),
	);
});

test("allowlisted remote host opens https only with SVELKA_REDTEAM_REMOTE_HOSTS", () => {
	expect(() => checkUrl("https://susuatelier.com/", allowlist, {})).toThrow(/only http: allowed/);
	const parsed = checkUrl("https://susuatelier.com/", allowlist, { SVELKA_REDTEAM_REMOTE_HOSTS: "susuatelier.com" });
	expect(parsed.hostname).toBe("susuatelier.com");
});

test("unlisted host is still refused even when remote mode is on", () => {
	expect(() =>
		checkUrl("http://evil.example.org/", allowlist, { SVELKA_REDTEAM_REMOTE_HOSTS: "susuatelier.com" }),
	).toThrow(/non-loopback host refused/);
});

test("loopback behaviour is unchanged", () => {
	expect(checkUrl("http://127.0.0.1:8799/x", allowlist, {}).port).toBe("8799");
});
