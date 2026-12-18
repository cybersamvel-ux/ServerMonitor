package main

import (
	"testing"
	"time"
)

func TestPeriodStart(t *testing.T) {
	loc := time.UTC
	cases := []struct {
		now  time.Time
		day  int
		want string
	}{
		{time.Date(2026, 12, 17, 10, 0, 0, 0, loc), 1, "2026-12-01"},
		{time.Date(2026, 12, 17, 10, 0, 0, 0, loc), 20, "2026-11-20"},
		{time.Date(2026, 1, 5, 0, 0, 0, 0, loc), 10, "2025-12-10"},
		{time.Date(2026, 3, 10, 0, 0, 0, 0, loc), 10, "2026-03-10"},
	}
	for _, c := range cases {
		if got := periodStart(c.now, c.day).Format("2006-01-02"); got != c.want {
			t.Errorf("%v day %d: %s, want %s", c.now, c.day, got, c.want)
		}
	}
}

func TestParseNetDev(t *testing.T) {
	in := `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:  1000      10    0    0    0     0          0         0     1000      10    0    0    0     0       0          0
  eth0: 5000000   4000    0    0    0     0          0         0  2000000    3000    0    0    0     0       0          0
`
	d := parseNetDev(in)
	if d["eth0"].Rx != 5000000 || d["eth0"].Tx != 2000000 || d["lo"].Rx != 1000 {
		t.Fatalf("%+v", d)
	}
}

func TestTrafficAdvance(t *testing.T) {
	loc := time.UTC
	t0 := time.Date(2026, 12, 31, 23, 59, 30, 0, loc)
	var s trafficState
	s.advance("eth0", ifaceCounters{1000, 500}, t0, 1)
	if s.Rx != 0 || s.LastRx != 1000 {
		t.Fatalf("first look must not count: %+v", s)
	}
	s.advance("eth0", ifaceCounters{3000, 1500}, t0.Add(15*time.Second), 1)
	if s.Rx != 2000 || s.Tx != 1000 || s.RateRx < 133 || s.RateRx > 134 {
		t.Fatalf("delta: %+v", s)
	}
	// Reboot: counters start from zero again; and a new month begins.
	s.advance("eth0", ifaceCounters{400, 100}, t0.Add(60*time.Second), 1)
	if s.PeriodStart != "2027-01-01" || s.PrevRx != 2000 || s.Rx != 400 || s.Tx != 100 {
		t.Fatalf("reboot + rollover: %+v", s)
	}
	if len(s.Days) != 2 || s.Days[1].Date != "2027-01-01" || s.Days[1].Rx != 400 {
		t.Fatalf("days: %+v", s.Days)
	}
	// Interface change: just re-anchor.
	s.advance("eth1", ifaceCounters{9e9, 9e9}, t0.Add(75*time.Second), 1)
	if s.Rx != 400 || s.Iface != "eth1" {
		t.Fatalf("iface change: %+v", s)
	}
}

func TestNetRules(t *testing.T) {
	snap := Snapshot{Net: &netSnap{InMbit: 950, OutMbit: 20, UsagePct: 95, QuotaPct: -1}}
	if r := evaluateRule(Rule{Metric: "net_in", Op: ">", Threshold: 800}, snap); !r.Known || !r.Cond {
		t.Fatalf("net_in: %+v", r)
	}
	if r := evaluateRule(Rule{Metric: "traffic_quota", Op: ">", Threshold: 90}, snap); r.Known {
		t.Fatalf("no quota must be unknown: %+v", r)
	}
	if r := evaluateRule(Rule{Metric: "net_out", Op: ">", Threshold: 1}, Snapshot{}); r.Known {
		t.Fatal("nil net must be unknown")
	}
	r := Rule{Metric: "traffic_quota", Op: ">", Threshold: 90}
	if m := eventMessage(r, "firing", evalResult{Value: 92, Detail: "920 ГБ из 1 ТБ"}, langRU); m != "Израсходовано 92% трафика: 920 ГБ из 1 ТБ (порог 90%)" {
		t.Fatalf("%q", m)
	}
	if m := eventMessage(Rule{Metric: "net_in", Op: ">", Threshold: 800, ForSeconds: 300}, "firing", evalResult{Value: 950}, langRU); m != "Входящий трафик 950 Мбит/с уже 5 мин (порог 800 Мбит/с)" {
		t.Fatalf("%q", m)
	}
	if err := validateRules([]Rule{{ID: "n", Name: "n", Metric: "net_in", Op: ">", Threshold: 900}}); err != nil {
		t.Fatal(err)
	}
	if err := validateRules([]Rule{{ID: "n", Name: "n", Metric: "net_usage", Op: ">", Threshold: 120}}); err == nil {
		t.Fatal("percent over 100 must fail")
	}
}
