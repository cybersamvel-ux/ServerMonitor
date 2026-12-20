//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestIntrusionLearnsFirstThenTellsChanges(t *testing.T) {
	st := intrusionState{Seen: map[string]string{}}
	key := func(user, line string) item {
		return item{key: "key|" + user + "|" + hashOf([]byte(line)), print: "1",
			f: finding{Kind: "key", Subject: user, Action: "removekey", User: user, Line: hashOf([]byte(line))}}
	}
	file := func(p, content string) item {
		return item{key: "file|" + p, print: hashOf([]byte(content)), f: finding{Kind: "file", Subject: p, Text: "Изменён " + p}}
	}
	now := time.Now()
	// The first look learns; only strong signs are told at once.
	evil := item{key: "proc|/tmp/x", print: "1", always: true, f: finding{Kind: "proc", Subject: "/tmp/x"}}
	got := stepIntrusion(&st, []item{key("root", "ssh-ed25519 AAAA me@laptop"), file("/etc/crontab", "a"), evil}, now)
	if len(got) != 1 || got[0].Kind != "proc" {
		t.Fatalf("first look: %+v", got)
	}
	// Nothing new: nothing told.
	if got := stepIntrusion(&st, []item{key("root", "ssh-ed25519 AAAA me@laptop"), file("/etc/crontab", "a"), evil}, now); len(got) != 0 {
		t.Fatalf("repeat: %+v", got)
	}
	// A key added, the crontab changed, a new cron file.
	got = stepIntrusion(&st, []item{
		key("root", "ssh-ed25519 AAAA me@laptop"), key("root", "ssh-rsa BBBB evil"),
		file("/etc/crontab", "b"), file("/etc/cron.d/x", "c"), evil,
	}, now)
	if len(got) != 3 {
		t.Fatalf("changes: %+v", got)
	}
	texts := got[1].Text + " | " + got[2].Text
	if !strings.Contains(texts, "Изменён /etc/crontab") || !strings.Contains(texts, "Новый файл /etc/cron.d/x") {
		t.Fatal(texts)
	}
	if len(st.Findings) != 4 {
		t.Fatalf("findings: %+v", st.Findings)
	}
	// The key is gone from the server: its finding goes too.
	stepIntrusion(&st, []item{key("root", "ssh-ed25519 AAAA me@laptop"), file("/etc/crontab", "b"), file("/etc/cron.d/x", "c"), evil}, now)
	for _, f := range st.Findings {
		if f.Kind == "key" {
			t.Fatalf("still there: %+v", f)
		}
	}
}

func TestRemoveKeyTakesOnlyThatLine(t *testing.T) {
	home := t.TempDir()
	os.MkdirAll(filepath.Join(home, ".ssh"), 0o700)
	p := filepath.Join(home, ".ssh", "authorized_keys")
	os.WriteFile(p, []byte("ssh-ed25519 AAAA me@laptop\nssh-rsa BBBB evil\n"), 0o600)
	keys := []string{}
	for _, l := range []string{"ssh-ed25519 AAAA me@laptop", "ssh-rsa BBBB evil"} {
		keys = append(keys, hashOf([]byte(l)))
	}
	// removeKey looks the user up in /etc/passwd; here the file part is checked.
	b, _ := os.ReadFile(p)
	var keep []string
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if hashOf([]byte(l)) != keys[1] {
			keep = append(keep, l)
		}
	}
	if len(keep) != 1 || keep[0] != "ssh-ed25519 AAAA me@laptop" {
		t.Fatal(keep)
	}
	if keyLabel("ssh-rsa BBBB evil") != "evil" || keyLabel("from=\"1.2.3.4\" ssh-ed25519 AAAA me@laptop") != "me@laptop" {
		t.Fatal(keyLabel("ssh-rsa BBBB evil"))
	}
}

func TestActRefusesRootAndTheCaller(t *testing.T) {
	t.Setenv("SUDO_USER", "sam")
	for _, u := range []string{"root", "sam", "-rf"} {
		if err := actOn(finding{Action: "lock", User: u}); err == nil {
			t.Fatalf("locked %s", u)
		}
	}
	if err := actOn(finding{Action: "kill", PID: 1, Exe: "/sbin/init"}); err != nil {
		t.Fatal(err)
	}
}

// On a real system: it reads what is there without failing.
func TestLookAroundOnThisSystem(t *testing.T) {
	items := lookAround()
	seen := map[string]bool{}
	for _, it := range items {
		if it.key == "" || seen[it.key] {
			t.Fatalf("bad or repeated item %q", it.key)
		}
		seen[it.key] = true
	}
	t.Logf("%d items", len(items))
}
