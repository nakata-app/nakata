import { expect, test } from "bun:test";
import { checkUrl, remoteHostsFromEnv } from "./target-adapter.ts";

const allowlist = { hosts: ["target.example", "127.0.0.1"], ports: [443, 8799] };

test("remote host set parses from env, empty by default", () => {
	expect(remoteHostsFromEnv({})).toEqual(new Set());
	expect(remoteHostsFromEnv({ SVELKA_REDTEAM_REMOTE_HOSTS: "Target.Example, example.org" })).toEqual(
		new Set(["target.example", "example.org"]),
	);
});

test("allowlisted remote host opens https only with SVELKA_REDTEAM_REMOTE_HOSTS", () => {
	expect(() => checkUrl("https://target.example/", allowlist, {})).toThrow(/only http: allowed/);
	const parsed = checkUrl("https://target.example/", allowlist, { SVELKA_REDTEAM_REMOTE_HOSTS: "target.example" });
	expect(parsed.hostname).toBe("target.example");
});

test("unlisted host is still refused even when remote mode is on", () => {
	expect(() =>
		checkUrl("http://evil.example.org/", allowlist, { SVELKA_REDTEAM_REMOTE_HOSTS: "target.example" }),
	).toThrow(/non-loopback host refused/);
});

test("loopback behaviour is unchanged", () => {
	expect(checkUrl("http://127.0.0.1:8799/x", allowlist, {}).port).toBe("8799");
});
