import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { normalizeLiveDirectory } from "./wire-directory.ts";
import { registerLogicalPeerSession, isKnownLogicalPeerAlive, unregisterLogicalPeerSession, listLiveLogicalPeerSessions } from "./wire-logical-peer.ts";

test("all live peers are counted once, sorted, excluding self and offline", () => {
 const peers = Array.from({ length: 150 }, (_, n) => ({ id: String(n), hostname: "peer-" + n, status: "online" }));
 const result = normalizeLiveDirectory([...peers, peers[10]!, { id: "off", hostname: "off", status: "offline" }], "https://remote.invalid", "0");
 expect(result).toHaveLength(149);
 expect(new Set(result.map((peer) => peer.id)).size).toBe(149);
});
test("local dead pid is rejected by the same directory used by target resolution", () => {
 expect(normalizeLiveDirectory([{ id: "a", hostname: "nakata-work-999999999", status: "online" }], "http://127.0.0.1:9741")).toEqual([]);
 expect(normalizeLiveDirectory([{ id: "a", hostname: "nakata-work-999999999", status: "online" }], "https://remote.invalid")).toHaveLength(1);
});
test("PID reuse within one boot cannot revive a named external bridge", () => {
 const home = mkdtempSync(join(tmpdir(), "wire-birth-"));
 registerLogicalPeerSession("claude", "abcdef", "ws://127.0.0.1:9741", { home });
 const file = join(home, ".svelka", "wire-logical-peers", "claude__abcdef.json");
 const record = JSON.parse(readFileSync(file, "utf8"));
 record.processStart = "a different process birth";
 writeFileSync(file, JSON.stringify(record));
 expect(isKnownLogicalPeerAlive("abcdef", "http://127.0.0.1:9741", home)).toBe(false);
 expect(listLiveLogicalPeerSessions("claude", home)).toEqual([]);
 expect(isKnownLogicalPeerAlive("abcdef", "http://127.0.0.1:9741", home)).toBe(false);
});
test("disconnected bridge remains rejected while an orphan socket closes", () => {
 const home = mkdtempSync(join(tmpdir(), "wire-off-"));
 registerLogicalPeerSession("claude", "abcdef", "ws://127.0.0.1:9741", { home });
 unregisterLogicalPeerSession("claude", "abcdef", home);
 expect(isKnownLogicalPeerAlive("abcdef", "http://127.0.0.1:9741", home)).toBe(false);
 expect(listLiveLogicalPeerSessions("claude", home)).toEqual([]);
});
test("registry rejects traversal identities", () => {
 const home = mkdtempSync(join(tmpdir(), "wire-path-"));
 expect(() => registerLogicalPeerSession("../outside", "abcdef", "ws://127.0.0.1:9741", { home })).toThrow();
});
