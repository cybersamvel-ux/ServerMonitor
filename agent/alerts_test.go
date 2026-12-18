package main

import (
	"encoding/base64"
	"testing"
)

func TestValidateRules(t *testing.T) {
	good := []Rule{
		{ID: "r1", Name: "CPU > 90%", Enabled: true, Metric: "cpu", Op: ">", Threshold: 90, ForSeconds: 120},
		{ID: "r2", Name: "Load", Enabled: true, Metric: "load1", Op: ">", Threshold: 8},
		{ID: "r3", Name: "web down", Enabled: true, Metric: "container_down", Target: "web"},
		{ID: "r4", Name: "nginx down", Enabled: false, Metric: "service_down", Target: "nginx"},
	}
	if err := validateRules(good); err != nil {
		t.Fatal(err)
	}
	bad := map[string]Rule{
		"bad id":     {ID: "", Name: "x", Metric: "cpu", Op: ">", Threshold: 1},
		"no name":    {ID: "a", Name: " ", Metric: "cpu", Op: ">", Threshold: 1},
		"bad metric": {ID: "a", Name: "x", Metric: "gpu", Op: ">", Threshold: 1},
		"bad op":     {ID: "a", Name: "x", Metric: "cpu", Op: ">=", Threshold: 1},
		"pct > 100":  {ID: "a", Name: "x", Metric: "disk", Op: ">", Threshold: 101},
		"negative":   {ID: "a", Name: "x", Metric: "load1", Op: ">", Threshold: -1},
		"for":        {ID: "a", Name: "x", Metric: "cpu", Op: ">", Threshold: 1, ForSeconds: -5},
		"no target":  {ID: "a", Name: "x", Metric: "container_down"},
		"bad target": {ID: "a", Name: "x", Metric: "service_down", Target: "--now"},
	}
	for name, r := range bad {
		if err := validateRules([]Rule{r}); err == nil {
			t.Errorf("%s: expected error", name)
		}
	}
	dup := []Rule{good[0], good[0]}
	if err := validateRules(dup); err == nil {
		t.Error("duplicate ids must fail")
	}
}

func TestDecodeRulesArg(t *testing.T) {
	js := `{"rules":[{"id":"r1","name":"CPU","enabled":true,"metric":"cpu","op":">","threshold":90,"forSeconds":60}]}`
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawURLEncoding} {
		rules, err := decodeRulesArg(enc.EncodeToString([]byte(js)))
		if err != nil || len(rules) != 1 || rules[0].Threshold != 90 {
			t.Fatal(rules, err)
		}
	}
	if rules, err := decodeRulesArg(base64.StdEncoding.EncodeToString([]byte(`{"rules":[]}`))); err != nil || rules == nil {
		t.Fatal(rules, err)
	}
	for _, bad := range []string{"!!!", base64.StdEncoding.EncodeToString([]byte("{}")), base64.StdEncoding.EncodeToString([]byte("[1]"))} {
		if _, err := decodeRulesArg(bad); err == nil {
			t.Errorf("expected error for %q", bad)
		}
	}
}

func TestEvaluateRule(t *testing.T) {
	s := Snapshot{CPU: 93.14, Memory: 50, Disk: 85, Swap: 0, Load1: 2.5,
		Containers: map[string]string{"web": "running", "db": "exited"},
		Services:   map[string]string{"nginx.service": "active", "redis.service": "failed"}}
	cases := []struct {
		r          Rule
		known, cnd bool
	}{
		{Rule{Metric: "cpu", Op: ">", Threshold: 90}, true, true},
		{Rule{Metric: "memory", Op: ">", Threshold: 90}, true, false},
		{Rule{Metric: "disk", Op: "<", Threshold: 90}, true, true},
		{Rule{Metric: "load1", Op: ">", Threshold: 2}, true, true},
		{Rule{Metric: "container_down", Target: "web"}, true, false},
		{Rule{Metric: "container_down", Target: "db"}, true, true},
		{Rule{Metric: "container_down", Target: "gone"}, true, true},
		{Rule{Metric: "service_down", Target: "nginx"}, true, false},
		{Rule{Metric: "service_down", Target: "redis.service"}, true, true},
		{Rule{Metric: "service_down", Target: "unknown"}, false, false},
	}
	for i, c := range cases {
		res := evaluateRule(c.r, s)
		if res.Known != c.known || res.Cond != c.cnd {
			t.Errorf("case %d (%+v): got %+v", i, c.r, res)
		}
	}
	if res := evaluateRule(Rule{Metric: "container_down", Target: "web"}, Snapshot{}); res.Known {
		t.Error("nil containers map must be unknown")
	}
	if res := evaluateRule(Rule{Metric: "cpu", Op: ">", Threshold: 90}, s); res.Value != 93.1 {
		t.Errorf("value rounding: %v", res.Value)
	}
}

func TestTrackerForSeconds(t *testing.T) {
	tr := NewTracker()
	r := Rule{ID: "r1", ForSeconds: 120}
	const s = int64(1000)
	steps := []struct {
		at   int64
		cond bool
		want string
	}{
		{0, true, ""},       // pending starts
		{60 * s, true, ""},  // still pending
		{90 * s, false, ""}, // condition cleared: timer reset, nothing fired
		{100 * s, true, ""}, // pending again from 100s
		{205 * s, true, ""}, // 105s elapsed
		{220 * s, true, "firing"},
		{235 * s, true, ""}, // already firing
		{250 * s, false, "resolved"},
		{265 * s, false, ""},
	}
	for i, st := range steps {
		if got := tr.Step(r, st.cond, st.at); got != st.want {
			t.Fatalf("step %d at %d: got %q want %q", i, st.at, got, st.want)
		}
	}
	// forSeconds = 0 fires immediately.
	r0 := Rule{ID: "r0"}
	if got := tr.Step(r0, true, 1); got != "firing" {
		t.Fatalf("immediate: %q", got)
	}
	// Prune drops disabled/removed rules.
	tr.Prune([]Rule{{ID: "r1", Enabled: true}})
	if tr.IsFiring("r0") {
		t.Fatal("r0 should be pruned")
	}
	// Restored firing state does not re-fire.
	tr.SetFiring("r1")
	if got := tr.Step(r, true, 300*s); got != "" {
		t.Fatalf("restored: %q", got)
	}
}

func TestEventsHelpers(t *testing.T) {
	var ev []Event
	for i := 0; i < 250; i++ {
		ev = appendEvents(ev, []Event{{ID: "e", RuleID: "r", TS: int64(i)}})
	}
	if len(ev) != maxEvents || ev[0].TS != 50 || ev[len(ev)-1].TS != 249 {
		t.Fatalf("cap: len=%d first=%d", len(ev), ev[0].TS)
	}
	if f := filterEventsSince(ev, 240); len(f) != 9 {
		t.Fatalf("since: %d", len(f))
	}
	last := lastStates([]Event{{RuleID: "a", State: "firing", TS: 1}, {RuleID: "a", State: "resolved", TS: 2}, {RuleID: "b", State: "firing", TS: 3}})
	if last["a"].State != "resolved" || last["b"].State != "firing" {
		t.Fatalf("%+v", last)
	}
}

func TestEventMessage(t *testing.T) {
	r := Rule{Name: "CPU > 90%", Metric: "cpu", Op: ">", Threshold: 90, ForSeconds: 120}
	if m := eventMessage(r, "firing", evalResult{Value: 93.1}, langRU); m != "CPU загружен на 93% уже 2 мин (порог 90%)" {
		t.Fatalf("%q", m)
	}
	if m := eventMessage(r, "resolved", evalResult{Value: 40}, langRU); m != "CPU загружен на 40%, снова в норме" {
		t.Fatalf("%q", m)
	}
	rc := Rule{Metric: "container_down", Target: "web"}
	if m := eventMessage(rc, "firing", evalResult{Detail: "exited"}, langRU); m != "Контейнер web не работает: exited" {
		t.Fatalf("%q", m)
	}
	if m := eventMessage(Rule{Metric: "load1", Op: ">", Threshold: 4}, "firing", evalResult{Value: 5.25}, langRU); m != "Средняя нагрузка 5,25 (порог 4)" {
		t.Fatalf("%q", m)
	}
}

func TestContainerWildcardRules(t *testing.T) {
	cs := []container{
		{Name: "web", State: "running", Health: "healthy", ExitCode: -1},
		{Name: "api", State: "running", Health: "unhealthy", ExitCode: -1},
		{Name: "job", State: "exited", ExitCode: 0},
		{Name: "worker", State: "exited", ExitCode: 1},
		{Name: "loop", State: "restarting", ExitCode: 2},
	}
	snap := Snapshot{Docker: cs, Usage: map[string]containerUsage{"web": {CPU: 95, Memory: 20}, "api": {CPU: 5, Memory: 91}}}
	tr := NewTracker()
	down := Rule{ID: "d", Name: "Контейнер упал", Enabled: true, Metric: "container_down", Target: "*"}
	ev := stepRule(tr, down, snap, 1)
	if len(ev) != 2 || ev[0].Subject != "loop" || ev[1].Subject != "worker" {
		t.Fatalf("down: %+v", ev)
	}
	if ev[1].Message != "Контейнер worker не работает: код выхода 1" {
		t.Fatalf("msg: %q", ev[1].Message)
	}
	// Same state: nothing new. Worker removed: resolved.
	snap2 := Snapshot{Docker: cs[:3]}
	snap2.Docker = append(snap2.Docker, container{Name: "loop", State: "restarting", ExitCode: 2})
	ev = stepRule(tr, down, snap2, 2)
	if len(ev) != 1 || ev[0].Subject != "worker" || ev[0].State != "resolved" {
		t.Fatalf("resolve on removal: %+v", ev)
	}
	// Unknown docker state changes nothing.
	if ev := stepRule(tr, down, Snapshot{}, 3); len(ev) != 0 {
		t.Fatalf("unknown: %+v", ev)
	}

	unh := Rule{ID: "u", Enabled: true, Metric: "container_unhealthy", Target: "*"}
	ev = stepRule(tr, unh, snap, 1)
	if len(ev) != 1 || ev[0].Subject != "api" || ev[0].Message != "Контейнер api работает, но не проходит проверку здоровья" {
		t.Fatalf("unhealthy: %+v", ev)
	}

	cpu := Rule{ID: "c", Enabled: true, Metric: "container_cpu", Target: "*", Op: ">", Threshold: 90}
	ev = stepRule(tr, cpu, snap, 1)
	if len(ev) != 1 || ev[0].Subject != "web" || ev[0].Message != "Контейнер web загрузил CPU на 95% (порог 90%)" {
		t.Fatalf("cpu: %+v", ev)
	}
	mem := Rule{ID: "m", Enabled: true, Metric: "container_memory", Target: "api", Op: ">", Threshold: 90}
	ev = stepRule(tr, mem, snap, 1)
	if len(ev) != 1 || ev[0].Subject != "" || ev[0].Message != "Контейнер api занял 91% памяти (порог 90%)" {
		t.Fatalf("mem: %+v", ev)
	}

	// lastStates keeps containers of a "*" rule apart.
	last := lastStates([]Event{{RuleID: "d", Subject: "a", State: "firing", TS: 1}, {RuleID: "d", Subject: "b", State: "resolved", TS: 2}})
	if last["d|a"].State != "firing" || last["d|b"].State != "resolved" {
		t.Fatalf("%+v", last)
	}
	if err := validateRules(defaultRules()); err != nil {
		t.Fatal(err)
	}
}

func TestContainerStatusParsing(t *testing.T) {
	if h := healthFromStatus("Up 3 hours (unhealthy)"); h != "unhealthy" {
		t.Fatal(h)
	}
	if h := healthFromStatus("Up 1 second (health: starting)"); h != "starting" {
		t.Fatal(h)
	}
	if c := exitCodeFromStatus("Exited (137) 2 hours ago"); c != 137 {
		t.Fatal(c)
	}
	if c := exitCodeFromStatus("Up 2 days"); c != -1 {
		t.Fatal(c)
	}
	u := parseDockerStats(`{"Name":"web","CPUPerc":"150.00%","MemUsage":"512MiB / 1GiB"}
{"Name":"db","CPUPerc":"1.5%","MemUsage":"1GiB / 7.6GiB"}`, 8*(1<<30), 2)
	if u["web"].CPU != 75 || u["web"].Memory != 50 {
		t.Fatalf("web %+v", u["web"])
	}
	if u["db"].Memory != 12.5 {
		t.Fatalf("db %+v", u["db"])
	}
}

func TestWildcardExclude(t *testing.T) {
	snap := Snapshot{Docker: []container{{Name: "a", State: "dead"}, {Name: "b", State: "dead"}}}
	tr := NewTracker()
	r := Rule{ID: "d", Enabled: true, Metric: "container_down", Target: "*"}
	if ev := stepRule(tr, r, snap, 1); len(ev) != 2 {
		t.Fatalf("%+v", ev)
	}
	// Excluding "a" later resolves its alert and stops tracking it.
	r.Exclude = []string{"a"}
	ev := stepRule(tr, r, snap, 2)
	if len(ev) != 1 || ev[0].Subject != "a" || ev[0].State != "resolved" {
		t.Fatalf("%+v", ev)
	}
	if err := validateRules([]Rule{{ID: "x", Name: "x", Metric: "container_down", Target: "web", Exclude: []string{"a"}}}); err == nil {
		t.Fatal("exclude needs *")
	}
}
