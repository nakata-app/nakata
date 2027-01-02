package guard

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
)

// Cross-process snapshot digest memo. CaptureWorkspaceSnapshotCached already
// keeps an in-process SnapshotCache, but the first snapshot of every CLI run
// re-hashes the whole workspace. Persist digests keyed by absolute path and a
// full stat stamp (size, mtime, ctime, inode, device, mode) so unchanged files
// are skipped across process starts; any write, rename, chmod or metadata touch
// changes the stamp and forces a fresh hash. The cache file is owner-private
// (0600, current-user owned, regular file, not a symlink).

const snapshotDigestCacheVersion = 1

type digestCacheEntry struct {
	Stamp      string `json:"stamp"`
	Digest     string `json:"digest"`
	Executable bool   `json:"executable"`
	Cases      int    `json:"cases,omitempty"`
	Asserts    int    `json:"asserts,omitempty"`
	Skips      int    `json:"skips,omitempty"`
}

type digestCacheFile struct {
	Version int                         `json:"version"`
	Entries map[string]digestCacheEntry `json:"entries"`
}

type snapshotDigestCacheState struct {
	mu      sync.Mutex
	loaded  bool
	path    string
	entries map[string]digestCacheEntry
	dirty   bool
}

var snapshotDigests = &snapshotDigestCacheState{}

// Test hook: override the cache file location ("" = default user cache path).
var snapshotDigestCachePathOverride string

func resetSnapshotDigestCacheForTest() {
	snapshotDigests = &snapshotDigestCacheState{}
}

func fileStamp(size int64, mtimeNs, ctimeNs int64, ino, dev uint64, mode fs.FileMode) string {
	return fmt.Sprintf("%d:%d:%d:%d:%d:%d", size, mtimeNs, ctimeNs, ino, dev, uint32(mode))
}

func fallbackStatStamp(info os.FileInfo) string {
	return fmt.Sprintf("%d:%d:%d", info.Size(), info.ModTime().UnixNano(), uint32(info.Mode()))
}

func snapshotDigestCachePath() string {
	if snapshotDigestCachePathOverride != "" {
		return snapshotDigestCachePathOverride
	}
	base, err := os.UserCacheDir()
	if err != nil || base == "" {
		return ""
	}
	return filepath.Join(base, "nakata-execution-guard", "snapshot-digest-cache.json")
}

func (c *snapshotDigestCacheState) ensureLoaded() {
	if c.loaded {
		return
	}
	c.loaded = true
	c.entries = make(map[string]digestCacheEntry)
	p := snapshotDigestCachePath()
	if p == "" {
		return
	}
	c.path = p
	fi, err := os.Lstat(p)
	if err != nil || !fi.Mode().IsRegular() || !ownedByCurrentUser(fi) || fi.Mode().Perm()&0o077 != 0 {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return
	}
	var cf digestCacheFile
	if json.Unmarshal(raw, &cf) != nil || cf.Version != snapshotDigestCacheVersion || cf.Entries == nil {
		return
	}
	c.entries = cf.Entries
}

func digestCacheKey(absPath string, isTest bool) string {
	if isTest {
		return absPath + "\x00test"
	}
	return absPath + "\x00other"
}

func lookupCachedDigest(absPath string, isTest bool, stamp string) (digestCacheEntry, bool) {
	c := snapshotDigests
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ensureLoaded()
	e, ok := c.entries[digestCacheKey(absPath, isTest)]
	if !ok || stamp == "" || e.Stamp != stamp {
		return digestCacheEntry{}, false
	}
	return e, true
}

func rememberDigest(absPath string, isTest bool, e digestCacheEntry) {
	c := snapshotDigests
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ensureLoaded()
	key := digestCacheKey(absPath, isTest)
	if prev, ok := c.entries[key]; ok && prev == e {
		return
	}
	if c.path == "" || e.Stamp == "" {
		return
	}
	c.entries[key] = e
	c.dirty = true
}

func flushDigestCache() {
	c := snapshotDigests
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.loaded || !c.dirty || c.path == "" {
		return
	}
	c.dirty = false
	if len(c.entries) > 100000 {
		return
	}
	raw, err := json.Marshal(digestCacheFile{Version: snapshotDigestCacheVersion, Entries: c.entries})
	if err != nil {
		return
	}
	dir := filepath.Dir(c.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	tmp, err := os.CreateTemp(dir, ".snapshot-digest-*")
	if err != nil {
		return
	}
	tmpName := tmp.Name()
	_, werr := tmp.Write(raw)
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		_ = os.Remove(tmpName)
		return
	}
	if err := os.Rename(tmpName, c.path); err != nil {
		_ = os.Remove(tmpName)
	}
}
