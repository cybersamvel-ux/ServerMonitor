package main

import (
	"net"
	"testing"
	"time"
)

func TestDigestSlots(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/Moscow")
	at := func(d, h, m int) time.Time { return time.Date(2026, 12, d, h, m, 0, 0, loc) } // 17 Dec 2026 = Thu
	day := digestCfg{Every: "day", At: 9 * 60, TZ: "Europe/Moscow"}
	if got := day.lastSlot(at(17, 8, 59)); !got.Equal(at(16, 9, 0)) {
		t.Errorf("before 9: %v", got)
	}
	if got := day.lastSlot(at(17, 9, 0)); !got.Equal(at(17, 9, 0)) {
		t.Errorf("at 9: %v", got)
	}
	if !dueDigest(day, at(16, 9, 0).Unix(), at(17, 9, 1)) {
		t.Error("should be due")
	}
	if dueDigest(day, at(17, 9, 1).Unix(), at(17, 9, 2)) {
		t.Error("sent twice")
	}
	if dueDigest(day, 0, at(17, 13, 0)) {
		t.Error("stale slot should be skipped")
	}
	week := digestCfg{Every: "week", At: 10 * 60, Weekday: 1, TZ: "Europe/Moscow"} // Monday
	if got := week.lastSlot(at(17, 12, 0)); !got.Equal(at(14, 10, 0)) {
		t.Errorf("week: %v", got)
	}
}

func TestParseDigestArgs(t *testing.T) {
	c, err := parseDigestArgs([]string{"week", "09:30", "mon", "Europe/Moscow"})
	if err != nil || c.At != 570 || c.Weekday != 1 || c.TZ != "Europe/Moscow" {
		t.Fatalf("%+v %v", c, err)
	}
	for _, bad := range [][]string{{"day"}, {"day", "25:00"}, {"week", "09:00"}, {"week", "09:00", "xx"}, {"month", "09:00"}, {"day", "09:00", "Nowhere/City"}} {
		if _, err := parseDigestArgs(bad); err == nil {
			t.Errorf("%v accepted", bad)
		}
	}
}

func TestReminders(t *testing.T) {
	firing := map[string]*firingAlert{
		"a": {Event: Event{RuleID: "a"}, LastSent: 0},
		"b": {Event: Event{RuleID: "b"}, LastSent: 0},
	}
	still := func(k string) bool { return k == "a" }
	if due := dueReminders(firing, still, 0, 60*60_000); due != nil {
		t.Fatal("off but due")
	}
	due := dueReminders(firing, still, 30, 10*60_000)
	if len(due) != 0 || len(firing) != 1 {
		t.Fatalf("early: %d, map %d", len(due), len(firing))
	}
	due = dueReminders(firing, still, 30, 30*60_000)
	if len(due) != 1 || due[0].Repeats != 1 {
		t.Fatalf("due: %+v", due)
	}
	if due = dueReminders(firing, still, 30, 40*60_000); len(due) != 0 {
		t.Fatal("repeated too soon")
	}
}

func TestHostDown(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skip(err)
	}
	addr := ln.Addr().String()
	if r := dialHost(addr); !r.OK {
		t.Fatalf("open port: %+v", r)
	}
	ln.Close()
	if r := dialHost(addr); r.OK || r.Error == "" {
		t.Fatalf("closed port: %+v", r)
	}
	for _, v := range []string{"1.2.3.4:22", "example.com:2222", "[::1]:22"} {
		if !validHostPort(v) {
			t.Errorf("%s rejected", v)
		}
	}
	for _, v := range []string{"1.2.3.4", ":22", "a b:22", "h:0", "h:70000"} {
		if validHostPort(v) {
			t.Errorf("%s accepted", v)
		}
	}
	if err := validateRules([]Rule{{ID: "x", Name: "B", Enabled: true, Metric: "host_down", Target: "10.0.0.1:22", ForSeconds: 60}}); err != nil {
		t.Fatal(err)
	}
}

func TestPushCategory(t *testing.T) {
	for _, c := range []struct{ m, s, want string }{
		{"container_down", "firing", "container"}, {"service_down", "firing", "service"},
		{"disk", "firing", "alert"}, {"login_new", "info", "alert"}, {"disk", "resolved", ""},
	} {
		if got := pushCategory(c.m, c.s); got != c.want {
			t.Errorf("%s/%s = %q", c.m, c.s, got)
		}
	}
}
