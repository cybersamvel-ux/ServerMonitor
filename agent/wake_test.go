package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestDueWakes(t *testing.T) {
	a, b := "ExponentPushToken[a]", "ExponentPushToken[b]"
	f := pushFile{Tokens: []string{a, b}, Wake: map[string]int{a: 40}, Phones: map[string]phoneInfo{a: {ID: "s1", Name: "x"}}}
	last := map[string]time.Time{}
	t0 := time.Unix(1_000_000, 0)
	if m := dueWakes(f, last, t0); len(m) != 0 {
		t.Fatalf("a restart must not send at once: %+v", m)
	}
	if m := dueWakes(f, last, t0.Add(39*time.Minute)); len(m) != 0 {
		t.Fatalf("too early: %+v", m)
	}
	m := dueWakes(f, last, t0.Add(40*time.Minute))
	if len(m) != 1 || m[0].To != a || m[0].Data.ServerID != "s1" {
		t.Fatalf("due: %+v", m)
	}
	if m := dueWakes(f, last, t0.Add(41*time.Minute)); len(m) != 0 {
		t.Fatalf("twice: %+v", m)
	}
}

// What really goes to Expo: nothing that could be shown.
func TestWakeIsSilent(t *testing.T) {
	var body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		body = string(b)
		_, _ = w.Write([]byte(`{"data":[{"status":"ok"}]}`))
	}))
	defer srv.Close()
	old := pushEndpoint
	pushEndpoint = srv.URL
	defer func() { pushEndpoint = old }()

	tok := "ExponentPushToken[a]"
	f := pushFile{Tokens: []string{tok}, Wake: map[string]int{tok: 20}}
	t0 := time.Unix(1_000_000, 0)
	msgs := dueWakes(f, map[string]time.Time{tok: t0}, t0.Add(time.Hour))
	if n, _, err := sendPush(msgs); n != 1 || err != nil {
		t.Fatal(n, err)
	}
	for _, k := range []string{`"title"`, `"body"`, `"sound"`, `"categoryId"`} {
		if strings.Contains(body, k) {
			t.Errorf("%s in a silent push: %s", k, body)
		}
	}
	if !strings.Contains(body, `"contentAvailable":true`) || !strings.Contains(body, `"wake":true`) {
		t.Errorf("not a wake: %s", body)
	}

	msgs[0].To = "fcm:x"
	raw, _ := json.Marshal(fcmMessage(msgs[0]))
	if strings.Contains(string(raw), `"notification"`) || !strings.Contains(string(raw), `"content-available":1`) {
		t.Errorf("fcm: %s", raw)
	}
}

func TestWakeSettings(t *testing.T) {
	old := configDir
	configDir = t.TempDir()
	defer func() { configDir = old }()
	tok := "ExponentPushToken[a]"
	for _, bad := range [][]string{{}, {tok}, {tok, "5"}, {tok, "x"}, {"nope", "20"}} {
		if _, err := cmdPushLocked("wake", bad); err == nil {
			t.Errorf("accepted %v", bad)
		}
	}
	if err := savePush(pushFile{Tokens: []string{tok}, Wake: map[string]int{tok: 20, "ExponentPushToken[gone]": 20}}); err != nil {
		t.Fatal(err)
	}
	if f, _ := loadPush(); len(f.Wake) != 1 || f.Wake[tok] != 20 {
		t.Fatalf("%+v", f.Wake)
	}
	if err := saveTokens([]string{}); err != nil {
		t.Fatal(err)
	}
	if f, _ := loadPush(); f.Wake != nil {
		t.Fatalf("a removed phone is still woken: %+v", f.Wake)
	}
}
