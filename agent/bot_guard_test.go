package main

import (
	"fmt"
	"strings"
	"testing"
)

// Muting stops every alert, the phone's too: a group admin of a "read" bot can't.
func TestBotReadOnlyCannotMute(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	f.admins[5] = true
	s := startSession(t, channel{Kind: "telegram", URL: f.srv.URL, Token: tgTok, Chat: "-100", Bot: "read", Lang: "en"})
	f.push(t, s)
	f.push(t, s, msgUpdate(1, -100, 5, "supergroup", "/mute 30d"), btnUpdate(2, -100, 5, "supergroup", "*|mu|2592000"),
		btnUpdate(3, -100, 5, "supergroup", "me|mu|3600"))
	if p, _ := loadPush(); p.MuteUntil != 0 {
		t.Fatalf("muted by a read bot: %d", p.MuteUntil)
	}
}

// A made-up button for every server at once does nothing but muting.
func TestBotForgedButtonForAllServers(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	f.admins[5] = true
	s := startSession(t, channel{Kind: "telegram", URL: f.srv.URL, Token: tgTok, Chat: "-100", Bot: "control", Lang: "en"})
	f.push(t, s)
	if out := f.push(t, s, btnUpdate(1, -100, 5, "supergroup", "*|do|reboot")); strings.Contains(out, "Rebooting") {
		t.Fatalf("rebooted every server: %s", out)
	}
}

// A group that took over the @name the owner's group gave up is not the owner's.
func TestBotChatByNameIsCheckedByNumber(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	f.admins[5] = true
	s := startSession(t, channel{Kind: "telegram", URL: f.srv.URL, Token: tgTok, Chat: "@ops_group", Bot: "control", Lang: "en"})
	f.push(t, s)
	named := func(id int, chat int64, text string) string {
		return fmt.Sprintf(`{"update_id":%d,"message":{"message_id":%d,"chat":{"id":%d,"type":"supergroup","username":"ops_group"},"from":{"id":5},"text":%q}}`, id, id, chat, text)
	}
	if out := f.push(t, s, named(1, -999, "/reboot")); strings.Contains(out, "do|reboot") {
		t.Fatalf("a stranger's group with the name: %s", out)
	}
	if out := f.push(t, s, named(2, -100, "/reboot")); !strings.Contains(out, "do|reboot") {
		t.Fatalf("the real group: %s", out)
	}
}

// Command after command from one person: the rest is ignored for a while.
func TestBotFloodIsDropped(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	s := startSession(t, channel{Kind: "telegram", URL: f.srv.URL, Token: tgTok, Chat: "42", Bot: "control", Lang: "en"})
	f.push(t, s)
	var ups []string
	for i := 1; i <= 30; i++ {
		ups = append(ups, msgUpdate(i, 42, 42, "private", "/status"))
	}
	if n := strings.Count(f.push(t, s, ups...), "sendMessage"); n > askLimit {
		t.Fatalf("%d answers to a flood", n)
	}
}

func TestBotWontStopSSH(t *testing.T) {
	for _, n := range []string{"sshd", "ssh.service", "smagent", "SSHD"} {
		if !keepRunning(n) {
			t.Fatal(n)
		}
	}
	if keepRunning("nginx") {
		t.Fatal("nginx")
	}
}
