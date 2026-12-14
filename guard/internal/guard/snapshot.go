package guard

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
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
	manifest := make(map[string]FileDigest)
	baseline := NewIntegrityBaseline()

	homeDir, _ := os.UserHomeDir()
	isHomeRoot := homeDir != "" && filepath.Clean(workspaceRoot) == filepath.Clean(homeDir)

	type snapItem struct {
		absPath  string
		relPath  string
		size     int64
		execBit  bool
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
			items = append(items, snapItem{
				absPath: p,
				relPath: filepath.ToSlash(rel),
				size:    finfo.Size(),
				execBit: finfo.Mode()&0o111 != 0,
			})
			return nil
		})
		if err != nil {
			return WorkspaceSnapshot{}, err
		}
	}

	if len(items) > 0 {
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
				for it := range jobs {
					isTest := IsTestPath(it.relPath)
					var digest string
					var execBit bool
					var err error
					var cases, asserts, skips int
					if it.size <= maxFullHashBytes && isTest {
						raw, rErr := os.ReadFile(it.absPath)
						if rErr != nil {
							continue
						}
						sum := sha256.Sum256(raw)
						digest = hex.EncodeToString(sum[:])
						execBit = it.execBit
						cases, asserts, skips = analyzeTestBytes(raw)
					} else {
						digest, execBit, err = FastFileDigest(it.absPath, it.size)
						if err != nil {
							continue
						}
						if isTest {
							cases, asserts, skips = analyzeTestBytes(nil)
						}
					}
					size := it.size
					mu.Lock()
					manifest[it.relPath] = FileDigest{SHA256: digest, Size: size, Executable: execBit}
					if isTest {
						baseline.TestFileHashes[it.relPath] = digest
						baseline.TestCaseCounts[it.relPath] = cases
						baseline.AssertionCounts[it.relPath] = asserts
						baseline.SkipMarkerCounts[it.relPath] = skips
					}
					mu.Unlock()
				}
			}()
		}
		wg.Wait()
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
	for _, k := range keys {
		d := manifest[k]
		_, _ = fmt.Fprintf(h, "%s:%s:%d\n", k, d.SHA256, d.Size)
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
