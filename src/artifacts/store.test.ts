import { expect, test } from "bun:test";
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifactsDir, listArtifacts, loadArtifactMeta, readArtifactBody, saveArtifact } from "./store.ts";

test("artifact IDs cannot traverse into other files", () => {
  expect(loadArtifactMeta("../../settings")).toBeNull();
  expect(readArtifactBody("../outside")).toBeNull();
});

test("tampered metadata cannot redirect artifact reads outside its directory", () => {
  const saved = saveArtifact({ title: "security-test", body: "safe content" });
  const sidecar = join(artifactsDir(), `${saved.id}.json`);
  const original = readFileSync(sidecar, "utf8");
  try {
    writeFileSync(sidecar, JSON.stringify({ ...saved, path: "/etc/hosts" }));
    expect(loadArtifactMeta(saved.id)).toBeNull();
    expect(readArtifactBody(saved.id)).toBeNull();
    expect(listArtifacts(100).some((entry) => entry.id === saved.id)).toBe(false);
  } finally {
    writeFileSync(sidecar, original);
    unlinkSync(sidecar);
    unlinkSync(saved.path);
  }
});

test("untampered artifact remains readable", () => {
  const saved = saveArtifact({ title: "valid-test", body: "valid content" });
  try {
    expect(loadArtifactMeta(saved.id)?.id).toBe(saved.id);
    expect(readArtifactBody(saved.id)).toContain("valid content");
  } finally {
    unlinkSync(join(artifactsDir(), `${saved.id}.json`));
    unlinkSync(saved.path);
  }
});

test("symlinked artifact metadata cannot redirect reads", () => {
  const saved = saveArtifact({ title: "sidecar-test", body: "safe" });
  const sidecar = join(artifactsDir(), `${saved.id}.json`);
  try {
    unlinkSync(sidecar);
    symlinkSync("/etc/hosts", sidecar);
    expect(loadArtifactMeta(saved.id)).toBeNull();
  } finally {
    unlinkSync(sidecar);
    unlinkSync(saved.path);
  }
});
