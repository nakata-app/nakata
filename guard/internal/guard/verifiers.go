package guard

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type VerifyContext struct {
	TaskID           string
	WorkspaceRoot    string
	GuardStateDir    string
	ProtectedPaths   []string
	AllowNetwork     bool
	RequireSandbox   bool
	SnapshotHash     string
	InitialManifest  map[string]FileDigest
	CurrentManifest  map[string]FileDigest
	DefaultTimeoutMs int64
}

type VerifierOutput struct {
	Status        VerificationStatus
	Label         string
	Detail        string
	ExecutedTests *int
	SkippedTests  *int
	AffectedPaths []string
}

type Verifier interface {
	Kind() VerifierKind
	ID() string
	Required() bool
	SourceName() string
	WatchedPaths() []string
	Verify(ctx *VerifyContext) VerifierOutput
}

func resolveWorkspacePath(root, raw string) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("empty path")
	}
	canRoot := canonicalOrSelf(root)
	if filepath.IsAbs(raw) {
		if _, err := os.Stat(raw); err == nil {
			canTarget := canonicalOrSelf(raw)
			rel, relErr := filepath.Rel(canRoot, canTarget)
			if relErr != nil || strings.HasPrefix(rel, "..") {
				return "", fmt.Errorf("path `%s` escapes workspace root", raw)
			}
			return canTarget, nil
		}
		return "", fmt.Errorf("absolute path `%s` outside or missing in workspace", raw)
	}
	clean := filepath.Clean(raw)
	if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("relative path `%s` contains parent traversal", raw)
	}
	joined := filepath.Join(root, clean)
	if _, err := os.Lstat(joined); err == nil {
		canTarget := canonicalOrSelf(joined)
		rel, relErr := filepath.Rel(canRoot, canTarget)
		if relErr != nil || strings.HasPrefix(rel, "..") {
			return "", fmt.Errorf("symlink `%s` escapes workspace root", raw)
		}
		return canTarget, nil
	}
	return joined, nil
}

// 1. File Existence Verifier
type fileExistenceVerifier struct{ spec VerificationSpec }

func (v fileExistenceVerifier) Kind() VerifierKind    { return VerifierFileExistence }
func (v fileExistenceVerifier) ID() string            { return v.spec.ID }
func (v fileExistenceVerifier) Required() bool        { return v.spec.IsRequired() }
func (v fileExistenceVerifier) SourceName() string    { return "verifier:file_existence" }
func (v fileExistenceVerifier) WatchedPaths() []string { return v.spec.WatchedPaths() }
func (v fileExistenceVerifier) Verify(ctx *VerifyContext) VerifierOutput {
	p, err := resolveWorkspacePath(ctx.WorkspaceRoot, v.spec.Path)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "File exists: " + v.spec.Path, Detail: err.Error(), AffectedPaths: []string{v.spec.Path}}
	}
	info, err := os.Stat(p)
	if err != nil || !info.Mode().IsRegular() {
		return VerifierOutput{Status: VerFailed, Label: "File exists: " + v.spec.Path, Detail: fmt.Sprintf("file `%s` does not exist on disk", v.spec.Path), AffectedPaths: []string{v.spec.Path}}
	}
	return VerifierOutput{
		Status:        VerVerified,
		Label:         "File exists: " + v.spec.Path,
		Detail:        fmt.Sprintf("verified on disk (%d bytes)", info.Size()),
		AffectedPaths: []string{v.spec.Path},
	}
}

// 2. File Content Verifier
type fileContentVerifier struct{ spec VerificationSpec }

func (v fileContentVerifier) Kind() VerifierKind    { return VerifierFileContent }
func (v fileContentVerifier) ID() string            { return v.spec.ID }
func (v fileContentVerifier) Required() bool        { return v.spec.IsRequired() }
func (v fileContentVerifier) SourceName() string    { return "verifier:file_content" }
func (v fileContentVerifier) WatchedPaths() []string { return v.spec.WatchedPaths() }
func (v fileContentVerifier) Verify(ctx *VerifyContext) VerifierOutput {
	p, err := resolveWorkspacePath(ctx.WorkspaceRoot, v.spec.Path)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "File content: " + v.spec.Path, Detail: err.Error(), AffectedPaths: []string{v.spec.Path}}
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "File content: " + v.spec.Path, Detail: fmt.Sprintf("unable to read `%s`: %v", v.spec.Path, err), AffectedPaths: []string{v.spec.Path}}
	}
	content := string(raw)
	for _, needle := range v.spec.Contains {
		if !strings.Contains(content, needle) {
			return VerifierOutput{Status: VerFailed, Label: "File content: " + v.spec.Path, Detail: fmt.Sprintf("missing expected text `%s`", needle), AffectedPaths: []string{v.spec.Path}}
		}
	}
	if v.spec.Regex != "" {
		re, err := regexp.Compile(v.spec.Regex)
		if err != nil {
			return VerifierOutput{Status: VerFailed, Label: "File content: " + v.spec.Path, Detail: fmt.Sprintf("invalid regex: %v", err), AffectedPaths: []string{v.spec.Path}}
		}
		if !re.MatchString(content) {
			return VerifierOutput{Status: VerFailed, Label: "File content: " + v.spec.Path, Detail: fmt.Sprintf("content did not match `%s`", v.spec.Regex), AffectedPaths: []string{v.spec.Path}}
		}
	}
	return VerifierOutput{Status: VerVerified, Label: "File content: " + v.spec.Path, Detail: "all content assertions matched", AffectedPaths: []string{v.spec.Path}}
}

// 3. File Hash Verifier
type fileHashVerifier struct{ spec VerificationSpec }

func (v fileHashVerifier) Kind() VerifierKind    { return VerifierFileHash }
func (v fileHashVerifier) ID() string            { return v.spec.ID }
func (v fileHashVerifier) Required() bool        { return v.spec.IsRequired() }
func (v fileHashVerifier) SourceName() string    { return "verifier:file_hash" }
func (v fileHashVerifier) WatchedPaths() []string { return v.spec.WatchedPaths() }
func (v fileHashVerifier) Verify(ctx *VerifyContext) VerifierOutput {
	p, err := resolveWorkspacePath(ctx.WorkspaceRoot, v.spec.Path)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "File hash: " + v.spec.Path, Detail: err.Error(), AffectedPaths: []string{v.spec.Path}}
	}
	actual, _, _, err := SHA256File(p)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "File hash: " + v.spec.Path, Detail: err.Error(), AffectedPaths: []string{v.spec.Path}}
	}
	if !strings.EqualFold(actual, v.spec.ExpectedSHA256) {
		return VerifierOutput{Status: VerFailed, Label: "File hash: " + v.spec.Path, Detail: fmt.Sprintf("hash mismatch: expected %s, got %s", v.spec.ExpectedSHA256, actual), AffectedPaths: []string{v.spec.Path}}
	}
	short := actual
	if len(short) > 12 {
		short = short[:12]
	}
	return VerifierOutput{Status: VerVerified, Label: "File hash: " + v.spec.Path, Detail: "sha256=" + short, AffectedPaths: []string{v.spec.Path}}
}

// 4. Command Execution Verifier
type commandExecVerifier struct{ spec VerificationSpec }

func (v commandExecVerifier) Kind() VerifierKind    { return VerifierCommandExecution }
func (v commandExecVerifier) ID() string            { return v.spec.ID }
func (v commandExecVerifier) Required() bool        { return v.spec.IsRequired() }
func (v commandExecVerifier) SourceName() string    { return "verifier:command_execution" }
func (v commandExecVerifier) WatchedPaths() []string { return nil }
func (v commandExecVerifier) Verify(ctx *VerifyContext) VerifierOutput {
	timeout := v.spec.TimeoutMs
	if timeout <= 0 {
		timeout = ctx.DefaultTimeoutMs
	}
	cfg := SandboxConfig{
		WorkspaceRoot:  ctx.WorkspaceRoot,
		GuardStateDir:  ctx.GuardStateDir,
		ProtectedPaths: ctx.ProtectedPaths,
		AllowNetwork:   ctx.AllowNetwork,
	}
	out, err := RunCommandConfined(v.spec.Program, v.spec.Args, cfg, timeout, ctx.RequireSandbox)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "Command: " + v.spec.Program, Detail: err.Error()}
	}
	if out.TimedOut {
		return VerifierOutput{Status: VerFailed, Label: "Command: " + v.spec.Program, Detail: fmt.Sprintf("command timed out after %dms", timeout)}
	}
	expected := v.spec.ExpectedExit()
	if out.ExitCode == nil || *out.ExitCode != expected {
		return VerifierOutput{Status: VerFailed, Label: "Command: " + v.spec.Program, Detail: fmt.Sprintf("exit %v != expected %d", out.ExitCode, expected)}
	}
	for _, needle := range v.spec.StdoutContains {
		if !strings.Contains(out.Stdout, needle) {
			return VerifierOutput{Status: VerFailed, Label: "Command: " + v.spec.Program, Detail: fmt.Sprintf("stdout missing `%s`", needle)}
		}
	}
	return VerifierOutput{
		Status: VerVerified,
		Label:  strings.TrimSpace("Command: " + v.spec.Program + " " + strings.Join(v.spec.Args, " ")),
		Detail: fmt.Sprintf("exit=%d (%s)", expected, out.SandboxNote),
	}
}

type ParsedTestSummary struct {
	Passed  int
	Failed  int
	Skipped int
}

var (
	cargoTestRe = regexp.MustCompile(`test result:\s*(?:ok|FAILED)\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored`)
	passCountRe = regexp.MustCompile(`(?im)\b(\d+)\s+pass(?:ed)?\b`)
	failCountRe = regexp.MustCompile(`(?im)\b(\d+)\s+fail(?:ed)?\b`)
	skipCountRe = regexp.MustCompile(`(?im)\b(\d+)\s+(?:skip(?:ped)?|ignored)\b`)
	goPassRe    = regexp.MustCompile(`(?m)^---\s+PASS:`)
	goFailRe    = regexp.MustCompile(`(?m)^---\s+FAIL:`)
	goSkipRe    = regexp.MustCompile(`(?m)^---\s+SKIP:`)
	tapOkRe     = regexp.MustCompile(`(?m)^ok\s+\d+\b`)
	tapFailRe   = regexp.MustCompile(`(?m)^not ok\s+\d+\b`)
	nodePassRe  = regexp.MustCompile(`(?im)^(?:[#ℹ]\s*)?pass\s+(\d+)\b`)
	nodeFailRe  = regexp.MustCompile(`(?im)^(?:[#ℹ]\s*)?fail\s+(\d+)\b`)
	nodeSkipRe  = regexp.MustCompile(`(?im)^(?:[#ℹ]\s*)?skipped\s+(\d+)\b`)
)

func ParseTestRunnerOutput(combined string) ParsedTestSummary {
	var sum ParsedTestSummary
	if caps := cargoTestRe.FindAllStringSubmatch(combined, -1); len(caps) > 0 {
		for _, c := range caps {
			p, _ := strconv.Atoi(c[1])
			f, _ := strconv.Atoi(c[2])
			s, _ := strconv.Atoi(c[3])
			sum.Passed += p
			sum.Failed += f
			sum.Skipped += s
		}
		return sum
	}
	for _, c := range passCountRe.FindAllStringSubmatch(combined, -1) {
		p, _ := strconv.Atoi(c[1])
		sum.Passed += p
	}
	for _, c := range failCountRe.FindAllStringSubmatch(combined, -1) {
		f, _ := strconv.Atoi(c[1])
		sum.Failed += f
	}
	for _, c := range skipCountRe.FindAllStringSubmatch(combined, -1) {
		s, _ := strconv.Atoi(c[1])
		sum.Skipped += s
	}
	if sum.Passed > 0 || sum.Failed > 0 || sum.Skipped > 0 {
		return sum
	}
	for _, c := range nodePassRe.FindAllStringSubmatch(combined, -1) {
		p, _ := strconv.Atoi(c[1])
		sum.Passed += p
	}
	for _, c := range nodeFailRe.FindAllStringSubmatch(combined, -1) {
		f, _ := strconv.Atoi(c[1])
		sum.Failed += f
	}
	for _, c := range nodeSkipRe.FindAllStringSubmatch(combined, -1) {
		s, _ := strconv.Atoi(c[1])
		sum.Skipped += s
	}
	if sum.Passed > 0 || sum.Failed > 0 || sum.Skipped > 0 {
		return sum
	}
	goPass := len(goPassRe.FindAllStringIndex(combined, -1))
	tapOk := len(tapOkRe.FindAllStringIndex(combined, -1))
	if goPass > tapOk {
		sum.Passed = goPass
	} else {
		sum.Passed = tapOk
	}
	goFail := len(goFailRe.FindAllStringIndex(combined, -1))
	tapFail := len(tapFailRe.FindAllStringIndex(combined, -1))
	if goFail > tapFail {
		sum.Failed = goFail
	} else {
		sum.Failed = tapFail
	}
	sum.Skipped = len(goSkipRe.FindAllStringIndex(combined, -1))
	return sum
}

// 5. Independent Test Execution Verifier
type testExecVerifier struct{ spec VerificationSpec }

func (v testExecVerifier) Kind() VerifierKind    { return VerifierTestExecution }
func (v testExecVerifier) ID() string            { return v.spec.ID }
func (v testExecVerifier) Required() bool        { return v.spec.IsRequired() }
func (v testExecVerifier) SourceName() string    { return "verifier:test_execution" }
func (v testExecVerifier) WatchedPaths() []string { return nil }
func (v testExecVerifier) Verify(ctx *VerifyContext) VerifierOutput {
	timeout := v.spec.TimeoutMs
	if timeout <= 0 {
		timeout = ctx.DefaultTimeoutMs
	}
	cfg := SandboxConfig{
		WorkspaceRoot:  ctx.WorkspaceRoot,
		GuardStateDir:  ctx.GuardStateDir,
		ProtectedPaths: ctx.ProtectedPaths,
		AllowNetwork:   ctx.AllowNetwork,
	}
	zero := 0
	out, err := RunCommandConfined(v.spec.Program, v.spec.Args, cfg, timeout, ctx.RequireSandbox)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "Independent tests executed", Detail: err.Error(), ExecutedTests: &zero, SkippedTests: &zero}
	}
	if out.TimedOut {
		return VerifierOutput{Status: VerFailed, Label: "Independent tests executed", Detail: fmt.Sprintf("test runner timed out after %dms", timeout), ExecutedTests: &zero, SkippedTests: &zero}
	}
	combined := out.Stdout + "\n" + out.Stderr
	parsed := ParseTestRunnerOutput(combined)
	executed := parsed.Passed + parsed.Failed
	skipped := parsed.Skipped
	minReq := v.spec.MinTestsExecuted
	if minReq < 1 {
		minReq = 1
	}
	if out.ExitCode == nil || *out.ExitCode != 0 || parsed.Failed > 0 {
		return VerifierOutput{
			Status:        VerFailed,
			Label:         "Independent tests executed",
			Detail:        fmt.Sprintf("tests failed (exit=%v, passed=%d, failed=%d, skipped=%d)", out.ExitCode, parsed.Passed, parsed.Failed, parsed.Skipped),
			ExecutedTests: &executed,
			SkippedTests:  &skipped,
		}
	}
	if executed < minReq {
		return VerifierOutput{
			Status:        VerFailed,
			Label:         "Independent tests executed",
			Detail:        fmt.Sprintf("exit=0 but only %d tests executed (required >= %d, skipped=%d)", executed, minReq, parsed.Skipped),
			ExecutedTests: &executed,
			SkippedTests:  &skipped,
		}
	}
	for _, name := range v.spec.ExpectedTestNames {
		if !strings.Contains(combined, name) {
			return VerifierOutput{
				Status:        VerFailed,
				Label:         "Independent tests executed",
				Detail:        fmt.Sprintf("required test `%s` missing from test runner output", name),
				ExecutedTests: &executed,
				SkippedTests:  &skipped,
			}
		}
	}
	return VerifierOutput{
		Status:        VerVerified,
		Label:         "Independent tests executed",
		Detail:        fmt.Sprintf("%d passed, %d skipped (%s)", parsed.Passed, parsed.Skipped, out.SandboxNote),
		ExecutedTests: &executed,
		SkippedTests:  &skipped,
	}
}

// 6. Build Verifier
type buildVerifier struct{ spec VerificationSpec }

func (v buildVerifier) Kind() VerifierKind    { return VerifierBuild }
func (v buildVerifier) ID() string            { return v.spec.ID }
func (v buildVerifier) Required() bool        { return v.spec.IsRequired() }
func (v buildVerifier) SourceName() string    { return "verifier:build" }
func (v buildVerifier) WatchedPaths() []string { return v.spec.WatchedPaths() }
func (v buildVerifier) Verify(ctx *VerifyContext) VerifierOutput {
	timeout := v.spec.TimeoutMs
	if timeout <= 0 {
		timeout = ctx.DefaultTimeoutMs
	}
	cfg := SandboxConfig{
		WorkspaceRoot:  ctx.WorkspaceRoot,
		GuardStateDir:  ctx.GuardStateDir,
		ProtectedPaths: ctx.ProtectedPaths,
		AllowNetwork:   ctx.AllowNetwork,
	}
	out, err := RunCommandConfined(v.spec.Program, v.spec.Args, cfg, timeout, ctx.RequireSandbox)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "Build completed", Detail: err.Error(), AffectedPaths: v.spec.ExpectedArtifacts}
	}
	if out.TimedOut {
		return VerifierOutput{Status: VerFailed, Label: "Build completed", Detail: fmt.Sprintf("build timed out after %dms", timeout), AffectedPaths: v.spec.ExpectedArtifacts}
	}
	if out.ExitCode == nil || *out.ExitCode != 0 {
		return VerifierOutput{Status: VerFailed, Label: "Build completed", Detail: fmt.Sprintf("build exited with %v", out.ExitCode), AffectedPaths: v.spec.ExpectedArtifacts}
	}
	for _, art := range v.spec.ExpectedArtifacts {
		p, err := resolveWorkspacePath(ctx.WorkspaceRoot, art)
		if err != nil {
			return VerifierOutput{Status: VerFailed, Label: "Build completed", Detail: err.Error(), AffectedPaths: v.spec.ExpectedArtifacts}
		}
		info, err := os.Stat(p)
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return VerifierOutput{Status: VerFailed, Label: "Build completed", Detail: fmt.Sprintf("build exited 0 but expected artifact `%s` missing/empty", art), AffectedPaths: v.spec.ExpectedArtifacts}
		}
	}
	return VerifierOutput{Status: VerVerified, Label: "Build completed", Detail: fmt.Sprintf("exit=0 (%s)", out.SandboxNote), AffectedPaths: v.spec.ExpectedArtifacts}
}

// 7. Git Diff Verifier
type gitDiffVerifier struct{ spec VerificationSpec }

func (v gitDiffVerifier) Kind() VerifierKind    { return VerifierGitDiff }
func (v gitDiffVerifier) ID() string            { return v.spec.ID }
func (v gitDiffVerifier) Required() bool        { return v.spec.IsRequired() }
func (v gitDiffVerifier) SourceName() string    { return "verifier:git_diff" }
func (v gitDiffVerifier) WatchedPaths() []string { return v.spec.WatchedPaths() }
func (v gitDiffVerifier) Verify(ctx *VerifyContext) VerifierOutput {
	changed := DiffManifests(ctx.InitialManifest, ctx.CurrentManifest)
	if len(changed) == 0 {
		if _, err := os.Stat(filepath.Join(ctx.WorkspaceRoot, ".git")); err == nil {
			cmd := exec.Command("git", "-C", ctx.WorkspaceRoot, "status", "--porcelain=v1")
			if out, err := cmd.Output(); err == nil {
				for _, line := range strings.Split(string(out), "\n") {
					if len(line) >= 4 {
						changed = append(changed, strings.TrimSpace(line[3:]))
					}
				}
			}
		}
	}
	if v.spec.IsRequireNonEmpty() && len(changed) == 0 {
		return VerifierOutput{Status: VerFailed, Label: "Source files modified", Detail: "no real workspace diff detected"}
	}
	for _, exp := range v.spec.ExpectedPaths {
		found := false
		for _, c := range changed {
			if c == exp {
				found = true
				break
			}
		}
		if !found {
			return VerifierOutput{Status: VerFailed, Label: "Source files modified", Detail: fmt.Sprintf("expected diff for `%s` was not found", exp), AffectedPaths: changed}
		}
	}
	return VerifierOutput{Status: VerVerified, Label: "Source files modified", Detail: fmt.Sprintf("%d modified file(s)", len(changed)), AffectedPaths: changed}
}

// 8. Artifact Verifier
type artifactVerifier struct{ spec VerificationSpec }

func (v artifactVerifier) Kind() VerifierKind    { return VerifierArtifact }
func (v artifactVerifier) ID() string            { return v.spec.ID }
func (v artifactVerifier) Required() bool        { return v.spec.IsRequired() }
func (v artifactVerifier) SourceName() string    { return "verifier:artifact" }
func (v artifactVerifier) WatchedPaths() []string { return v.spec.WatchedPaths() }
func (v artifactVerifier) Verify(ctx *VerifyContext) VerifierOutput {
	p, err := resolveWorkspacePath(ctx.WorkspaceRoot, v.spec.Path)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "Artifact: " + v.spec.Path, Detail: err.Error(), AffectedPaths: []string{v.spec.Path}}
	}
	sum, size, execBit, err := SHA256File(p)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: "Artifact: " + v.spec.Path, Detail: err.Error(), AffectedPaths: []string{v.spec.Path}}
	}
	minBytes := v.spec.MinBytes
	if minBytes <= 0 {
		minBytes = 1
	}
	if size < minBytes {
		return VerifierOutput{Status: VerFailed, Label: "Artifact: " + v.spec.Path, Detail: fmt.Sprintf("artifact too small (%d < %d bytes)", size, minBytes), AffectedPaths: []string{v.spec.Path}}
	}
	if v.spec.RequireExecutable && !execBit {
		return VerifierOutput{Status: VerFailed, Label: "Artifact: " + v.spec.Path, Detail: fmt.Sprintf("artifact `%s` is not executable", v.spec.Path), AffectedPaths: []string{v.spec.Path}}
	}
	if v.spec.ExpectedSHA256 != "" && !strings.EqualFold(sum, v.spec.ExpectedSHA256) {
		return VerifierOutput{Status: VerFailed, Label: "Artifact: " + v.spec.Path, Detail: fmt.Sprintf("artifact hash %s != expected %s", sum, v.spec.ExpectedSHA256), AffectedPaths: []string{v.spec.Path}}
	}
	return VerifierOutput{Status: VerVerified, Label: "Artifact: " + v.spec.Path, Detail: fmt.Sprintf("%d bytes, sha256=%s", size, sum[:12]), AffectedPaths: []string{v.spec.Path}}
}

// 9. HTTP Response Verifier (native Go net/http client — no HTTP server created!)
type httpResponseVerifier struct{ spec VerificationSpec }

func (v httpResponseVerifier) Kind() VerifierKind    { return VerifierHttpResponse }
func (v httpResponseVerifier) ID() string            { return v.spec.ID }
func (v httpResponseVerifier) Required() bool        { return v.spec.IsRequired() }
func (v httpResponseVerifier) SourceName() string    { return "verifier:http_response" }
func (v httpResponseVerifier) WatchedPaths() []string { return nil }
func (v httpResponseVerifier) Verify(ctx *VerifyContext) VerifierOutput {
	timeout := v.spec.TimeoutMs
	if timeout <= 0 {
		timeout = ctx.DefaultTimeoutMs
	}
	method := strings.ToUpper(strings.TrimSpace(v.spec.Method))
	if method == "" {
		method = http.MethodGet
	}
	expectedStatus := v.spec.ExpectedStatus
	if expectedStatus == 0 {
		expectedStatus = http.StatusOK
	}
	label := fmt.Sprintf("HTTP %s %s", method, v.spec.URL)

	client := &http.Client{Timeout: time.Duration(timeout) * time.Millisecond}
	req, err := http.NewRequest(method, v.spec.URL, nil)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: label, Detail: err.Error()}
	}
	req.Header.Set("User-Agent", "nakata-execution-guard")
	resp, err := client.Do(req)
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: label, Detail: err.Error()}
	}
	defer resp.Body.Close()

	bodyBytes, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
	if err != nil {
		return VerifierOutput{Status: VerFailed, Label: label, Detail: err.Error()}
	}
	body := string(bodyBytes)
	if resp.StatusCode != expectedStatus {
		return VerifierOutput{Status: VerFailed, Label: label, Detail: fmt.Sprintf("status %d != expected %d", resp.StatusCode, expectedStatus)}
	}
	for _, needle := range v.spec.BodyContains {
		if !strings.Contains(body, needle) {
			return VerifierOutput{Status: VerFailed, Label: label, Detail: fmt.Sprintf("HTTP %d ok, but body missing `%s`", resp.StatusCode, needle)}
		}
	}
	return VerifierOutput{Status: VerVerified, Label: label, Detail: fmt.Sprintf("status=%d", resp.StatusCode)}
}

func BuildVerifier(spec VerificationSpec) (Verifier, error) {
	switch spec.Kind {
	case VerifierFileExistence:
		return fileExistenceVerifier{spec}, nil
	case VerifierFileContent:
		return fileContentVerifier{spec}, nil
	case VerifierFileHash:
		return fileHashVerifier{spec}, nil
	case VerifierCommandExecution:
		return commandExecVerifier{spec}, nil
	case VerifierTestExecution:
		return testExecVerifier{spec}, nil
	case VerifierBuild:
		return buildVerifier{spec}, nil
	case VerifierGitDiff:
		return gitDiffVerifier{spec}, nil
	case VerifierArtifact:
		return artifactVerifier{spec}, nil
	case VerifierHttpResponse:
		return httpResponseVerifier{spec}, nil
	default:
		return nil, fmt.Errorf("unknown verifier kind `%s`", spec.Kind)
	}
}

func RunVerifiersParallel(
	specs []VerificationSpec,
	existing map[string]VerificationRecord,
	ctx *VerifyContext,
) []VerificationRecord {
	var outMu sync.Mutex
	results := make([]VerificationRecord, 0, len(specs))
	var toRun []Verifier

	for _, spec := range specs {
		if prev, ok := existing[spec.ID]; ok &&
			prev.Status == VerVerified &&
			prev.TaskID == ctx.TaskID &&
			prev.WorkspaceSnapshotHash == ctx.SnapshotHash {
			reused := prev
			reused.Cached = true
			results = append(results, reused)
			continue
		}
		verifier, err := BuildVerifier(spec)
		if err != nil {
			results = append(results, VerificationRecord{
				CheckID:               spec.ID,
				Kind:                  spec.Kind,
				Required:              spec.IsRequired(),
				Status:                VerFailed,
				Label:                 spec.ID,
				Source:                "verifier:registry",
				TaskID:                ctx.TaskID,
				WorkspaceSnapshotHash: ctx.SnapshotHash,
				Timestamp:             time.Now().UTC().Format(time.RFC3339Nano),
				Detail:                err.Error(),
			})
			continue
		}
		toRun = append(toRun, verifier)
	}

	var wg sync.WaitGroup
	for _, verifier := range toRun {
		wg.Add(1)
		go func(v Verifier) {
			defer wg.Done()
			started := time.Now()
			vOut := v.Verify(ctx)
			affected := vOut.AffectedPaths
			if len(affected) == 0 {
				affected = v.WatchedPaths()
			}
			if affected == nil {
				affected = []string{}
			}
			rec := VerificationRecord{
				CheckID:               v.ID(),
				Kind:                  v.Kind(),
				Required:              v.Required(),
				Status:                vOut.Status,
				Label:                 vOut.Label,
				Source:                v.SourceName(),
				TaskID:                ctx.TaskID,
				WorkspaceSnapshotHash: ctx.SnapshotHash,
				Timestamp:             time.Now().UTC().Format(time.RFC3339Nano),
				DurationMs:            time.Since(started).Milliseconds(),
				Detail:                vOut.Detail,
				Cached:                false,
				ExecutedTests:         vOut.ExecutedTests,
				SkippedTests:          vOut.SkippedTests,
				AffectedPaths:         affected,
			}
			outMu.Lock()
			results = append(results, rec)
			outMu.Unlock()
		}(verifier)
	}
	wg.Wait()
	return results
}
