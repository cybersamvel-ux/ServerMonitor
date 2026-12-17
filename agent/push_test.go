package main

import (
	"testing"
	"time"
)

func TestQuietHours(t *testing.T) {
	q := quietHours{Start: 23 * 60, End: 8 * 60, TZ: "Europe/Moscow"}
	at := func(h, m int) time.Time {
		loc, _ := time.LoadLocation("Europe/Moscow")
		return time.Date(2026, 12, 17, h, m, 0, 0, loc)
	}
	for _, c := range []struct {
		h, m int
		want bool
	}{{23, 0, true}, {2, 30, true}, {7, 59, true}, {8, 0, false}, {12, 0, false}, {22, 59, false}} {
		if got := q.active(at(c.h, c.m)); got != c.want {
			t.Errorf("%02d:%02d: got %v", c.h, c.m, got)
		}
	}
	day := quietHours{Start: 13 * 60, End: 14 * 60, TZ: "+180"}
	if !day.active(time.Date(2026, 12, 17, 10, 30, 0, 0, time.UTC)) { // 13:30 at +3
		t.Error("fixed offset")
	}
}

func TestMuteAndQuietPersist(t *testing.T) {
	old := configDir
	configDir = t.TempDir()
	defer func() { configDir = old }()

	tok, other := "ExponentPushToken[a]", "ExponentPushToken[b]"
	if err := saveTokens([]string{tok, other}); err != nil {
		t.Fatal(err)
	}
	f, _ := loadPush()
	f.MuteUntil = 123
	f.Quiet = map[string]quietHours{tok: {Start: 0, End: 60, TZ: "UTC"}, other: {Start: 1, End: 2}}
	if err := savePush(f); err != nil {
		t.Fatal(err)
	}
	// Dropping a token keeps mute and the other token's quiet hours.
	if err := saveTokens([]string{tok}); err != nil {
		t.Fatal(err)
	}
	f, _ = loadPush()
	if f.MuteUntil != 123 || len(f.Quiet) != 1 || f.Quiet[tok].End != 60 {
		t.Fatalf("lost settings: %+v", f)
	}

	now := time.Date(2026, 12, 17, 0, 30, 0, 0, time.UTC)
	f.Tokens = []string{tok, other}
	msgs := alertMessages(f, now, func(lang) (string, string) { return "t", "b" }, "r", false)
	if msgs[0].Sound != "" || msgs[0].InterruptionLevel != "passive" || msgs[1].Sound != "default" {
		t.Fatalf("quiet: %+v", msgs)
	}
	if m := alertMessages(f, now, func(lang) (string, string) { return "t", "b" }, "r", true); m[0].Sound != "default" || m[0].InterruptionLevel != "" {
		t.Fatalf("critical must ring: %+v", m)
	}
}
