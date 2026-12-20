package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Error codes from PROTOCOL.md.
const (
	codeNotRoot      = "NOT_ROOT"
	codeNotSupported = "NOT_SUPPORTED"
	codeNotFound     = "NOT_FOUND"
	codeBadArgs      = "BAD_ARGS"
	codeFailed       = "FAILED"
)

// Paths are variables so tests can redirect them.
var (
	configDir = "/etc/smagent"
	stateDir  = "/var/lib/smagent"
	procRoot  = "/proc"
	agentBin  = "/usr/local/bin/smagent"
	// hostOS picks OS-specific behaviour; tests pin it to "linux".
	hostOS = runtime.GOOS
)

func alertsPath() string { return filepath.Join(configDir, "alerts.json") }
func pushPath() string   { return filepath.Join(configDir, "push.json") }
func eventsPath() string { return filepath.Join(stateDir, "events.json") }
func cpuPath() string    { return filepath.Join(stateDir, "cpu.json") }

// agentError carries a protocol error code and a human-readable message (in cliLang).
type agentError struct {
	Code string
	Msg  string
}

func (e *agentError) Error() string { return e.Msg }

func newErr(code, format string, args ...any) error {
	return &agentError{Code: code, Msg: fmt.Sprintf(format, args...)}
}

func badArgs(format string, args ...any) error { return newErr(codeBadArgs, format, args...) }
func failed(format string, args ...any) error  { return newErr(codeFailed, format, args...) }

// empty is serialised as {}.
type empty struct{}

// requireLinux: for commands built on Linux-only tools (ufw, swapon, /proc).
func requireLinux() error {
	if hostOS != "linux" {
		return newErr(codeNotSupported, "%s", T("Доступно только на Linux", "Available on Linux only"))
	}
	return nil
}

func requireRoot() error {
	if !isRoot() {
		if rootWord == "admin" {
			return newErr(codeNotRoot, T("Нужны права администратора", "Administrator rights required"))
		}
		return newErr(codeNotRoot, T("Нужны права root (запустите через sudo)", "Root privileges required (run with sudo)"))
	}
	return nil
}

// permErr converts permission errors to NOT_ROOT, others to FAILED.
func permErr(err error, what string) error {
	if errors.Is(err, fs.ErrPermission) {
		return newErr(codeNotRoot, T("Нет доступа к %s: нужны права root", "No access to %s: root privileges required"), what)
	}
	return failed(T("Не удалось прочитать %s: %v", "Failed to read %s: %v"), what, err)
}

// ---------- command execution ----------

const cmdTimeout = 60 * time.Second

// lookPath is overridable in tests.
var lookPath = exec.LookPath

func hasCmd(name string) bool {
	_, err := lookPath(name)
	return err == nil
}

// runPowerShell runs a Windows PowerShell script with UTF-8 output.
func runPowerShell(timeout time.Duration, script string) (string, string, error) {
	return runCmdTimeout(timeout, "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
		"-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; "+script)
}

// runCmd runs a binary with explicit args (never via a shell) and returns stdout, stderr.
func runCmd(name string, args ...string) (string, string, error) {
	return runCmdTimeout(cmdTimeout, name, args...)
}

func runCmdTimeout(timeout time.Duration, name string, args ...string) (string, string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C", "LANG=C")
	ownGroup(cmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if ctx.Err() == context.DeadlineExceeded {
		err = fmt.Errorf(T("таймаут выполнения %s", "%s timed out"), name)
	}
	return stdout.String(), stderr.String(), err
}

// runCombined returns stdout+stderr interleaved.
func runCombined(name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C", "LANG=C")
	ownGroup(cmd)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

// cmdFailed builds a FAILED error with the tool's stderr appended.
func cmdFailed(what string, stderr string, err error) error {
	msg := strings.TrimSpace(stderr)
	if msg == "" && err != nil {
		msg = err.Error()
	}
	if len(msg) > 500 {
		msg = msg[:500] + "…"
	}
	return failed("%s: %s", what, msg)
}

// ---------- files ----------

// writeFileAtomic writes data to a temp file in the same dir and renames it over path.
func writeFileAtomic(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			tmp.Close()
			os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	ok = true
	return nil
}

func writeJSONAtomic(path string, v any, perm os.FileMode) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, append(data, '\n'), perm)
}

// ensureConfigDir creates /etc/smagent with 0700.
func ensureConfigDir() error {
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		return err
	}
	return os.Chmod(configDir, 0o700)
}

// ensureStateDir creates /var/lib/smagent with 0755 (cpu.json/events.json are readable without root).
func ensureStateDir() error {
	return os.MkdirAll(stateDir, 0o755)
}

func readFileString(path string) (string, error) {
	b, err := os.ReadFile(path)
	return string(b), err
}

// ---------- validation ----------

var (
	reContainer = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)
	reService   = regexp.MustCompile(`^[a-zA-Z0-9@_.:][a-zA-Z0-9@_.:-]*$`)
	reRuleID    = regexp.MustCompile(`^[a-zA-Z0-9_.:-]{1,64}$`)
	rePushToken = regexp.MustCompile(`^((Exponent|Expo)PushToken\[[A-Za-z0-9_-]+\]|fcm:[A-Za-z0-9_:-]{20,1000}|apns:[0-9A-Fa-f]{64,200})$`)
)

func validContainer(s string) bool { return len(s) <= 128 && reContainer.MatchString(s) }

// Windows service names may have spaces and parentheses (never quotes).
var reWinService = regexp.MustCompile(`^[a-zA-Z0-9@_.:][a-zA-Z0-9@_.: ()$-]*$`)

func validService(s string) bool {
	if hostOS == "windows" {
		return len(s) <= 256 && reWinService.MatchString(s)
	}
	return len(s) <= 256 && reService.MatchString(s)
}

func parsePort(s string) (int, error) {
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 || n > 65535 {
		return 0, badArgs(T("Некорректный порт: %q (допустимо 1-65535)", "Invalid port: %q (allowed 1-65535)"), s)
	}
	return n, nil
}

// parsePortSpec parses "80", "80/tcp", "53/udp".
func parsePortSpec(s string) (int, string, error) {
	portStr, proto := s, ""
	if i := strings.IndexByte(s, '/'); i >= 0 {
		portStr, proto = s[:i], strings.ToLower(s[i+1:])
		if proto != "tcp" && proto != "udp" {
			return 0, "", badArgs(T("Протокол должен быть tcp или udp, а не %q", "Protocol must be tcp or udp, not %q"), s[i+1:])
		}
	}
	p, err := parsePort(portStr)
	if err != nil {
		return 0, "", err
	}
	return p, proto, nil
}

// validateSource accepts an IP or CIDR and returns the normalised string.
func validateSource(s string) (string, error) {
	if ip, ipnet, err := net.ParseCIDR(s); err == nil {
		_ = ip
		return ipnet.String(), nil
	}
	if ip := net.ParseIP(s); ip != nil {
		return ip.String(), nil
	}
	return "", badArgs(T("Некорректный адрес источника: %q (ожидается IP или CIDR)", "Invalid source address: %q (expected IP or CIDR)"), s)
}

// takeFlag extracts "--name value" or "--name=value" from args.
func takeFlag(args []string, name string) (rest []string, value string, found bool, err error) {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == name {
			if i+1 >= len(args) {
				return nil, "", false, badArgs(T("Флагу %s нужно значение", "Flag %s needs a value"), name)
			}
			value, found = args[i+1], true
			i++
			continue
		}
		if strings.HasPrefix(a, name+"=") {
			value, found = strings.TrimPrefix(a, name+"="), true
			continue
		}
		rest = append(rest, a)
	}
	return rest, value, found, nil
}

func nowMs() int64 { return time.Now().UnixMilli() }

// guard is deferred first in every goroutine: a panic there is logged instead of
// taking the whole daemon down.
func guard(what string) {
	if r := recover(); r != nil {
		logf("сбой в %s: %v", what, r)
	}
}

// The same message (by its format) is written at most once per logQuiet: a check
// failing every 30 seconds, or a channel retrying, shouldn't fill the system log.
const logQuiet = 10 * time.Minute

var logSeen = struct {
	sync.Mutex
	m map[string]*logMark
}{m: map[string]*logMark{}}

type logMark struct {
	at    time.Time
	quiet int
}

func logf(format string, args ...any) {
	now := time.Now()
	logSeen.Lock()
	mk := logSeen.m[format]
	if mk != nil && now.Sub(mk.at) < logQuiet {
		mk.quiet++
		logSeen.Unlock()
		return
	}
	more := 0
	if mk != nil {
		more = mk.quiet
	}
	if len(logSeen.m) > 500 {
		for k, v := range logSeen.m {
			if now.Sub(v.at) >= logQuiet {
				delete(logSeen.m, k)
			}
		}
	}
	logSeen.m[format] = &logMark{at: now}
	logSeen.Unlock()
	line := fmt.Sprintf(format, args...)
	if more > 0 {
		line += fmt.Sprintf(T(" (и ещё %d раз за %d мин)", " (and %d more times in %d min)"), more, int(logQuiet.Minutes()))
	}
	fmt.Fprintln(os.Stderr, now.Format("2006-01-02T15:04:05Z07:00")+" smagent: "+line)
}

// Where the installer sends the agent's output without systemd (OpenRC, FreeBSD
// rc.d, the nohup fallback). Nothing rotates it there, so the agent keeps it small.
var ownLogs = []string{"/var/log/smagent.log"}

const (
	ownLogMax  = 5 << 20 // trimmed above this
	ownLogKeep = 1 << 20 // to its last part of this size
)

var ownLogAt time.Time

// trimOwnLog runs once an hour from the daemon.
func trimOwnLog(now time.Time) {
	if now.Sub(ownLogAt) < time.Hour {
		return
	}
	ownLogAt = now
	for _, p := range ownLogs {
		if err := trimLog(p, ownLogMax, ownLogKeep); err != nil {
			logf("журнал %s: %v", p, err)
		}
	}
	// A download of a new version left behind when the agent was killed mid-update.
	if agentBin != "" {
		old, _ := filepath.Glob(filepath.Join(filepath.Dir(agentBin), ".smagent-new-*"))
		for _, f := range old {
			if fi, err := os.Lstat(f); err == nil && fi.Mode().IsRegular() && now.Sub(fi.ModTime()) > time.Hour {
				_ = os.Remove(f)
			}
		}
	}
}

func trimLog(path string, max, keep int64) error {
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() <= max {
		return nil
	}
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	tail := make([]byte, keep)
	n, err := f.ReadAt(tail, fi.Size()-keep)
	if err != nil && err != io.EOF {
		return err
	}
	tail = tail[:n]
	// Start at a whole line.
	if i := bytes.IndexByte(tail, '\n'); i >= 0 {
		tail = tail[i+1:]
	}
	if err := f.Truncate(0); err != nil {
		return err
	}
	_, err = f.WriteAt(tail, 0)
	return err
}
