//go:build !windows

package main

// Signs of a break-in, every 5 minutes: what attackers change to stay on a
// server. A new SSH key or user, root rights or sudo for someone, a new cron job
// or service, a changed sshd or sudo config, /etc/ld.so.preload (where rootkits
// hide), a program running from /tmp or from memory only.
//
// The first look only learns what is there. After that each change is a finding
// and a critical alert. Nothing is undone on its own: the owner's own new key
// looks the same as an attacker's, and a guess wrong would lock the owner out.
// In the app each finding has "This was me" and, where it makes sense, an action:
// remove the key, lock the user, stop the program.
//
// A break-in with root rights can hide all of this; no agent on the same server
// can promise otherwise.

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	intrusionEvery = 5 * time.Minute
	maxFindings    = 200
)

type finding struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"` // key | user | root | admin | file | proc
	Key     string `json:"key"`  // the item it is about
	Subject string `json:"subject"`
	Text    string `json:"text"`
	TextEn  string `json:"textEn"`
	At      int64  `json:"at"` // unix seconds
	// What "act" does: removekey | lock | kill; "" = nothing to do but look.
	Action string `json:"action,omitempty"`
	User   string `json:"user,omitempty"`
	Line   string `json:"line,omitempty"` // the key line's hash
	PID    int    `json:"pid,omitempty"`
	Exe    string `json:"exe,omitempty"`
}

type intrusionState struct {
	Off      bool              `json:"off,omitempty"`
	Learned  bool              `json:"learned"`
	Seen     map[string]string `json:"seen"` // item → its fingerprint
	Findings []finding         `json:"findings"`
}

func intrusionPath() string { return filepath.Join(stateDir, "intrusion.json") }

func loadIntrusion() intrusionState {
	var st intrusionState
	if f, err := openRegular(intrusionPath()); err == nil {
		_ = json.NewDecoder(f).Decode(&st)
		f.Close()
	}
	if st.Seen == nil {
		st.Seen = map[string]string{}
	}
	return st
}

func saveIntrusion(st intrusionState) error {
	if err := ensureStateDir(); err != nil {
		return err
	}
	return writeJSONAtomic(intrusionPath(), st, 0o600)
}

// item: one thing looked at, and what to say when it appears.
type item struct {
	key    string
	print  string // changes when the thing changes
	always bool   // a sign even on the first look
	f      finding
}

func hashOf(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:8])
}

func readSmall(p string) ([]byte, bool) {
	f, err := openRegular(p)
	if err != nil {
		return nil, false
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxReadFile))
	return b, err == nil
}

type sysAccount struct {
	name, home string
	uid        int
	shell      string
}

func readAccounts() []sysAccount {
	b, ok := readSmall("/etc/passwd")
	if !ok {
		return nil
	}
	var out []sysAccount
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Split(line, ":")
		if len(f) < 7 || strings.HasPrefix(f[0], "#") {
			continue
		}
		uid, err := strconv.Atoi(f[2])
		if err != nil {
			continue
		}
		out = append(out, sysAccount{name: f[0], uid: uid, home: f[5], shell: f[6]})
		if len(out) >= 5000 {
			break
		}
	}
	return out
}

func canLogIn(shell string) bool {
	return shell != "" && !strings.HasSuffix(shell, "nologin") && !strings.HasSuffix(shell, "/false") && !strings.HasSuffix(shell, "/sync")
}

const ifNotYou, ifNotYouEn = " Если это не вы, сервер могли взломать: откройте «Безопасность» в приложении.",
	" If it wasn't you, the server may be compromised: open Security in the app."

func lookAround() []item {
	var out []item
	accounts := readAccounts()
	for _, a := range accounts {
		if a.uid == 0 && a.name != "root" && a.name != "toor" {
			out = append(out, item{key: "root|" + a.name, print: "0", always: true, f: finding{
				Kind: "root", Subject: a.name, Action: "lock", User: a.name,
				Text:   "У пользователя " + a.name + " права root (UID 0)." + ifNotYou,
				TextEn: "User " + a.name + " has root rights (UID 0)." + ifNotYouEn,
			}})
		}
		if canLogIn(a.shell) {
			out = append(out, item{key: "user|" + a.name, print: "1", f: finding{
				Kind: "user", Subject: a.name, Action: "lock", User: a.name,
				Text:   "Новый пользователь " + a.name + ", может входить на сервер." + ifNotYou,
				TextEn: "New user " + a.name + " who can log in." + ifNotYouEn,
			}})
		}
		if a.home == "" || a.home == "/" {
			continue
		}
		for _, name := range []string{"authorized_keys", "authorized_keys2"} {
			b, ok := readSmall(filepath.Join(a.home, ".ssh", name))
			if !ok {
				continue
			}
			for _, line := range strings.Split(string(b), "\n") {
				line = strings.TrimSpace(line)
				if line == "" || strings.HasPrefix(line, "#") {
					continue
				}
				h := hashOf([]byte(line))
				label := keyLabel(line)
				out = append(out, item{key: "key|" + a.name + "|" + h, print: "1", f: finding{
					Kind: "key", Subject: a.name + ": " + label, Action: "removekey", User: a.name, Line: h,
					Text:   "У пользователя " + a.name + " новый SSH-ключ «" + label + "»." + ifNotYou,
					TextEn: "User " + a.name + " has a new SSH key “" + label + "”." + ifNotYouEn,
				}})
			}
		}
	}
	// Who may use sudo.
	if b, ok := readSmall("/etc/group"); ok {
		for _, line := range strings.Split(string(b), "\n") {
			f := strings.Split(line, ":")
			if len(f) < 4 || (f[0] != "sudo" && f[0] != "wheel" && f[0] != "admin") {
				continue
			}
			for _, u := range strings.Split(f[3], ",") {
				if u = strings.TrimSpace(u); u != "" {
					out = append(out, item{key: "admin|" + f[0] + "|" + u, print: "1", f: finding{
						Kind: "admin", Subject: u, Action: "lock", User: u,
						Text:   u + " добавлен в группу " + f[0] + " и может стать root." + ifNotYou,
						TextEn: u + " was added to the " + f[0] + " group and can become root." + ifNotYouEn,
					}})
				}
			}
		}
	}
	// Files that decide who gets in, what runs, and with what rights.
	for _, p := range watchedFiles() {
		b, ok := readSmall(p)
		if !ok {
			continue
		}
		it := item{key: "file|" + p, print: hashOf(b), f: finding{
			Kind: "file", Subject: p,
			Text:   "Изменён " + p + "." + ifNotYou,
			TextEn: p + " changed." + ifNotYouEn,
		}}
		if p == "/etc/ld.so.preload" && len(strings.TrimSpace(string(b))) > 0 {
			it.always = true
			it.f.Text = "В /etc/ld.so.preload есть библиотеки: так часто прячутся руткиты." + ifNotYou
			it.f.TextEn = "/etc/ld.so.preload loads libraries: a common rootkit hiding place." + ifNotYouEn
		}
		out = append(out, it)
	}
	return append(out, strangeProcesses()...)
}

func keyLabel(line string) string {
	f := strings.Fields(line)
	for i, x := range f {
		if strings.HasPrefix(x, "ssh-") || strings.HasPrefix(x, "ecdsa-") || strings.HasPrefix(x, "sk-") {
			if i+2 < len(f) {
				return cleanName(strings.Join(f[i+2:], " "))
			}
			if i+1 < len(f) && len(f[i+1]) > 12 {
				return x + " …" + f[i+1][len(f[i+1])-12:]
			}
		}
	}
	return cutRunes(line, 40)
}

func watchedFiles() []string {
	out := []string{
		"/etc/sudoers", "/usr/local/etc/sudoers", "/etc/doas.conf", "/usr/local/etc/doas.conf",
		"/etc/ssh/sshd_config", "/etc/ld.so.preload", "/etc/crontab", "/etc/rc.local",
		"/root/.bashrc", "/root/.profile", "/etc/pam.d/sshd", "/etc/pam.d/common-auth",
	}
	for _, g := range []string{
		"/etc/sudoers.d/*", "/usr/local/etc/sudoers.d/*", "/etc/ssh/sshd_config.d/*",
		"/etc/cron.d/*", "/var/spool/cron/crontabs/*", "/var/spool/cron/*", "/var/cron/tabs/*",
		"/etc/systemd/system/*.service", "/etc/systemd/system/*.timer",
	} {
		m, _ := filepath.Glob(g)
		out = append(out, m...)
	}
	sort.Strings(out)
	if len(out) > 2000 {
		out = out[:2000]
	}
	return out
}

// strangeProcesses: programs started from a temporary folder or from memory only.
func strangeProcesses() []item {
	if runtime.GOOS != "linux" {
		return nil
	}
	dirs, _ := os.ReadDir("/proc")
	seen := map[string]bool{}
	var out []item
	for _, d := range dirs {
		pid, err := strconv.Atoi(d.Name())
		if err != nil || pid == os.Getpid() {
			continue
		}
		exe, err := os.Readlink("/proc/" + d.Name() + "/exe")
		if err != nil {
			continue
		}
		path := strings.TrimSuffix(exe, " (deleted)")
		odd := strings.HasPrefix(path, "/memfd:")
		for _, p := range []string{"/tmp/", "/var/tmp/", "/dev/shm/"} {
			odd = odd || strings.HasPrefix(path, p)
		}
		if !odd || seen[path] {
			continue
		}
		seen[path] = true
		out = append(out, item{key: "proc|" + path, print: "1", always: true, f: finding{
			Kind: "proc", Subject: path, Action: "kill", PID: pid, Exe: exe,
			Text:   "Запущена программа " + path + " (PID " + strconv.Itoa(pid) + ") из временной папки или только из памяти: так обычно работают вредоносные программы." + ifNotYou,
			TextEn: "Program " + path + " (PID " + strconv.Itoa(pid) + ") runs from a temporary folder or from memory only, as malware usually does." + ifNotYouEn,
		}})
		if len(out) >= 50 {
			break
		}
	}
	return out
}

// stepIntrusion compares what is there with the last look; new findings are returned.
func stepIntrusion(st *intrusionState, items []item, now time.Time) []finding {
	var fresh []finding
	cur := map[string]string{}
	for _, it := range items {
		cur[it.key] = it.print
		was, known := st.Seen[it.key]
		changed := !known || was != it.print
		if !changed || (!st.Learned && !it.always) {
			continue
		}
		f := it.f
		if !known && f.Kind == "file" && !it.always {
			f.Text = "Новый файл " + f.Subject + "." + ifNotYou
			f.TextEn = "New file " + f.Subject + "." + ifNotYouEn
		}
		f.Key = it.key
		f.ID = hashOf([]byte(it.key + "|" + it.print))
		f.At = now.Unix()
		fresh = append(fresh, f)
	}
	// Gone from the server: the finding goes too.
	kept := st.Findings[:0]
	for _, f := range st.Findings {
		if _, still := cur[f.Key]; still {
			kept = append(kept, f)
		}
	}
	for _, f := range fresh {
		if !slicesContainsID(kept, f.ID) {
			kept = append(kept, f)
		}
	}
	if len(kept) > maxFindings {
		kept = kept[len(kept)-maxFindings:]
	}
	st.Findings, st.Seen, st.Learned = kept, cur, true
	return fresh
}

func slicesContainsID(list []finding, id string) bool {
	for _, f := range list {
		if f.ID == id {
			return true
		}
	}
	return false
}

var intrusionAt time.Time

// intrusionTick: the daemon's look, every 5 minutes.
func intrusionTick(now time.Time) []Event {
	if hostOS == "windows" || now.Sub(intrusionAt) < intrusionEvery {
		return nil
	}
	intrusionAt = now
	st := loadIntrusion()
	if st.Off {
		return nil
	}
	fresh := stepIntrusion(&st, lookAround(), now)
	if err := saveIntrusion(st); err != nil {
		logf("запись %s: %v", intrusionPath(), err)
	}
	ms := now.UnixMilli()
	var out []Event
	for i, f := range fresh {
		e := Event{ID: newEventID(ms + int64(i)), RuleID: "agent-guard", RuleName: "smagent", State: "info",
			Metric: "intrusion", Target: f.ID, Value: 1, TS: ms, Subject: f.Kind + ":" + f.Subject,
			Message: f.Text, MessageEn: f.TextEn}
		e.Title, e.TitleEn = eventTitle(e, langRU), eventTitle(e, langEN)
		out = append(out, e)
	}
	return out
}

// ---------- smagent guard ----------

func cmdGuard(sub string, args []string) (any, error) {
	switch sub {
	case "status":
		st := loadIntrusion()
		if st.Findings == nil {
			st.Findings = []finding{}
		}
		return struct {
			On       bool      `json:"on"`
			Learned  bool      `json:"learned"`
			Findings []finding `json:"findings"`
		}{!st.Off, st.Learned, st.Findings}, nil
	}
	if err := requireRoot(); err != nil {
		return nil, err
	}
	var res any = empty{}
	_, err := withStateLock(func() (struct{}, error) {
		st := loadIntrusion()
		switch sub {
		case "on", "off":
			st.Off = sub == "off"
		case "accept":
			if len(args) != 1 {
				return struct{}{}, badArgs("%s", usageText("smagent guard accept <id|all>"))
			}
			kept := st.Findings[:0]
			for _, f := range st.Findings {
				if args[0] != "all" && f.ID != args[0] {
					kept = append(kept, f)
				}
			}
			st.Findings = kept
		case "act":
			if len(args) != 1 {
				return struct{}{}, badArgs("%s", usageText("smagent guard act <id>"))
			}
			i := -1
			for j, f := range st.Findings {
				if f.ID == args[0] {
					i = j
				}
			}
			if i < 0 {
				return struct{}{}, newErr(codeNotFound, "%s", T("Такой находки нет", "No such finding"))
			}
			if err := actOn(st.Findings[i]); err != nil {
				return struct{}{}, err
			}
			st.Findings = append(st.Findings[:i], st.Findings[i+1:]...)
		default:
			return struct{}{}, badArgs("%s", usageText("smagent guard <status|on|off|accept|act> ..."))
		}
		return struct{}{}, saveIntrusion(st)
	})
	return res, err
}

// actOn does what a finding offers. Never against root, nor the person asking.
func actOn(f finding) error {
	caller := os.Getenv("SUDO_USER")
	if caller == "" {
		caller = os.Getenv("DOAS_USER")
	}
	switch f.Action {
	case "removekey":
		return removeKey(f.User, f.Line)
	case "lock":
		if f.User == "root" || f.User == caller || !reUserName.MatchString(f.User) {
			return badArgs("%s", T("Этого пользователя здесь не заблокировать: через него вы сами входите на сервер", "This user can't be locked from here: it is how you log in"))
		}
		return lockUser(f.User)
	case "kill":
		exe, err := os.Readlink("/proc/" + strconv.Itoa(f.PID) + "/exe")
		if err != nil || exe != f.Exe || f.PID <= 1 {
			return nil // already gone, or another program has the number now
		}
		if err := syscall.Kill(f.PID, syscall.SIGKILL); err != nil {
			return failed("%v", err)
		}
		return nil
	}
	return badArgs("%s", T("Здесь нечего делать, только проверить самому", "Nothing to do here but look yourself"))
}

var reUserName = regexp.MustCompile(`^[a-z_][a-z0-9_.-]{0,31}\$?$`)

func lockUser(name string) error {
	var cmds [][]string
	if hostOS == "freebsd" {
		cmds = [][]string{{"pw", "lock", name}}
	} else {
		cmds = [][]string{{"usermod", "-L", "-e", "1", name}}
	}
	for _, c := range cmds {
		if out, err := runCombined(c[0], c[1:]...); err != nil {
			return failed("%s: %s", c[0], truncate(out, 300))
		}
	}
	// Whoever is in under that name now is put out.
	if p, err := exec.LookPath("pkill"); err == nil {
		_, _ = runCombined(p, "-KILL", "-u", name)
	}
	return nil
}

// removeKey takes the one line out of the user's authorized_keys, nothing else.
func removeKey(user, line string) error {
	for _, a := range readAccounts() {
		if a.name != user || a.home == "" {
			continue
		}
		for _, name := range []string{"authorized_keys", "authorized_keys2"} {
			p := filepath.Join(a.home, ".ssh", name)
			fi, err := os.Lstat(p)
			if err != nil || !fi.Mode().IsRegular() {
				continue
			}
			b, ok := readSmall(p)
			if !ok {
				continue
			}
			var keep []string
			removed := false
			sc := bufio.NewScanner(strings.NewReader(string(b)))
			sc.Buffer(make([]byte, 64<<10), maxReadFile)
			for sc.Scan() {
				l := sc.Text()
				if hashOf([]byte(strings.TrimSpace(l))) == line {
					removed = true
					continue
				}
				keep = append(keep, l)
			}
			if !removed {
				continue
			}
			tmp := p + ".smagent"
			if err := os.WriteFile(tmp, []byte(strings.Join(keep, "\n")+"\n"), fi.Mode().Perm()); err != nil {
				return failed("%v", err)
			}
			if st, ok := fi.Sys().(*syscall.Stat_t); ok {
				_ = os.Lchown(tmp, int(st.Uid), int(st.Gid))
			}
			if err := os.Rename(tmp, p); err != nil {
				os.Remove(tmp)
				return failed("%v", err)
			}
			return nil
		}
	}
	return nil // already gone
}
