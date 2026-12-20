package main

// "Login from a new address": the daemon reads sshd's successful logins
// (journald, else auth.log / secure), remembers the addresses seen, and
// reports a login from one it hasn't seen before. The first run learns the
// last 30 days quietly. Logins with excluded keys (the phone's own) are
// learned but never reported.

import (
	"bufio"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type loginState struct {
	// Address (or subnet) → last seen, unix seconds.
	Known map[string]int64 `json:"known"`
	// Journald: last processed timestamp, microseconds.
	Since int64 `json:"since"`
	// Log file fallback: where we stopped.
	File   string `json:"file,omitempty"`
	Offset int64  `json:"offset,omitempty"`
	Inode  uint64 `json:"inode,omitempty"`
	// When the state was last updated (unix seconds); a long gap means re-learn.
	Updated int64 `json:"updated"`
	// Logins from new addresses waiting for the app to say they are its own.
	Pending []pendingLogin `json:"pending,omitempty"`
}

type sshLogin struct {
	TS     int64 // microseconds; 0 when unknown (log files)
	User   string
	IP     string
	Method string // publickey | password | keyboard-interactive | …
	Key    string // SHA256:… for publickey
}

const (
	loginEvery     = 30 * time.Second
	loginKeepDays  = 180
	loginLearnDays = 30
	loginStaleSec  = 3600
	// A login older than this when read is learned, not reported.
	loginNewsSec = 600
)

func loginStatePath() string { return filepath.Join(stateDir, "logins.json") }

var reAccepted = regexp.MustCompile(`Accepted (\S+) for (\S+) from (\S+) port \d+(?: ssh2)?(?:: (\S+) (SHA256:[A-Za-z0-9+/=]+))?`)

func parseAccepted(line string) (sshLogin, bool) {
	m := reAccepted.FindStringSubmatch(line)
	if m == nil || net.ParseIP(m[3]) == nil {
		return sshLogin{}, false
	}
	return sshLogin{Method: m[1], User: m[2], IP: m[3], Key: m[5]}, true
}

// addrKey: the address itself, or its /24 (IPv4) / /64 (IPv6) with subnet=true.
func addrKey(ip string, subnet bool) string {
	p := net.ParseIP(ip)
	if p == nil || !subnet {
		return ip
	}
	if v4 := p.To4(); v4 != nil {
		return fmt.Sprintf("%d.%d.%d.0/24", v4[0], v4[1], v4[2])
	}
	return (&net.IPNet{IP: p.Mask(net.CIDRMask(64, 128)), Mask: net.CIDRMask(64, 128)}).String()
}

// inExcluded: rule.Exclude holds key fingerprints (SHA256:…) and addresses / CIDRs.
func inExcluded(r Rule, l sshLogin) bool {
	ip := net.ParseIP(l.IP)
	for _, x := range r.Exclude {
		switch {
		case strings.HasPrefix(x, "SHA256:"):
			if l.Key != "" && strings.TrimRight(x, "=") == strings.TrimRight(l.Key, "=") {
				return true
			}
		case strings.Contains(x, "/"):
			if _, n, err := net.ParseCIDR(x); err == nil && ip != nil && n.Contains(ip) {
				return true
			}
		default:
			if x == l.IP {
				return true
			}
		}
	}
	return false
}

// ---------- reading sshd logs ----------

var journalctlPath = func() string { p, _ := exec.LookPath("journalctl"); return p }

// auth.log: Debian, FreeBSD; secure: RHEL; messages: Alpine (BusyBox syslog).
var authLogs = []string{"/var/log/auth.log", "/var/log/secure", "/var/log/messages"}

// readWinLogins reads OpenSSH for Windows logins from its event log.
func readWinLogins(since int64, now time.Time) ([]sshLogin, error) {
	from := now.Add(-loginLearnDays * 24 * time.Hour).Unix()
	if since > 0 {
		from = since / 1e6
	}
	out, stderr, err := runPowerShell(time.Minute, fmt.Sprintf(
		"Get-WinEvent -FilterHashtable @{LogName='OpenSSH/Operational';StartTime=[DateTimeOffset]::FromUnixTimeSeconds(%d).LocalDateTime} -ErrorAction SilentlyContinue | "+
			"Where-Object { $_.Message -match 'Accepted ' } | "+
			"ForEach-Object { '{0} {1}' -f ([DateTimeOffset]$_.TimeCreated).ToUnixTimeMilliseconds(), ($_.Message -replace '\\s+',' ') }", from))
	if err != nil && out == "" {
		return nil, fmt.Errorf("Get-WinEvent: %v %s", err, stderr)
	}
	var res []sshLogin
	for _, line := range strings.Split(out, "\n") {
		l, ok := parseAccepted(line)
		if !ok {
			continue
		}
		if f := strings.Fields(line); len(f) > 0 {
			if v, err := strconv.ParseInt(f[0], 10, 64); err == nil {
				l.TS = v * 1000
			}
		}
		if l.TS != 0 && l.TS <= since {
			continue
		}
		res = append(res, l)
	}
	return res, nil
}

// readJournal returns logins after `since` (µs); since=0 means the last learn window.
// `read` is the time of the last line read at all: a read cut short by the timeout
// still moves on, or the next one would scan the same old part again, forever.
func readJournal(bin string, since int64, now time.Time) (res []sshLogin, read int64, err error) {
	from := fmt.Sprintf("@%d", now.Add(-loginLearnDays*24*time.Hour).Unix())
	if since > 0 {
		from = fmt.Sprintf("@%d", since/1e6) // whole seconds; repeats are skipped below
	}
	// A huge journal can take minutes to scan: bounded, the previous state is kept.
	out, _, err := runCmdTimeout(30*time.Second, bin, "-q", "--no-pager", "-o", "short-unix", "--since", from,
		"_COMM=sshd", "_COMM=sshd-session")
	if err != nil && len(out) == 0 {
		return nil, 0, err
	}
	res, read = parseJournal(out, since)
	return res, read, nil
}

func parseJournal(out string, since int64) (res []sshLogin, read int64) {
	for _, line := range strings.Split(out, "\n") {
		var ts int64
		if f := strings.Fields(line); len(f) > 0 {
			if v, err := strconv.ParseFloat(f[0], 64); err == nil {
				ts = int64(v * 1e6)
				read = max(read, ts)
			}
		}
		l, ok := parseAccepted(line)
		if !ok {
			continue
		}
		l.TS = ts
		if l.TS != 0 && l.TS <= since {
			continue // --since is inclusive
		}
		res = append(res, l)
	}
	return res, read
}

// readLogFile reads new lines of auth.log / secure; a rotated or new file starts over.
func readLogFile(st *loginState) ([]sshLogin, error) {
	var path string
	for _, p := range authLogs {
		if _, err := os.Stat(p); err == nil {
			path = p
			break
		}
	}
	if path == "" {
		return nil, os.ErrNotExist
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, err
	}
	ino := fileInode(fi)
	if st.File != path || st.Inode != ino || st.Offset > fi.Size() {
		st.File, st.Inode, st.Offset = path, ino, 0
	}
	if _, err := f.Seek(st.Offset, io.SeekStart); err != nil {
		return nil, err
	}
	var res []sshLogin
	r := bufio.NewReaderSize(f, 64<<10)
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			break // a partial last line is read again next time
		}
		st.Offset += int64(len(line))
		if l, ok := parseAccepted(line); ok {
			res = append(res, l)
		}
	}
	return res, nil
}

// ---------- key names ----------

// keyComment finds the comment of the authorized key with this fingerprint.
func keyComment(userName, fp string) string {
	if fp == "" {
		return ""
	}
	home := ""
	if u, err := user.Lookup(userName); err == nil {
		home = u.HomeDir
	}
	if home == "" {
		return ""
	}
	b, err := os.ReadFile(filepath.Join(home, ".ssh", "authorized_keys"))
	if err != nil {
		return ""
	}
	want := strings.TrimRight(fp, "=")
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		for i, w := range f {
			if !strings.HasPrefix(w, "ssh-") && !strings.HasPrefix(w, "ecdsa-") && !strings.HasPrefix(w, "sk-") {
				continue
			}
			if i+1 >= len(f) {
				break
			}
			blob, err := base64.StdEncoding.DecodeString(f[i+1])
			if err != nil {
				break
			}
			sum := sha256.Sum256(blob)
			if "SHA256:"+base64.RawStdEncoding.EncodeToString(sum[:]) == want {
				return strings.Join(f[i+2:], " ")
			}
			break
		}
	}
	return ""
}

var methodLabel = map[lang]map[string]string{
	langRU: {
		"publickey":            "по ключу",
		"password":             "по паролю",
		"keyboard-interactive": "по паролю",
		"hostbased":            "по ключу хоста",
		"gssapi-with-mic":      "через Kerberos",
	},
	langEN: {
		"publickey":            "with a key",
		"password":             "with a password",
		"keyboard-interactive": "with a password",
		"hostbased":            "with a host key",
		"gssapi-with-mic":      "via Kerberos",
	},
}

func loginMessage(l sshLogin, lg lang) string {
	how := methodLabel[lg][l.Method]
	if how == "" {
		how = l.Method
	}
	if l.Key != "" {
		name := keyComment(l.User, l.Key)
		if name != "" {
			how += TL(lg, " «"+name+"»", " “"+name+"”")
		} else {
			k := strings.TrimPrefix(l.Key, "SHA256:")
			if len(k) > 10 {
				k = k[:10] + "…"
			}
			how += " " + k
		}
	}
	return fmt.Sprintf(TL(lg, "Вошли под %s с нового адреса %s, %s", "Login as %s from a new address %s, %s"), l.User, l.IP, how)
}

// ---------- daemon side ----------

var loginRunner struct{ last time.Time }

func loginRule(rules []Rule) (Rule, bool) {
	for _, r := range rules {
		if r.Enabled && r.Metric == "login_new" {
			return r, true
		}
	}
	return Rule{}, false
}

// loginsTick returns events for logins from new addresses (every 30 s).
func loginsTick(rules []Rule, now time.Time) []Event {
	r, ok := loginRule(rules)
	if !ok || now.Sub(loginRunner.last) < loginEvery {
		return nil
	}
	loginRunner.last = now
	st := loadLoginState()
	events, err := stepLogins(&st, r, now, journalctlPath())
	if err != nil {
		logf("чтение входов SSH: %v", err)
		return nil
	}
	if err := ensureStateDir(); err == nil {
		if err := writeJSONAtomic(loginStatePath(), st, 0o600); err != nil {
			logf("запись %s: %v", loginStatePath(), err)
		}
	}
	return events
}

func loadLoginState() loginState {
	var st loginState
	if b, err := os.ReadFile(loginStatePath()); err == nil {
		_ = json.Unmarshal(b, &st)
	}
	if st.Known == nil {
		st.Known = map[string]int64{}
	}
	return st
}

// stepLogins reads new logins and updates the known set. A fresh or stale
// state only learns (the gap may hold old logins nobody needs pings about).
func stepLogins(st *loginState, r Rule, now time.Time, journal string) ([]Event, error) {
	subnet := r.Threshold >= 1
	// Learning only: a new state, or the agent was off a while (no pings about the gap).
	// A server nobody logs in to has no known addresses, and that is no reason to
	// read the whole journal again every 30 seconds.
	learn := st.Updated == 0 || now.Unix()-st.Updated > loginStaleSec
	// Where the last read stopped; older than the learn window, from the window.
	since := st.Since
	if since > 0 && now.UnixMicro()-since > int64(loginLearnDays)*24*3600*1e6 {
		since = 0
	}
	var logins []sshLogin
	var err error
	if hostOS == "windows" {
		logins, err = readWinLogins(since, now)
	} else if journal != "" {
		var read int64
		logins, read, err = readJournal(journal, since, now)
		if read > st.Since {
			st.Since = read
		}
	} else {
		if learn {
			st.Offset = 0
		}
		logins, err = readLogFile(st)
	}
	if err != nil {
		return nil, err
	}
	var out []Event
	ms := now.UnixMilli()
	tell := func(l sshLogin) {
		out = append(out, Event{
			ID:        newEventID(ms),
			RuleID:    r.ID,
			RuleName:  r.Name,
			State:     "info",
			Value:     1,
			TS:        ms,
			Message:   loginMessage(l, langRU),
			MessageEn: loginMessage(l, langEN),
			Subject:   l.User + "@" + l.IP,
		})
		ms++
	}
	devices := loadLoginDevices()
	mine := func(ip string) bool {
		t, ok := devices[ip]
		return ok && now.Unix()-t <= loginDeviceKeepSec
	}
	// Waiting ones: the app said it's itself, or the wait is over.
	var still []pendingLogin
	for _, p := range st.Pending {
		switch {
		case mine(p.IP):
		case now.Unix()-p.Seen >= loginWaitSec:
			tell(p.login())
		default:
			still = append(still, p)
		}
	}
	st.Pending = still
	for _, l := range logins {
		if l.TS > st.Since {
			st.Since = l.TS
		}
		k := addrKey(l.IP, subnet)
		_, known := st.Known[k]
		// Only a login that just happened is news. A read catching up on older
		// journal (cut short by the timeout last time, or the agent was busy)
		// learns those addresses quietly instead of pinging about each one.
		recent := l.TS == 0 || now.UnixMicro()-l.TS <= loginNewsSec*1e6
		if !known && !learn && recent && !inExcluded(r, l) && !isLoopback(l.IP) && !mine(l.IP) {
			if len(st.Pending) < 50 {
				st.Pending = append(st.Pending, pendingLogin{TS: l.TS, User: l.User, IP: l.IP,
					Method: l.Method, Key: l.Key, Seen: now.Unix()})
			} else {
				tell(l)
			}
		}
		st.Known[k] = now.Unix()
	}
	if journal != "" && st.Since == 0 {
		st.Since = now.UnixMicro()
	}
	// Forget addresses not seen for half a year.
	for k, t := range st.Known {
		if now.Unix()-t > loginKeepDays*86400 {
			delete(st.Known, k)
		}
	}
	st.Updated = now.Unix()
	return out, nil
}

func isLoopback(ip string) bool {
	p := net.ParseIP(ip)
	return p != nil && p.IsLoopback()
}

// ---------- commands ----------

// smagent logins status | forget | mine
func cmdLogins(sub string, args []string) (any, error) {
	if len(args) != 0 {
		return nil, badArgs("%s", T("Лишние аргументы", "Unexpected arguments"))
	}
	switch sub {
	case "mine":
		// The app, right after it connected: this session's login is the user's own.
		if err := requireRoot(); err != nil {
			return nil, err
		}
		ip, err := markMine(time.Now())
		if err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), loginDevicesPath(), err)
		}
		return struct {
			IP string `json:"ip"`
		}{ip}, nil
	case "status":
		st := loadLoginState()
		return struct {
			Known   int   `json:"known"`
			Updated int64 `json:"updated"`
		}{len(st.Known), st.Updated}, nil
	case "forget":
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if err := os.Remove(loginStatePath()); err != nil && !os.IsNotExist(err) {
			return nil, failed(T("Не удалось удалить %s: %v", "Failed to delete %s: %v"), loginStatePath(), err)
		}
		return empty{}, nil
	}
	return nil, badArgs(T("Неизвестная команда logins %q", "Unknown logins command %q"), sub)
}
