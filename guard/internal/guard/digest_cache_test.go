package guard

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSnapshotDigestCacheReusesUnchangedFiles(t *testing.T) {
	resetSnapshotDigestCacheForTest()
	snapshotDigestCachePathOverride = filepath.Join(t.TempDir(), "cache.json")
	defer func() { snapshotDigestCachePathOverride = ""; resetSnapshotDigestCacheForTest() }()

	ws := t.TempDir()
	file := filepath.Join(ws, "notes.test.ts")
	if err := os.WriteFile(file, []byte("test('a', () => { expect(1).toBe(1) })\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	first, err := CaptureWorkspaceSnapshot(ws, nil)
	if err != nil {
		t.Fatal(err)
	}
	if first.Integrity.TestCaseCounts["notes.test.ts"] != 1 {
		t.Fatalf("expected 1 test case, got %d", first.Integrity.TestCaseCounts["notes.test.ts"])
	}
	second, err := CaptureWorkspaceSnapshot(ws, nil)
	if err != nil {
		t.Fatal(err)
	}
	if first.SnapshotHash != second.SnapshotHash {
		t.Fatalf("hash drift: %s vs %s", first.SnapshotHash, second.SnapshotHash)
	}

	// Content change must invalidate the memo even after mtime is restored to
	// the previous value (same-size rewrite): the ctime stamp still differs.
	info, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	orig := info.ModTime()
	if err := os.WriteFile(file, []byte("test('b', () => { expect(2).toBe(2) })\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(file, orig, orig.Add(2*time.Second))
	third, err := CaptureWorkspaceSnapshot(ws, nil)
	if err != nil {
		t.Fatal(err)
	}
	if third.SnapshotHash == first.SnapshotHash {
		t.Fatal("changed file was not hashed anew")
	}
	if third.Integrity.TestCaseCounts["notes.test.ts"] != 1 {
		t.Fatalf("expected 1 test case after rewrite, got %d", third.Integrity.TestCaseCounts["notes.test.ts"])
	}
}

func TestSnapshotDigestCachePreservesHashAcrossProcessStates(t *testing.T) {
	resetSnapshotDigestCacheForTest()
	snapshotDigestCachePathOverride = filepath.Join(t.TempDir(), "cache.json")
	defer func() { snapshotDigestCachePathOverride = ""; resetSnapshotDigestCacheForTest() }()
	ws := t.TempDir()
	if err := os.WriteFile(filepath.Join(ws, "a.go"), []byte("package a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	first, err := CaptureWorkspaceSnapshot(ws, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a fresh process by dropping in-memory state but keeping the
	// persisted cache file from the first run.
	resetSnapshotDigestCacheForTest()
	second, err := CaptureWorkspaceSnapshot(ws, nil)
	if err != nil {
		t.Fatal(err)
	}
	if first.SnapshotHash != second.SnapshotHash {
		t.Fatalf("hash drift across cache reload: %s vs %s", first.SnapshotHash, second.SnapshotHash)
	}
	if _, err := os.Stat(snapshotDigestCachePathOverride); err != nil {
		t.Fatalf("cache file not persisted: %v", err)
	}
}

func TestToolTargetSafetyBlocksDigestCacheTampering(t *testing.T) {
	dir := t.TempDir()
	snapshotDigestCachePathOverride = filepath.Join(dir, "snapshot-digest-cache.json")
	defer func() { snapshotDigestCachePathOverride = "" }()
	if v := CheckToolTargetSafety("Write", map[string]any{"file_path": snapshotDigestCachePathOverride}, "", nil); v == nil || v.Kind != "guard_store_write_attempt" {
		t.Fatalf("expected guard_store_write_attempt, got %+v", v)
	}
	// Reads and unrelated paths must remain allowed.
	if v := CheckToolTargetSafety("Read", map[string]any{"file_path": snapshotDigestCachePathOverride}, "", nil); v != nil {
		t.Fatalf("read should not be blocked: %+v", v)
	}
	if v := CheckToolTargetSafety("Write", map[string]any{"file_path": filepath.Join(dir, "other.txt")}, "", nil); v != nil {
		t.Fatalf("unrelated write should not be blocked: %+v", v)
	}
}
