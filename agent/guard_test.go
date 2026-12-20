package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFileGuard(t *testing.T) {
	tempDirs(t)
	p := filepath.Join(t.TempDir(), "smagent")
	os.WriteFile(p, []byte("v1"), 0o755)
	now := time.Now()
	g := &fileGuard{hashes: map[string]string{p: fileHash(p)}, at: now}
	if ev := g.tick(now.Add(time.Minute)); len(ev) != 0 {
		t.Fatal("looked before its time")
	}
	os.WriteFile(p, []byte("evil"), 0o755)
	ev := g.tick(now.Add(guardEvery))
	if len(ev) != 1 || ev[0].Metric != "agent_changed" || !criticalMetrics[ev[0].Metric] {
		t.Fatalf("%+v", ev)
	}
	if ev := g.tick(now.Add(2 * guardEvery)); len(ev) != 0 {
		t.Fatal("told twice")
	}
	// Its own update: no alarm.
	noteSelfUpdate()
	os.WriteFile(p, []byte("v2"), 0o755)
	if ev := g.tick(time.Now().Add(guardEvery)); len(ev) != 0 {
		t.Fatalf("own update: %+v", ev)
	}
	os.Remove(p)
	g.at = time.Time{}
	os.Chtimes(selfUpdatePath(), now.Add(-time.Hour), now.Add(-time.Hour))
	if ev := g.tick(time.Now()); len(ev) != 1 || ev[0].Message[:len("Удалён")] != "Удалён" {
		t.Fatalf("deleted: %+v", ev)
	}
}

func TestBeatGoesToEachAccountWithItsOwnPhones(t *testing.T) {
	tempDirs(t)
	got := make(chan beatReport, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/agent/beat" {
			t.Errorf("%s", r.URL.Path)
		}
		var b beatReport
		_ = json.NewDecoder(r.Body).Decode(&b)
		b.Agent = r.Header.Get("Authorization") + " " + b.Agent
		got <- b
	}))
	defer srv.Close()
	a := relayCfg{URL: srv.URL + "/v1/relay", Secret: "smr_aaaaaaaaaaaaaaaa"}
	b := relayCfg{URL: srv.URL + "/v1/relay", Secret: "smr_bbbbbbbbbbbbbbbb"}
	if err := savePush(pushFile{Tokens: []string{"fcm:a", "fcm:b"}}); err != nil {
		t.Fatal(err)
	}
	if err := saveTransport(transportFile{Phones: map[string]relayCfg{"fcm:a": a, "fcm:b": b}}); err != nil {
		t.Fatal(err)
	}
	d := &daemon{host: "web1"}
	d.beat(time.Now(), "stopped", 5*time.Second)
	for range 2 {
		r := <-got
		if r.Stop != "stopped" || len(r.Silent) != 1 || len(r.Stopped) != 1 || len(r.Back) != 1 {
			t.Fatalf("%+v", r)
		}
		want := map[string]string{"Bearer " + a.Secret: "fcm:a", "Bearer " + b.Secret: "fcm:b"}
		auth := r.Agent[:len(r.Agent)-33]
		if r.Silent[0].To != want[auth] {
			t.Fatalf("%s got %s", auth, r.Silent[0].To)
		}
	}
	// Muted for maintenance: only "back" goes.
	f, _ := loadPush()
	f.MuteUntil = time.Now().Add(time.Hour).Unix()
	savePush(f)
	d.beat(time.Now(), "", 5*time.Second)
	if r := <-got; len(r.Silent) != 0 || len(r.Stopped) != 0 || len(r.Back) != 1 {
		t.Fatalf("muted: %+v", r)
	}
	<-got
}
