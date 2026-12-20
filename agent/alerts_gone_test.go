package main

import "testing"

func siteSnap(results map[string]siteResult, watched ...string) Snapshot {
	w := map[string]bool{}
	for _, n := range watched {
		w[n] = true
	}
	return Snapshot{Sites: results, SitesWatched: w}
}

func TestRemovedSiteEndsItsAlertWithoutPush(t *testing.T) {
	all := Rule{ID: "default-site-down", Enabled: true, Metric: "site_down", Target: AnyContainer}
	one := Rule{ID: "shop", Enabled: true, Metric: "site_down", Target: "shop.example"}
	tr := NewTracker()
	down := map[string]siteResult{"shop.example": {OK: false, Error: "timeout"}}
	for _, r := range []Rule{all, one} {
		if ev := stepRule(tr, r, siteSnap(down, "shop.example"), 1000); len(ev) != 1 || ev[0].State != "firing" {
			t.Fatalf("%s: want firing, got %+v", r.ID, ev)
		}
	}
	// The last site is removed: the list is empty, not unknown.
	for _, r := range []Rule{all, one} {
		ev := stepRule(tr, r, siteSnap(map[string]siteResult{}), 2000)
		if len(ev) != 1 || ev[0].State != "resolved" || !ev[0].Quiet {
			t.Fatalf("%s: want a quiet resolve, got %+v", r.ID, ev)
		}
	}
	if len(tr.states) != 0 && (tr.IsFiring("shop") || tr.IsFiring("default-site-down|shop.example")) {
		t.Fatal("still firing")
	}
}

func TestSiteStillListedButNotCheckedStaysFiring(t *testing.T) {
	all := Rule{ID: "default-site-down", Enabled: true, Metric: "site_down", Target: AnyContainer}
	tr := NewTracker()
	stepRule(tr, all, siteSnap(map[string]siteResult{"a": {OK: false}}, "a"), 0)
	if ev := stepRule(tr, all, siteSnap(map[string]siteResult{}, "a"), 60_000); len(ev) != 0 {
		t.Fatalf("a site without a fresh result is not gone: %+v", ev)
	}
	if !tr.IsFiring("default-site-down|a") {
		t.Fatal("should still be firing")
	}
}

func TestAlertThatCannotBeCheckedIsClosedAfterAWhile(t *testing.T) {
	svc := Rule{ID: "nginx", Enabled: true, Metric: "service_down", Target: "nginx"}
	tr := NewTracker()
	stepRule(tr, svc, Snapshot{Services: map[string]string{"nginx.service": "failed"}}, 0)
	if !tr.IsFiring("nginx") {
		t.Fatal("want firing")
	}
	// The service was removed: there is no state for it any more.
	stepRule(tr, svc, Snapshot{Services: map[string]string{}}, 1000)
	if got := tr.Stale(1000 + staleAfter - 1); len(got) != 0 {
		t.Fatalf("too early: %v", got)
	}
	if got := tr.Stale(1000 + staleAfter); len(got) != 1 || got[0] != "nginx" {
		t.Fatalf("want nginx closed, got %v", got)
	}
	if tr.IsFiring("nginx") {
		t.Fatal("still firing")
	}
	e := staleEvent("nginx", nil, 5)
	if e.State != "resolved" || e.MessageEn != "No longer checked" {
		t.Fatalf("%+v", e)
	}
}

func TestCheckedAgainInTimeKeepsTheAlert(t *testing.T) {
	svc := Rule{ID: "nginx", Enabled: true, Metric: "service_down", Target: "nginx"}
	tr := NewTracker()
	failed := Snapshot{Services: map[string]string{"nginx.service": "failed"}}
	stepRule(tr, svc, failed, 0)
	stepRule(tr, svc, Snapshot{}, 1000)
	stepRule(tr, svc, failed, 2000)
	if got := tr.Stale(staleAfter * 2); len(got) != 0 || !tr.IsFiring("nginx") {
		t.Fatalf("a short gap must not close it: %v", got)
	}
}
