package main

import "testing"

// Clearing the history leaves the problems that are still going on.
func TestClearEventsKeepsFiring(t *testing.T) {
	old := stateDir
	stateDir = t.TempDir()
	t.Cleanup(func() { stateDir = old })
	ev := []Event{
		{ID: "1", RuleID: "cpu", State: "firing", TS: 1},
		{ID: "2", RuleID: "cpu", State: "resolved", TS: 2},
		{ID: "3", RuleID: "down", Subject: "web", State: "firing", TS: 3},
		{ID: "4", RuleID: "login", State: "info", TS: 4},
	}
	if err := saveEvents(ev); err != nil {
		t.Fatal(err)
	}
	if err := clearEvents(); err != nil {
		t.Fatal(err)
	}
	got, err := loadEvents()
	if err != nil || len(got) != 1 || got[0].ID != "3" {
		t.Fatalf("got %+v, %v", got, err)
	}
}
