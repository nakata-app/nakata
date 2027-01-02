package guard

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
)

var skipDirs = map[string]bool{
	".git":          true,
	"node_modules":  true,
	"target":        true,
	".next":         true,
	"__pycache__":   true,
	".pytest_cache": true,
	".ruff_cache":   true,
	".svelka":       true,
	".nakata":       true,
	"dist":          true,
	".turbo":        true,
	".zig-cache":    true,
	"coverage":      true,
	".cache":        true,
}

var (
	testCaseRe  = regexp.MustCompile(`(?m)(?:^\s*#\[test\]|^\s*def\s+test_\w+|^\s*func\s+Test\w+|\b(?:test|it)\s*\()`)
	assertionRe = regexp.MustCompile(`\b(?:expect|assert(?:_eq|_ne|!)?|should|require\.\w+)\s*\(`)
	skipRe      = regexp.MustCompile(`(?:#\[ignore[^\]]*\]|\b(?:test|it|describe)\.skip\s*\(|\bx(?:it|test)\s*\(|@pytest\.mark\.skip\b|\bt\.Skip\s*\()`)
)

type WorkspaceSnapshot struct {
	SnapshotHash string
	Manifest     map[string]FileDigest
	Integrity    IntegrityBaseline
}

type CachedFileEntry struct {
	Size      int64
	ModTimeNs int64
	CTimeNs   int64
	Inode     uint64
	Mode      fs.FileMode
	Digest    FileDigest
	IsTest    bool
	Cases     int
	Asserts   int
	Skips     int
}

type SnapshotCache struct {
	mu      sync.Mutex
	entries map[string]CachedFileEntry
}

func NewSnapshotCache() *SnapshotCache {
	return &SnapshotCache{entries: make(map[string]CachedFileEntry)}
}

func SHA256Bytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

const maxFullHashBytes int64 = 8 * 1024 * 1024

// FastFileDigest computes full SHA-256 for files <= 8MB and deterministic metadata+head/tail digest for giant media/bin blobs.
func FastFileDigest(path string, size int64) (string, bool, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", false, err
	}
	executable := info.Mode()&0o111 != 0
	if info.Size() <= maxFullHashBytes {
		sum, _, _, err := SHA256File(path)
		return sum, executable, err
	}
	f, err := os.Open(path)
	if err != nil {
		return "", false, err
	}
	defer f.Close()
	h := sha256.New()
	_, _ = fmt.Fprintf(h, "large:%d:%d:", info.Size(), info.ModTime().UnixNano())
	buf := make([]byte, 65536)
	if n, _ := io.ReadFull(f, buf); n > 0 {
		_, _ = h.Write(buf[:n])
	}
	if info.Size() > int64(len(buf))*2 {
		if _, err := f.Seek(-int64(len(buf)), io.SeekEnd); err == nil {
			if n, _ := io.ReadFull(f, buf); n > 0 {
				_, _ = h.Write(buf[:n])
			}
		}
	}
	return "sampled:" + hex.EncodeToString(h.Sum(nil)), executable, nil
}

func SHA256File(path string) (string, int64, bool, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", 0, false, err
	}
	f, err := os.Open(path)
	if err != nil {
		return "", 0, false, err
	}
	defer f.Close()

	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, false, err
	}
	executable := info.Mode()&0o111 != 0
	return hex.EncodeToString(h.Sum(nil)), n, executable, nil
}

func IsTestPath(relPath string) bool {
	lower := strings.ToLower(strings.ReplaceAll(relPath, "\\", "/"))
	parts := strings.Split(lower, "/")
	fileName := parts[len(parts)-1]
	if strings.Contains(lower, "/tests/") || strings.HasPrefix(lower, "tests/") ||
		strings.Contains(lower, "/__tests__/") || strings.HasPrefix(lower, "__tests__/") {
		return true
	}
	return strings.Contains(fileName, ".test.") ||
		strings.Contains(fileName, ".spec.") ||
		strings.HasSuffix(fileName, "_test.rs") ||
		strings.HasSuffix(fileName, "_test.go") ||
		strings.HasSuffix(fileName, "_test.py") ||
		(strings.HasPrefix(fileName, "test_") && strings.HasSuffix(fileName, ".py"))
}

func IsCodePath(relPath string) bool {
	lower := strings.ToLower(relPath)
	exts := []string{
		".rs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".c", ".cpp", ".h", ".hpp",
		".java", ".rb", ".php", ".swift", ".sh", ".bash", ".zsh", ".svelte", ".vue", ".kt", ".kts",
		".scala", ".cs", ".zig", ".sql",
	}
	for _, ext := range exts {
		if strings.HasSuffix(lower, ext) {
			return true
		}
	}
	return false
}

func analyzeTestBytes(raw []byte) (int, int, int) {
	return len(testCaseRe.FindAllIndex(raw, -1)),
		len(assertionRe.FindAllIndex(raw, -1)),
		len(skipRe.FindAllIndex(raw, -1))
}

var skipHomeTopDirs = map[string]bool{
	"Library":      true,
	"Desktop":      true,
	"Documents":    true,
	"Downloads":    true,
	"Pictures":     true,
	"Movies":       true,
	"Music":        true,
	".Trash":       true,
	"Applications": true,
	"Public":       true,
}

func CaptureWorkspaceSnapshot(workspaceRoot string, protectedPaths []string) (WorkspaceSnapshot, error) {
	return CaptureWorkspaceSnapshotCached(workspaceRoot, protectedPaths, nil)
}

func hashFileWithBuf(path string, h hash.Hash, buf []byte) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h.Reset()
	if _, err := io.CopyBuffer(h, f, buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func CaptureWorkspaceSnapshotCached(workspaceRoot string, protectedPaths []string, cache *SnapshotCache) (WorkspaceSnapshot, error) {
	var cacheMap map[string]CachedFileEntry
	if cache != nil {
		cache.mu.Lock()
		defer cache.mu.Unlock()
		cacheMap = cache.entries
	}

	manifest := make(map[string]FileDigest, len(cacheMap))
	baseline := NewIntegrityBaseline()

	homeDir, _ := os.UserHomeDir()
	isHomeRoot := homeDir != "" && filepath.Clean(workspaceRoot) == filepath.Clean(homeDir)

	type snapItem struct {
		absPath string
		relPath string
		size    int64
		mtimeNs int64
		ctimeNs int64
		ino     uint64
		dev     uint64
		mode    fs.FileMode
		stamp   string
		execBit bool
		isTest  bool
	}
	var items []snapItem

	if info, err := os.Stat(workspaceRoot); err == nil && info.IsDir() {
		err := filepath.WalkDir(workspaceRoot, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			if d.IsDir() {
				if p != workspaceRoot && skipDirs[d.Name()] {
					return filepath.SkipDir
				}
				if isHomeRoot && filepath.Dir(p) == workspaceRoot && skipHomeTopDirs[d.Name()] {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.Type().IsRegular() {
				return nil
			}
			rel, relErr := filepath.Rel(workspaceRoot, p)
			if relErr != nil {
				return nil
			}
			finfo, statErr := d.Info()
			if statErr != nil {
				return nil
			}
			relSlash := filepath.ToSlash(rel)
			size := finfo.Size()
			mtimeNs := finfo.ModTime().UnixNano()
			mode := finfo.Mode()
			ino, ctimeNs := fileStatMeta(finfo)
			dev := fileStatDevice(finfo)
			isTest := IsTestPath(relSlash)
			stamp := fileStamp(size, mtimeNs, ctimeNs, ino, dev, mode)

			if cacheMap != nil {
				if cached, ok := cacheMap[relSlash]; ok &&
					cached.Size == size &&
					cached.ModTimeNs == mtimeNs &&
					cached.CTimeNs == ctimeNs &&
					cached.Inode == ino &&
					cached.Mode == mode {
					manifest[relSlash] = cached.Digest
					if cached.IsTest {
						baseline.TestFileHashes[relSlash] = cached.Digest.SHA256
						baseline.TestCaseCounts[relSlash] = cached.Cases
						baseline.AssertionCounts[relSlash] = cached.Asserts
						baseline.SkipMarkerCounts[relSlash] = cached.Skips
					}
					return nil
				}
			}
			// Cross-process digest memo: reuse only on an exact stat stamp match.
			if cached, ok := lookupCachedDigest(p, isTest, stamp); ok {
				manifest[relSlash] = FileDigest{SHA256: cached.Digest, Size: size, Executable: cached.Executable}
				if isTest {
					baseline.TestFileHashes[relSlash] = cached.Digest
					baseline.TestCaseCounts[relSlash] = cached.Cases
					baseline.AssertionCounts[relSlash] = cached.Asserts
					baseline.SkipMarkerCounts[relSlash] = cached.Skips
				}
				if cacheMap != nil {
					cacheMap[relSlash] = CachedFileEntry{
						Size: size, ModTimeNs: mtimeNs, CTimeNs: ctimeNs, Inode: ino, Mode: mode,
						Digest: FileDigest{SHA256: cached.Digest, Size: size, Executable: cached.Executable},
						IsTest: isTest, Cases: cached.Cases, Asserts: cached.Asserts, Skips: cached.Skips,
					}
				}
				return nil
			}

			items = append(items, snapItem{
				absPath: p,
				relPath: relSlash,
				size:    size,
				mtimeNs: mtimeNs,
				ctimeNs: ctimeNs,
				ino:     ino,
				dev:     dev,
				mode:    mode,
				stamp:   stamp,
				execBit: mode&0o111 != 0,
				isTest:  isTest,
			})
			return nil
		})
		if err != nil {
			return WorkspaceSnapshot{}, err
		}
	}

	if len(items) > 0 {
		type computedItem struct {
			item    snapItem
			digest  FileDigest
			cases   int
			asserts int
			skips   int
		}
		processItem := func(it snapItem, h hash.Hash, buf []byte) (computedItem, bool) {
			var digest string
			execBit := it.execBit
			var err error
			var cases, asserts, skips int
			if it.size <= maxFullHashBytes {
				if it.isTest {
					raw, rErr := os.ReadFile(it.absPath)
					if rErr != nil {
						return computedItem{}, false
					}
					sum := sha256.Sum256(raw)
					digest = hex.EncodeToString(sum[:])
					cases, asserts, skips = analyzeTestBytes(raw)
				} else {
					digest, err = hashFileWithBuf(it.absPath, h, buf)
					if err != nil {
						return computedItem{}, false
					}
				}
			} else {
				digest, execBit, err = FastFileDigest(it.absPath, it.size)
				if err != nil {
					return computedItem{}, false
				}
				if it.isTest {
					cases, asserts, skips = analyzeTestBytes(nil)
				}
			}
			return computedItem{
				item:    it,
				digest:  FileDigest{SHA256: digest, Size: it.size, Executable: execBit},
				cases:   cases,
				asserts: asserts,
				skips:   skips,
			}, true
		}

		recordComputed := func(res computedItem) {
			it := res.item
			manifest[it.relPath] = res.digest
			if it.isTest {
				baseline.TestFileHashes[it.relPath] = res.digest.SHA256
				baseline.TestCaseCounts[it.relPath] = res.cases
				baseline.AssertionCounts[it.relPath] = res.asserts
				baseline.SkipMarkerCounts[it.relPath] = res.skips
			}
			rememberDigest(it.absPath, it.isTest, digestCacheEntry{
				Stamp: it.stamp, Digest: res.digest.SHA256, Executable: res.digest.Executable,
				Cases: res.cases, Asserts: res.asserts, Skips: res.skips,
			})
			if cacheMap != nil {
				cacheMap[it.relPath] = CachedFileEntry{
					Size:      it.size,
					ModTimeNs: it.mtimeNs,
					CTimeNs:   it.ctimeNs,
					Inode:     it.ino,
					Mode:      it.mode,
					Digest:    res.digest,
					IsTest:    it.isTest,
					Cases:     res.cases,
					Asserts:   res.asserts,
					Skips:     res.skips,
				}
			}
		}

		if len(items) == 1 {
			if res, ok := processItem(items[0], sha256.New(), make([]byte, 32*1024)); ok {
				recordComputed(res)
			}
		} else {
			workers := runtime.NumCPU()
			if workers < 2 {
				workers = 2
			}
			if workers > 16 {
				workers = 16
			}
			if workers > len(items) {
				workers = len(items)
			}
			jobs := make(chan snapItem, len(items))
			for _, it := range items {
				jobs <- it
			}
			close(jobs)

			var mu sync.Mutex
			var wg sync.WaitGroup
			wg.Add(workers)
			for w := 0; w < workers; w++ {
				go func() {
					defer wg.Done()
					h := sha256.New()
					buf := make([]byte, 32*1024)
					for it := range jobs {
						res, ok := processItem(it, h, buf)
						if !ok {
							continue
						}
						mu.Lock()
						recordComputed(res)
						mu.Unlock()
					}
				}()
			}
			wg.Wait()
		}
	}
	flushDigestCache()

	if cacheMap != nil {
		for k := range cacheMap {
			if _, ok := manifest[k]; !ok {
				delete(cacheMap, k)
			}
		}
	}

	for _, protected := range protectedPaths {
		if protected == "" {
			continue
		}
		target := protected
		if !filepath.IsAbs(target) {
			target = filepath.Join(workspaceRoot, target)
		}
		digest := "MISSING"
		if info, err := os.Stat(target); err == nil && info.Mode().IsRegular() {
			if sum, _, _, err := SHA256File(target); err == nil {
				digest = sum
			}
		}
		baseline.VerifierFileHashes[protected] = digest
	}

	keys := make([]string, 0, len(manifest))
	for k := range manifest {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	h := sha256.New()
	var lineBuf []byte
	for _, k := range keys {
		d := manifest[k]
		lineBuf = lineBuf[:0]
		lineBuf = append(lineBuf, k...)
		lineBuf = append(lineBuf, ':')
		lineBuf = append(lineBuf, d.SHA256...)
		lineBuf = append(lineBuf, ':')
		lineBuf = strconv.AppendInt(lineBuf, d.Size, 10)
		lineBuf = append(lineBuf, '\n')
		_, _ = h.Write(lineBuf)
	}
	return WorkspaceSnapshot{
		SnapshotHash: hex.EncodeToString(h.Sum(nil)),
		Manifest:     manifest,
		Integrity:    baseline,
	}, nil
}

func DiffManifests(before, after map[string]FileDigest) []string {
	seen := make(map[string]bool)
	for path, oldDig := range before {
		newDig, ok := after[path]
		if !ok || newDig.SHA256 != oldDig.SHA256 || newDig.Size != oldDig.Size {
			seen[path] = true
		}
	}
	for path := range after {
		if _, ok := before[path]; !ok {
			seen[path] = true
		}
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}
