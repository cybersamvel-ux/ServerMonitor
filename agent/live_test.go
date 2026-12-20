package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestLiveReport(t *testing.T) {
	got := make(chan liveReport, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/live/report" || r.Header.Get("Authorization") != "Bearer smr_x" {
			t.Errorf("%s %s", r.URL.Path, r.Header.Get("Authorization"))
		}
		var rep liveReport
		_ = json.NewDecoder(r.Body).Decode(&rep)
		got <- rep
		_, _ = w.Write([]byte(`{"off":["apns:aa","apns:bb"]}`))
	}))
	defer srv.Close()

	r := liveReport{Phones: map[string]string{"apns:aa": "s1"}, CPU: 5, Alerts: []liveAlert{{RU: "а", EN: "a"}}}
	off := sendLive(&relayCfg{URL: srv.URL + "/v1/relay", Secret: "smr_x"}, r)
	if rep := <-got; rep.Phones["apns:aa"] != "s1" || len(rep.Alerts) != 1 || len(off) != 1 || off[0] != "apns:aa" {
		t.Fatalf("%+v %v", rep, off) // apns:bb wasn't in this report: not this relay's to stop
	}
	// Someone's own relay at another path gets nothing.
	if off := sendLive(&relayCfg{URL: srv.URL + "/push"}, r); off != nil || len(got) != 0 {
		t.Fatal("sent to a foreign relay")
	}
}

func TestLivePhones(t *testing.T) {
	f := pushFile{
		Tokens: []string{"a", "b", "c"},
		Live:   map[string]bool{"a": true, "b": true, "gone": true},
		Phones: map[string]phoneInfo{"a": {ID: "s1"}, "c": {ID: "s3"}, "gone": {ID: "s4"}},
	}
	if p := livePhones(f); len(p) != 1 || p["a"] != "s1" {
		t.Fatalf("%v", p)
	}
}

func TestLiveAlertsOnlyFiring(t *testing.T) {
	d := &daemon{tracker: NewTracker()}
	d.track([]Event{
		{RuleID: "r1", State: "firing", Message: "диск", MessageEn: "disk", TS: 1},
		{RuleID: "r2", State: "firing", Message: "цп", TS: 1},
	}, time.Now().UnixMilli())
	d.tracker.SetFiring("r1")
	if a := d.liveAlerts(); len(a) != 1 || a[0].RU != "диск" || a[0].EN != "disk" {
		t.Fatalf("%+v", a)
	}
}
