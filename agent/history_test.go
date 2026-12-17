package main

import (
	"path/filepath"
	"testing"
	"time"
)

func TestHistoryStoreAndSummary(t *testing.T) {
	stateDir = filepath.Join(t.TempDir(), "state")
	base := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	// 2 hours of points every 5 min, with a 1-hour hole in the middle.
	for m := 0; m <= 180; m += 5 {
		if m > 60 && m < 120 {
			continue
		}
		ts := base.Add(time.Duration(m) * time.Minute)
		cpu := 10.0
		if m == 30 {
			cpu = 90
		}
		if err := appendHistory(ts, histPoint{float64(ts.Unix()), cpu, cpu + 5, 50, 40, 0.5, 1000, 500}); err != nil {
			t.Fatal(err)
		}
	}
	now := base.Add(180 * time.Minute)
	pts := readHistory(base.Add(-time.Hour))
	if len(pts) != 26 {
		t.Fatalf("points: %d", len(pts))
	}
	s := summarize(pts, now)
	if len(s.Downtimes) != 1 || s.Downtimes[0].From != base.Add(60*time.Minute).Unix() {
		t.Fatalf("downtimes: %+v", s.Downtimes)
	}
	if s.UptimePct < 70 || s.UptimePct > 72 {
		t.Errorf("uptime %.2f", s.UptimePct)
	}
	if s.CPUPeak.V != 95 || s.CPUPeak.TS != base.Add(30*time.Minute).Unix() {
		t.Errorf("peak %+v", s.CPUPeak)
	}
	if s.RxBytes <= 0 || s.TxBytes*2 != s.RxBytes {
		t.Errorf("traffic %v %v", s.RxBytes, s.TxBytes)
	}
	// Agent silent for 30 minutes now: counts as downtime too.
	if s2 := summarize(pts, now.Add(30*time.Minute)); len(s2.Downtimes) != 2 {
		t.Errorf("tail: %+v", s2.Downtimes)
	}
	ds := downsample(pts, 5)
	if len(ds) > 5 || ds[len(ds)-1][0] != pts[len(pts)-1][0] {
		t.Fatalf("downsample %v", ds)
	}
	if ds[1][2] != 95 {
		t.Errorf("peak lost in downsample: %v", ds)
	}
	// Pruning: a 40-day-old file disappears.
	appendHistory(base.AddDate(0, 0, -40), histPoint{1})
	appendHistory(base, histPoint{float64(base.Unix())})
	if p := readHistory(base.AddDate(0, 0, -60)); len(p) != 27 {
		t.Errorf("after prune: %d", len(p))
	}
}
