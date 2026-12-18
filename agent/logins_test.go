package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseAccepted(t *testing.T) {
	l, ok := parseAccepted("Dec 17 10:00:01 vps sshd[812]: Accepted publickey for root from 203.0.113.7 port 51234 ssh2: ED25519 SHA256:abcDEF123+/xyz")
	if !ok || l.User != "root" || l.IP != "203.0.113.7" || l.Method != "publickey" || l.Key != "SHA256:abcDEF123+/xyz" {
		t.Fatalf("%+v", l)
	}
	l, ok = parseAccepted("sshd-session[9]: Accepted password for sam from 2001:db8::5 port 2222 ssh2")
	if !ok || l.Method != "password" || l.IP != "2001:db8::5" || l.Key != "" {
		t.Fatalf("%+v", l)
	}
	if _, ok := parseAccepted("Failed password for root from 1.2.3.4 port 1 ssh2"); ok {
		t.Fatal("failed login parsed")
	}
	if addrKey("203.0.113.7", true) != "203.0.113.0/24" || addrKey("2001:db8:1:2:3::5", true) != "2001:db8:1:2::/64" || addrKey("203.0.113.7", false) != "203.0.113.7" {
		t.Fatal("addrKey")
	}
}

func TestStepLogins(t *testing.T) {
	dir := t.TempDir()
	log := filepath.Join(dir, "auth.log")
	authLogs = []string{log}
	write := func(lines ...string) {
		f, _ := os.OpenFile(log, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		f.WriteString(strings.Join(lines, "\n") + "\n")
		f.Close()
	}
	write("sshd[1]: Accepted publickey for root from 198.51.100.10 port 1 ssh2: ED25519 SHA256:home")
	r := Rule{ID: "l", Name: "Вход с нового адреса", Enabled: true, Metric: "login_new", Threshold: 1, Exclude: []string{"SHA256:phone", "192.0.2.0/24"}}
	if err := validateRules([]Rule{r}); err != nil {
		t.Fatal(err)
	}
	st := loginState{Known: map[string]int64{}}
	now := time.Unix(1_800_000_000, 0)
	ev, err := stepLogins(&st, r, now, "")
	if err != nil || len(ev) != 0 || len(st.Known) != 1 {
		t.Fatalf("learn: %v %v %v", ev, err, st.Known)
	}
	write(
		"sshd[2]: Accepted publickey for root from 198.51.100.99 port 1 ssh2: ED25519 SHA256:home", // same /24
		"sshd[3]: Accepted publickey for root from 203.0.113.5 port 1 ssh2: ED25519 SHA256:phone",  // phone key
		"sshd[4]: Accepted password for deploy from 192.0.2.44 port 1 ssh2",                        // excluded net
		"sshd[5]: Accepted password for sam from 203.0.114.8 port 1 ssh2",                          // new!
		"sshd[6]: Accepted password for sam from 203.0.114.9 port 1 ssh2",                          // same /24, now known
	)
	ev, err = stepLogins(&st, r, now.Add(time.Minute), "")
	if err != nil || len(ev) != 1 {
		t.Fatalf("events: %+v %v", ev, err)
	}
	if ev[0].State != "info" || ev[0].Subject != "sam@203.0.114.8" || ev[0].Message != "Вошли под sam с нового адреса 203.0.114.8, по паролю" {
		t.Fatalf("%+v", ev[0])
	}
	// Nothing new: no events, offset kept.
	if ev, _ = stepLogins(&st, r, now.Add(2*time.Minute), ""); len(ev) != 0 {
		t.Fatalf("repeat: %+v", ev)
	}
	// After a long pause only learning happens.
	write("sshd[7]: Accepted password for sam from 100.64.9.9 port 1 ssh2")
	if ev, _ = stepLogins(&st, r, now.Add(3*time.Hour), ""); len(ev) != 0 {
		t.Fatalf("stale: %+v", ev)
	}
}
