package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

const maxEvents = 200

type Rule struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Enabled    bool    `json:"enabled"`
	Metric     string  `json:"metric"`
	Op         string  `json:"op,omitempty"`
	Threshold  float64 `json:"threshold"`
	ForSeconds int     `json:"forSeconds"`
	Target     string  `json:"target,omitempty"`
}

type rulesFile struct {
	Rules []Rule `json:"rules"`
}

type Event struct {
	ID       string  `json:"id"`
	RuleID   string  `json:"ruleId"`
	RuleName string  `json:"ruleName"`
	State    string  `json:"state"` // firing | resolved
	Value    float64 `json:"value"`
	TS       int64   `json:"ts"`
	Message  string  `json:"message"`
}

var percentMetrics = map[string]bool{"cpu": true, "memory": true, "disk": true, "swap": true}

func isNumericMetric(m string) bool { return percentMetrics[m] || m == "load1" }

// validateRules checks a rule set; returns a BAD_ARGS error describing the first problem.
func validateRules(rules []Rule) error {
	if len(rules) > 100 {
		return badArgs("Слишком много правил (максимум 100)")
	}
	ids := map[string]bool{}
	for i, r := range rules {
		where := fmt.Sprintf("Правило #%d", i+1)
		if !reRuleID.MatchString(r.ID) {
			return badArgs("%s: некорректный id %q", where, r.ID)
		}
		if ids[r.ID] {
			return badArgs("%s: повторяющийся id %q", where, r.ID)
		}
		ids[r.ID] = true
		if strings.TrimSpace(r.Name) == "" || len([]rune(r.Name)) > 100 {
			return badArgs("%s: имя должно быть от 1 до 100 символов", where)
		}
		if r.ForSeconds < 0 || r.ForSeconds > 86400 {
			return badArgs("%s: forSeconds должен быть от 0 до 86400", where)
		}
		switch {
		case isNumericMetric(r.Metric):
			if r.Op != ">" && r.Op != "<" {
				return badArgs("%s: op должен быть \">\" или \"<\"", where)
			}
			if math.IsNaN(r.Threshold) || math.IsInf(r.Threshold, 0) || r.Threshold < 0 {
				return badArgs("%s: некорректный порог", where)
			}
			if percentMetrics[r.Metric] && r.Threshold > 100 {
				return badArgs("%s: порог в процентах должен быть от 0 до 100", where)
			}
		case r.Metric == "container_down":
			if !validContainer(r.Target) {
				return badArgs("%s: укажите корректное имя контейнера в target", where)
			}
		case r.Metric == "service_down":
			if !validService(r.Target) {
				return badArgs("%s: укажите корректное имя сервиса в target", where)
			}
		default:
			return badArgs("%s: неизвестная метрика %q", where, r.Metric)
		}
	}
	return nil
}

// decodeRulesArg decodes base64(JSON {"rules":[...]}), tolerant to padding/URL alphabet.
func decodeRulesArg(arg string) ([]Rule, error) {
	arg = strings.TrimSpace(arg)
	var raw []byte
	var err error
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if raw, err = enc.DecodeString(arg); err == nil {
			break
		}
	}
	if err != nil {
		return nil, badArgs("Аргумент должен быть base64(JSON)")
	}
	var f struct {
		Rules *[]Rule `json:"rules"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, badArgs("Некорректный JSON правил: %v", err)
	}
	if f.Rules == nil {
		return nil, badArgs("В JSON нет поля rules")
	}
	rules := *f.Rules
	if rules == nil {
		rules = []Rule{}
	}
	return rules, validateRules(rules)
}

func loadRules() ([]Rule, error) {
	b, err := os.ReadFile(alertsPath())
	if errors.Is(err, fs.ErrNotExist) {
		return []Rule{}, nil
	}
	if err != nil {
		return nil, err
	}
	var f rulesFile
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, fmt.Errorf("повреждён %s: %v", alertsPath(), err)
	}
	if f.Rules == nil {
		f.Rules = []Rule{}
	}
	return f.Rules, nil
}

// ---------- events ----------

func loadEvents() ([]Event, error) {
	b, err := os.ReadFile(eventsPath())
	if errors.Is(err, fs.ErrNotExist) {
		return []Event{}, nil
	}
	if err != nil {
		return nil, err
	}
	var ev []Event
	if err := json.Unmarshal(b, &ev); err != nil {
		return []Event{}, nil // corrupted state: start over
	}
	return ev, nil
}

// appendEvents appends and keeps the last maxEvents.
func appendEvents(existing, add []Event) []Event {
	all := append(existing, add...)
	if len(all) > maxEvents {
		all = all[len(all)-maxEvents:]
	}
	return all
}

func saveEvents(ev []Event) error {
	if err := ensureStateDir(); err != nil {
		return err
	}
	return writeJSONAtomic(eventsPath(), ev, 0o644)
}

func filterEventsSince(ev []Event, since int64) []Event {
	res := []Event{}
	for _, e := range ev {
		if e.TS > since {
			res = append(res, e)
		}
	}
	return res
}

var eventSeq atomic.Int64

func newEventID(ts int64) string {
	return "e" + strconv.FormatInt(ts, 36) + strconv.FormatInt(eventSeq.Add(1), 36)
}

// ---------- evaluation ----------

// Snapshot is the input for rule evaluation. Nil maps mean "unknown" (rule is skipped).
type Snapshot struct {
	CPU, Memory, Disk, Swap, Load1 float64
	Containers                     map[string]string // name and short id -> state
	Services                       map[string]string // normalized unit name -> active state
}

// evalResult: Known=false means the value could not be determined (state is left unchanged).
type evalResult struct {
	Known  bool
	Cond   bool
	Value  float64
	Detail string // state of container/service
}

func evaluateRule(r Rule, s Snapshot) evalResult {
	var v float64
	switch r.Metric {
	case "cpu":
		v = s.CPU
	case "memory":
		v = s.Memory
	case "disk":
		v = s.Disk
	case "swap":
		v = s.Swap
	case "load1":
		v = s.Load1
	case "container_down":
		if s.Containers == nil {
			return evalResult{}
		}
		st, ok := s.Containers[r.Target]
		if !ok {
			st = "not found"
		}
		down := st != "running"
		return evalResult{Known: true, Cond: down, Value: b2f(down), Detail: st}
	case "service_down":
		if s.Services == nil {
			return evalResult{}
		}
		st, ok := s.Services[normalizeService(r.Target)]
		if !ok {
			return evalResult{}
		}
		down := st != "active"
		return evalResult{Known: true, Cond: down, Value: b2f(down), Detail: st}
	default:
		return evalResult{}
	}
	cond := false
	switch r.Op {
	case ">":
		cond = v > r.Threshold
	case "<":
		cond = v < r.Threshold
	}
	return evalResult{Known: true, Cond: cond, Value: round1(v), Detail: ""}
}

func b2f(b bool) float64 {
	if b {
		return 1
	}
	return 0
}

// ruleState tracks forSeconds pending timers and firing status for a rule.
type ruleState struct {
	PendingSince int64 // ms, 0 = not pending
	Firing       bool
}

// Tracker evaluates rule transitions over time.
type Tracker struct {
	states map[string]*ruleState
}

func NewTracker() *Tracker { return &Tracker{states: map[string]*ruleState{}} }

// Step feeds one evaluation and returns "firing", "resolved" or "".
func (t *Tracker) Step(r Rule, cond bool, now int64) string {
	st := t.states[r.ID]
	if st == nil {
		st = &ruleState{}
		t.states[r.ID] = st
	}
	if cond {
		if st.Firing {
			return ""
		}
		if st.PendingSince == 0 {
			st.PendingSince = now
		}
		if now-st.PendingSince >= int64(r.ForSeconds)*1000 {
			st.Firing = true
			st.PendingSince = 0
			return "firing"
		}
		return ""
	}
	st.PendingSince = 0
	if st.Firing {
		st.Firing = false
		return "resolved"
	}
	return ""
}

// SetFiring marks a rule as already firing (used to restore state after restart).
func (t *Tracker) SetFiring(id string) { t.states[id] = &ruleState{Firing: true} }

// Prune drops state for rules that no longer exist or are disabled.
func (t *Tracker) Prune(rules []Rule) {
	keep := map[string]bool{}
	for _, r := range rules {
		if r.Enabled {
			keep[r.ID] = true
		}
	}
	for id := range t.states {
		if !keep[id] {
			delete(t.states, id)
		}
	}
}

func (t *Tracker) IsFiring(id string) bool {
	st := t.states[id]
	return st != nil && st.Firing
}

// lastStates returns the latest event per rule id.
func lastStates(ev []Event) map[string]Event {
	m := map[string]Event{}
	for _, e := range ev {
		if prev, ok := m[e.RuleID]; !ok || e.TS >= prev.TS {
			m[e.RuleID] = e
		}
	}
	return m
}

var metricLabels = map[string]string{"cpu": "CPU", "memory": "RAM", "disk": "Диск", "swap": "Swap", "load1": "Load"}

func formatDuration(sec int) string {
	switch {
	case sec >= 3600 && sec%3600 == 0:
		return fmt.Sprintf("%d ч", sec/3600)
	case sec >= 60 && sec%60 == 0:
		return fmt.Sprintf("%d мин", sec/60)
	case sec >= 60:
		return fmt.Sprintf("%d мин %d с", sec/60, sec%60)
	}
	return fmt.Sprintf("%d с", sec)
}

func formatValue(metric string, v float64) string {
	if percentMetrics[metric] {
		return strconv.FormatFloat(math.Round(v), 'f', -1, 64) + "%"
	}
	return strconv.FormatFloat(v, 'f', -1, 64)
}

// eventMessage builds a human-readable Russian message, e.g. "CPU 93% > 90% уже 2 мин".
func eventMessage(r Rule, state string, res evalResult) string {
	switch r.Metric {
	case "container_down":
		if state == "firing" {
			return fmt.Sprintf("Контейнер %s не работает (%s)", r.Target, res.Detail)
		}
		return fmt.Sprintf("Контейнер %s снова работает", r.Target)
	case "service_down":
		if state == "firing" {
			return fmt.Sprintf("Сервис %s не активен (%s)", r.Target, res.Detail)
		}
		return fmt.Sprintf("Сервис %s снова активен", r.Target)
	}
	label := metricLabels[r.Metric]
	val := formatValue(r.Metric, res.Value)
	thr := formatValue(r.Metric, r.Threshold)
	if state == "firing" {
		msg := fmt.Sprintf("%s %s %s %s", label, val, r.Op, thr)
		if r.ForSeconds > 0 {
			msg += " уже " + formatDuration(r.ForSeconds)
		}
		return msg
	}
	return fmt.Sprintf("%s %s — в норме", label, val)
}

func makeEvent(r Rule, state string, res evalResult, ts int64) Event {
	return Event{ID: newEventID(ts), RuleID: r.ID, RuleName: r.Name, State: state, Value: res.Value, TS: ts, Message: eventMessage(r, state, res)}
}

// ---------- snapshot collection ----------

func pct(used, total uint64) float64 {
	if total == 0 {
		return 0
	}
	return float64(used) / float64(total) * 100
}

// collectSnapshot gathers only what the enabled rules need. cpuUsage < 0 means measure now.
func collectSnapshot(rules []Rule, cpuUsage float64) Snapshot {
	var s Snapshot
	need := map[string]bool{}
	for _, r := range rules {
		if r.Enabled {
			need[r.Metric] = true
		}
	}
	if need["cpu"] {
		if cpuUsage >= 0 {
			s.CPU = cpuUsage
		} else if u, ok := freshCPU(30 * time.Second); ok {
			s.CPU = u
		} else if u, _, err := measureCPU(); err == nil {
			s.CPU = u
		}
	}
	if need["memory"] || need["swap"] {
		if c, err := readFileString(procPath("meminfo")); err == nil {
			mem, sw := memFromMeminfo(parseMeminfo(c))
			s.Memory, s.Swap = pct(mem.Used, mem.Total), pct(sw.Used, sw.Total)
		}
	}
	if need["disk"] {
		if t, u, err := diskUsage("/"); err == nil {
			s.Disk = pct(u, t)
		}
	}
	if need["load1"] {
		if c, err := readFileString(procPath("loadavg")); err == nil {
			if l, err := parseLoadavg(c); err == nil {
				s.Load1 = l[0]
			}
		}
	}
	if need["container_down"] {
		if cs, err := listContainers(); err == nil {
			s.Containers = map[string]string{}
			for _, c := range cs {
				s.Containers[c.Name] = c.State
				s.Containers[c.ID] = c.State
			}
		}
	}
	if need["service_down"] && hasSystemd() {
		s.Services = map[string]string{}
		for _, r := range rules {
			if r.Enabled && r.Metric == "service_down" {
				if st, err := serviceActiveState(r.Target); err == nil {
					s.Services[normalizeService(r.Target)] = st
				}
			}
		}
	}
	return s
}

// ---------- commands ----------

func cmdAlerts(sub string, args []string) (any, error) {
	switch sub {
	case "get":
		if len(args) != 0 {
			return nil, badArgs("Лишние аргументы")
		}
		rules, err := loadRules()
		if err != nil {
			return nil, permErr(err, alertsPath())
		}
		return rulesFile{Rules: rules}, nil
	case "set":
		if len(args) != 1 {
			return nil, badArgs("Использование: smagent alerts set <base64(JSON)>")
		}
		rules, err := decodeRulesArg(args[0])
		if err != nil {
			return nil, err
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if err := ensureConfigDir(); err != nil {
			return nil, failed("Не удалось создать %s: %v", configDir, err)
		}
		if err := writeJSONAtomic(alertsPath(), rulesFile{Rules: rules}, 0o600); err != nil {
			return nil, failed("Не удалось записать %s: %v", alertsPath(), err)
		}
		return empty{}, nil
	case "events":
		rest, sinceStr, found, err := takeFlag(args, "--since")
		if err != nil {
			return nil, err
		}
		if len(rest) != 0 {
			return nil, badArgs("Использование: smagent alerts events [--since <unixMs>]")
		}
		var since int64
		if found {
			if since, err = strconv.ParseInt(sinceStr, 10, 64); err != nil || since < 0 {
				return nil, badArgs("--since должен быть unix-временем в мс")
			}
		}
		ev, err := loadEvents()
		if err != nil {
			return nil, permErr(err, eventsPath())
		}
		return filterEventsSince(ev, since), nil
	case "check":
		if len(args) != 0 {
			return nil, badArgs("Лишние аргументы")
		}
		rules, err := loadRules()
		if err != nil {
			return nil, permErr(err, alertsPath())
		}
		return map[string][]Event{"firing": currentFiring(rules)}, nil
	}
	return nil, badArgs("Неизвестная команда alerts %q", sub)
}

// currentFiring returns firing events from daemon state, or evaluates "now" without forSeconds.
func currentFiring(rules []Rule) []Event {
	res := []Event{}
	if daemonRunning() {
		ev, err := loadEvents()
		if err == nil {
			last := lastStates(ev)
			for _, r := range rules {
				if e, ok := last[r.ID]; ok && r.Enabled && e.State == "firing" {
					res = append(res, e)
				}
			}
			return res
		}
	}
	snap := collectSnapshot(rules, -1)
	now := nowMs()
	for _, r := range rules {
		if !r.Enabled {
			continue
		}
		er := evaluateRule(r, snap)
		if er.Known && er.Cond {
			r0 := r
			r0.ForSeconds = 0
			e := makeEvent(r0, "firing", er, now)
			e.ID = "now-" + r.ID
			res = append(res, e)
		}
	}
	return res
}
