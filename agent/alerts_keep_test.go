package main

import "testing"

func TestAppendEventsKeepsFiring(t *testing.T) {
	var ev []Event
	ev = appendEvents(ev, []Event{{ID: "old", RuleID: "disk", State: "firing", TS: 1}})
	for i := 0; i < maxEvents+50; i++ {
		st := "firing"
		if i%2 == 1 {
			st = "resolved"
		}
		ev = appendEvents(ev, []Event{{ID: newEventID(int64(i)), RuleID: "cpu", State: st, TS: int64(10 + i)}})
	}
	if len(ev) != maxEvents+1 || ev[0].ID != "old" {
		t.Fatalf("len %d first %+v", len(ev), ev[0])
	}
	if lastStates(ev)["disk"].State != "firing" {
		t.Fatal("disk alert lost")
	}
	// Once resolved, the old firing event may go.
	ev = appendEvents(ev, []Event{{ID: "res", RuleID: "disk", State: "resolved", TS: 999}})
	ev = appendEvents(ev, []Event{{ID: "x", RuleID: "cpu", State: "resolved", TS: 1000}})
	if ev[0].ID == "old" || len(ev) != maxEvents {
		t.Fatalf("not trimmed: len %d first %s", len(ev), ev[0].ID)
	}
}

func TestPruneReportsFiring(t *testing.T) {
	tr := NewTracker()
	tr.SetFiring("a")
	tr.SetFiring("b|web")
	tr.StepKey("c", 60, true, 0) // pending, not firing
	gone := tr.Prune([]Rule{{ID: "a", Enabled: true}, {ID: "b", Enabled: false}})
	if len(gone) != 1 || gone[0] != "b|web" {
		t.Fatalf("gone %v", gone)
	}
	e := ruleOffEvent("b|web", &firingAlert{Event: Event{RuleName: "Web down"}}, 5)
	if e.RuleID != "b" || e.Subject != "web" || e.State != "resolved" || e.RuleName != "Web down" {
		t.Fatalf("event %+v", e)
	}
}
