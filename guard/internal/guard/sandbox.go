package guard

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

type SandboxConfig struct {
	WorkspaceRoot  string
	GuardStateDir  string
	ProtectedPaths []string
	AllowNetwork   bool
}

type SandboxedOutcome struct {
	ExitCode    *int
	Stdout      string
	Stderr      string
	TimedOut    bool
	DurationMs  int64
	Sandboxed   bool
	SandboxNote string
}

func canonicalOrSelf(path string) string {
	if abs, err := filepath.EvalSymlinks(path); err == nil {
		return abs
	}
	absPath, err := filepath.Abs(path)
	if err != nil {
		return path
	}
	// Resolve nearest existing ancestor so paths like /tmp/<new-dir> become /private/tmp/<new-dir> for SBPL.
	cur := absPath
	var tail []string
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := append([]string{resolved}, tail...)
			return filepath.Join(parts...)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return absPath
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
	}
}

func sbplQuote(path string) (string, error) {
	for _, r := range path {
		if r < 32 || r == 127 {
			return "", fmt.Errorf("sandbox path contains control character")
		}
	}
	s := strings.ReplaceAll(path, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	return s, nil
}

// BuildSeatbeltProfile generates macOS SBPL confining writes to workspace/temp while denying guard state & protected verifiers.
func BuildSeatbeltProfile(cfg SandboxConfig) (string, error) {
	ws, err := sbplQuote(canonicalOrSelf(cfg.WorkspaceRoot))
	if err != nil {
		return "", err
	}
	guardDir, err := sbplQuote(canonicalOrSelf(cfg.GuardStateDir))
	if err != nil {
		return "", err
	}

	allowWrites := []string{fmt.Sprintf(`  (subpath "%s")`, ws)}
	for _, tmp := range []string{"/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"} {
		allowWrites = append(allowWrites, fmt.Sprintf(`  (subpath "%s")`, tmp))
	}
	if envTmp := os.Getenv("TMPDIR"); envTmp != "" && filepath.IsAbs(envTmp) {
		if q, err := sbplQuote(canonicalOrSelf(envTmp)); err == nil {
			allowWrites = append(allowWrites, fmt.Sprintf(`  (subpath "%s")`, q))
		}
	}

	denyWrites := []string{fmt.Sprintf(`  (subpath "%s")`, guardDir)}
	for _, p := range cfg.ProtectedPaths {
		if p == "" {
			continue
		}
		if q, err := sbplQuote(canonicalOrSelf(p)); err == nil {
			denyWrites = append(denyWrites, fmt.Sprintf(`  (subpath "%s")`, q))
		}
	}

	netRule := ""
	if !cfg.AllowNetwork {
		netRule = "(deny network*)\n"
	}
	return fmt.Sprintf(
		"(version 1)\n(allow default)\n%s(deny file-write*)\n(allow file-write*\n%s\n)\n(deny file-write*\n%s\n)\n",
		netRule,
		strings.Join(allowWrites, "\n"),
		strings.Join(denyWrites, "\n"),
	), nil
}

func SeatbeltAvailable() bool {
	if runtime.GOOS != "darwin" {
		return false
	}
	info, err := os.Stat("/usr/bin/sandbox-exec")
	return err == nil && !info.IsDir()
}

// EvaluatePlatformIsolation explicitly documents real OS isolation support (and refuses false guarantees).
func EvaluatePlatformIsolation() PlatformIsolationReport {
	switch runtime.GOOS {
	case "darwin":
		ok := SeatbeltAvailable()
		note := "macOS Seatbelt (/usr/bin/sandbox-exec) denies child writes to guardDir and protected paths; same-UID host processes started outside Seatbelt are NOT kernel-isolated."
		if !ok {
			note = "/usr/bin/sandbox-exec missing; OS-level write confinement unavailable."
		}
		return PlatformIsolationReport{
			OS:                   runtime.GOOS,
			Arch:                 runtime.GOARCH,
			Mechanism:            "macos-seatbelt",
			OSIsolationSupported: ok,
			Active:               ok,
			GuaranteeNote:        note,
		}
	case "linux":
		_, bwrapErr := exec.LookPath("bwrap")
		ok := bwrapErr == nil
		note := "Linux bubblewrap unavailable in default environment; OS-level filesystem write isolation is NOT guaranteed unless require_sandbox with bwrap/container is enabled."
		if ok {
			note = "Linux bubblewrap (bwrap) available for read-only guard mounts; unprivileged host same-UID caveat applies outside bwrap."
		}
		return PlatformIsolationReport{
			OS:                   runtime.GOOS,
			Arch:                 runtime.GOARCH,
			Mechanism:            "linux-bwrap",
			OSIsolationSupported: ok,
			Active:               ok,
			GuaranteeNote:        note,
		}
	case "windows":
		return PlatformIsolationReport{
			OS:                   runtime.GOOS,
			Arch:                 runtime.GOARCH,
			Mechanism:            "windows-unsupported-posix-sandbox",
			OSIsolationSupported: false,
			Active:               false,
			GuaranteeNote:        "Windows lacks POSIX Seatbelt/bubblewrap isolation here; no OS-level child write isolation guarantee is claimed without AppContainer/Restricted Token.",
		}
	default:
		return PlatformIsolationReport{
			OS:                   runtime.GOOS,
			Arch:                 runtime.GOARCH,
			Mechanism:            "unsupported",
			OSIsolationSupported: false,
			Active:               false,
			GuaranteeNote:        "OS isolation unavailable on this platform.",
		}
	}
}

func RunCommandConfined(program string, args []string, cfg SandboxConfig, timeoutMs int64, requireSandbox bool) (SandboxedOutcome, error) {
	if timeoutMs < 100 {
		timeoutMs = 100
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	var cmd *exec.Cmd
	sandboxed := false
	sandboxNote := "unsandboxed-fallback"

	if SeatbeltAvailable() {
		profile, err := BuildSeatbeltProfile(cfg)
		if err != nil {
			return SandboxedOutcome{}, err
		}
		fullArgs := append([]string{"-p", profile, program}, args...)
		cmd = exec.CommandContext(ctx, "/usr/bin/sandbox-exec", fullArgs...)
		sandboxed = true
		sandboxNote = "macos-seatbelt"
	} else if requireSandbox {
		return SandboxedOutcome{}, fmt.Errorf("OS sandbox required by policy but unavailable on %s", runtime.GOOS)
	} else {
		cmd = exec.CommandContext(ctx, program, args...)
	}

	cmd.Dir = cfg.WorkspaceRoot
	var cleanEnv []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "NAKATA_EXECUTION_GUARD_KEY=") || strings.HasPrefix(kv, "NAKATA_GUARD_HMAC_KEY=") {
			continue
		}
		cleanEnv = append(cleanEnv, kv)
	}
	cmd.Env = cleanEnv

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	timedOut := ctx.Err() == context.DeadlineExceeded
	var exitCode *int
	if cmd.ProcessState != nil && !timedOut {
		code := cmd.ProcessState.ExitCode()
		exitCode = &code
	} else if err == nil && !timedOut {
		zero := 0
		exitCode = &zero
	}

	return SandboxedOutcome{
		ExitCode:    exitCode,
		Stdout:      stdout.String(),
		Stderr:      stderr.String(),
		TimedOut:    timedOut,
		DurationMs:  time.Since(started).Milliseconds(),
		Sandboxed:   sandboxed,
		SandboxNote: sandboxNote,
	}, nil
}
