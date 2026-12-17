package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"sort"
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
	// Containers a "*" rule skips (they have their own settings or are muted).
	Exclude []string `json:"exclude,omitempty"`
}

func (r Rule) excludes(name string) bool {
	for _, x := range r.Exclude {
		if x == name {
			return true
		}
	}
	return false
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
	// Which container a "*" rule is about; empty for ordinary rules.
	Subject string `json:"subject,omitempty"`
}

var percentMetrics = map[string]bool{"cpu": true, "memory": true, "disk": true, "inodes": true, "swap": true, "net_usage": true, "traffic_quota": true}

// netMetrics come from the daemon's traffic accounting (traffic.go).
var netMetrics = map[string]bool{"net_in": true, "net_out": true, "net_usage": true, "traffic_quota": true}

func isNumericMetric(m string) bool {
	return percentMetrics[m] || m == "load1" || netMetrics[m] || m == "ssl_days" || m == "disk_days"
}

// Container rules take a container name/id in Target, or "*" for every container.
var containerMetrics = map[string]bool{
	"container_down": true, "container_unhealthy": true, "container_cpu": true, "container_memory": true,
}

// AnyContainer as a Target applies a container rule to each container separately.
const AnyContainer = "*"

// defaultRules apply until the user saves their own rule set.
func defaultRules() []Rule {
	return []Rule{
		{ID: "default-cpu", Name: "Высокая нагрузка CPU", Enabled: true, Metric: "cpu", Op: ">", Threshold: 90, ForSeconds: 300},
		{ID: "default-memory", Name: "Заканчивается память", Enabled: true, Metric: "memory", Op: ">", Threshold: 90, ForSeconds: 300},
		{ID: "default-disk", Name: "Диск почти заполнен", Enabled: true, Metric: "disk", Op: ">", Threshold: 90},
		{ID: "default-container-down", Name: "Контейнер упал", Enabled: true, Metric: "container_down", Target: AnyContainer},
		{ID: "default-traffic-quota", Name: "Заканчивается трафик", Enabled: true, Metric: "traffic_quota", Op: ">", Threshold: 90},
		{ID: "default-container-unhealthy", Name: "Контейнер нездоров", Enabled: true, Metric: "container_unhealthy", Target: AnyContainer, ForSeconds: 120},
		{ID: "default-ssl", Name: "Истекает SSL-сертификат", Enabled: true, Metric: "ssl_days", Op: "<", Threshold: 14},
		{ID: "default-login-new", Name: "Вход с нового адреса", Enabled: false, Metric: "login_new", Threshold: 1},
		{ID: "default-security-updates", Name: "Обновления безопасности не установлены", Enabled: true, Metric: "security_updates", Threshold: 7},
		{ID: "default-inodes", Name: "Заканчиваются inode", Enabled: true, Metric: "inodes", Op: ">", Threshold: 90},
		{ID: "default-disk-days", Name: "Диск скоро заполнится", Enabled: true, Metric: "disk_days", Op: "<", Threshold: 7},
		{ID: "default-disk-health", Name: "Проблема с дисками", Enabled: true, Metric: "disk_health"},
		{ID: "default-site-down", Name: "Сайт не отвечает", Enabled: true, Metric: "site_down", Target: AnyContainer, ForSeconds: 120},
	}
}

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
		case containerMetrics[r.Metric]:
			if r.Target != AnyContainer && !validContainer(r.Target) {
				return badArgs("%s: укажите имя контейнера или * в target", where)
			}
			if len(r.Exclude) > 0 && r.Target != AnyContainer {
				return badArgs("%s: exclude работает только с target *", where)
			}
			if len(r.Exclude) > 500 {
				return badArgs("%s: слишком много исключений", where)
			}
			for _, x := range r.Exclude {
				if !validContainer(x) {
					return badArgs("%s: некорректное имя контейнера в exclude: %q", where, x)
				}
			}
			if r.Metric == "container_cpu" || r.Metric == "container_memory" {
				if r.Op != ">" && r.Op != "<" {
					return badArgs("%s: op должен быть \">\" или \"<\"", where)
				}
				if math.IsNaN(r.Threshold) || r.Threshold < 0 || r.Threshold > 100 {
					return badArgs("%s: порог в процентах должен быть от 0 до 100", where)
				}
			}
		case r.Metric == "service_down":
			if !validService(r.Target) {
				return badArgs("%s: укажите корректное имя сервиса в target", where)
			}
		case r.Metric == "login_new":
			if r.Threshold != 0 && r.Threshold != 1 {
				return badArgs("%s: threshold — 0 (адрес) или 1 (подсеть)", where)
			}
			if len(r.Exclude) > 100 {
				return badArgs("%s: слишком много исключений", where)
			}
			for _, x := range r.Exclude {
				if len(x) > 100 || strings.ContainsAny(x, " \n\r") {
					return badArgs("%s: некорректное исключение %q", where, x)
				}
			}
		case r.Metric == "disk_health":
		case r.Metric == "backup_age":
			if !validBackupTarget(r.Target) {
				return badArgs("%s: target — file:/путь или unit:имя.service", where)
			}
			if math.IsNaN(r.Threshold) || r.Threshold < 1 || r.Threshold > 24*365 {
				return badArgs("%s: порог — от 1 до 8760 часов", where)
			}
		case r.Metric == "security_updates":
			if math.IsNaN(r.Threshold) || r.Threshold < 1 || r.Threshold > 365 {
				return badArgs("%s: число дней — от 1 до 365", where)
			}
		case r.Metric == "host_down":
			if !validHostPort(r.Target) {
				return badArgs("%s: target — адрес:порт, например 203.0.113.5:22", where)
			}
		case r.Metric == "site_down":
			if r.Target == "" || len(r.Target) > 200 || strings.ContainsAny(r.Target, "\n\r") {
				return badArgs("%s: укажите сайт или * в target", where)
			}
			if len(r.Exclude) > maxSites {
				return badArgs("%s: слишком много исключений", where)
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

// loadRules returns the saved rules, or the defaults if none were ever saved.
func loadRules() ([]Rule, error) {
	rules, _, err := loadRulesInfo()
	return rules, err
}

func loadRulesInfo() (rules []Rule, isDefault bool, err error) {
	b, err := os.ReadFile(alertsPath())
	if errors.Is(err, fs.ErrNotExist) {
		return defaultRules(), true, nil
	}
	if err != nil {
		return nil, false, err
	}
	var f rulesFile
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, false, fmt.Errorf("повреждён %s: %v", alertsPath(), err)
	}
	if f.Rules == nil {
		f.Rules = []Rule{}
	}
	return f.Rules, false, nil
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
	Inodes                         float64 // -1 = no inode limit (btrfs) or unknown
	DiskDays                       float64 // days until "/" fills; -1 = not growing / unknown
	Health                         *healthSnap
	Backups                        map[string]backupState
	Containers                     map[string]string         // name and short id -> state
	Services                       map[string]string         // normalized unit name -> active state
	Docker                         []container               // all containers; nil = unknown
	Usage                          map[string]containerUsage // running containers by name; nil = unknown
	Net                            *netSnap                  // speeds and quota; nil = unknown
	SSL                            *sslSnap                  // soonest certificate; nil = none found
	Sites                          map[string]siteResult     // by site name; nil = no sites
	Hosts                          map[string]hostResult     // host_down targets
}

func (s Snapshot) findContainer(target string) (container, bool) {
	for _, c := range s.Docker {
		if c.Name == target || c.ID == target || (len(target) >= 12 && strings.HasPrefix(target, c.ID)) {
			return c, true
		}
	}
	return container{}, false
}

// crashReason explains a crashed container in a few words.
func crashReason(c container) string {
	switch {
	case c.State == "restarting":
		return "постоянно перезапускается"
	case c.State == "dead":
		return "в состоянии dead"
	case c.State == "running" && c.RecentRestarts > 0:
		return fmt.Sprintf("падает и перезапускается: %d раз за 15 мин", c.RecentRestarts)
	case c.OOMKilled:
		return "убит из-за нехватки памяти"
	case c.ExitCode == 137:
		return "убит (код 137, возможно нехватка памяти)"
	case c.ExitCode == 139:
		return "аварийно завершился (код 139)"
	case c.ExitCode >= 0:
		return fmt.Sprintf("код выхода %d", c.ExitCode)
	}
	return c.State
}

type subResult struct {
	Subject string
	evalResult
}

// restarts spots crash loops across daemon checks.
var restarts restartTracker

// evaluateAll evaluates a rule; a "*" container rule yields one result per
// container (Subject = name). known=false: the data isn't available this time.
func evaluateAll(r Rule, s Snapshot) (res []subResult, known bool) {
	if r.Metric == "site_down" && r.Target == AnyContainer {
		if s.Sites == nil {
			return nil, false
		}
		for name, sr := range s.Sites {
			if r.excludes(name) {
				continue
			}
			res = append(res, subResult{name, evalResult{Known: true, Cond: !sr.OK, Value: b2f(!sr.OK), Detail: sr.Error}})
		}
		return res, true
	}
	if !containerMetrics[r.Metric] || r.Target != AnyContainer {
		er := evaluateRule(r, s)
		return []subResult{{evalResult: er}}, er.Known
	}
	switch r.Metric {
	case "container_down", "container_unhealthy":
		if s.Docker == nil {
			return nil, false
		}
		for _, c := range s.Docker {
			if r.excludes(c.Name) {
				continue
			}
			if r.Metric == "container_down" {
				bad := c.crashed()
				detail := c.State
				if bad {
					detail = crashReason(c)
				}
				res = append(res, subResult{c.Name, evalResult{Known: true, Cond: bad, Value: b2f(bad), Detail: detail}})
			} else {
				bad := c.Health == "unhealthy"
				res = append(res, subResult{c.Name, evalResult{Known: c.Health != "", Cond: bad, Value: b2f(bad), Detail: c.Health}})
			}
		}
	case "container_cpu", "container_memory":
		if s.Usage == nil {
			return nil, false
		}
		for name, u := range s.Usage {
			if r.excludes(name) {
				continue
			}
			v := u.CPU
			if r.Metric == "container_memory" {
				v = u.Memory
			}
			res = append(res, subResult{name, evalResult{Known: true, Cond: compare(r.Op, v, r.Threshold), Value: round1(v)}})
		}
	}
	sort.Slice(res, func(i, j int) bool { return res[i].Subject < res[j].Subject })
	return res, true
}

func compare(op string, v, threshold float64) bool {
	switch op {
	case ">":
		return v > threshold
	case "<":
		return v < threshold
	}
	return false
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
	case "inodes":
		if s.Inodes < 0 {
			return evalResult{}
		}
		v = s.Inodes
	case "disk_days":
		if s.DiskDays < 0 {
			return evalResult{Known: true, Cond: false, Value: -1}
		}
		return evalResult{Known: true, Cond: compare(r.Op, s.DiskDays, r.Threshold), Value: math.Floor(s.DiskDays)}
	case "disk_health":
		if s.Health == nil {
			return evalResult{}
		}
		bad := len(s.Health.Problems) > 0
		return evalResult{Known: true, Cond: bad, Value: b2f(bad), Detail: strings.Join(s.Health.Problems, "; ")}
	case "backup_age":
		st, ok := s.Backups[r.ID]
		if !ok {
			return evalResult{}
		}
		if st.Last == 0 {
			return evalResult{Known: true, Cond: true, Value: -1, Detail: st.Detail}
		}
		age := float64(time.Now().Unix()-st.Last) / 3600
		return evalResult{Known: true, Cond: age > r.Threshold, Value: math.Floor(age), Detail: st.Detail}
	case "load1":
		v = s.Load1
	case "net_in", "net_out", "net_usage", "traffic_quota":
		if s.Net == nil {
			return evalResult{}
		}
		switch r.Metric {
		case "net_in":
			v = s.Net.InMbit
		case "net_out":
			v = s.Net.OutMbit
		case "net_usage":
			v = s.Net.UsagePct
		case "traffic_quota":
			v = s.Net.QuotaPct
		}
		if v < 0 {
			return evalResult{} // no port speed / limit configured
		}
		return evalResult{Known: true, Cond: compare(r.Op, v, r.Threshold), Value: round1(v), Detail: s.Net.Detail}
	case "ssl_days":
		if s.SSL == nil {
			return evalResult{} // no certificates: nothing to alert on
		}
		return evalResult{Known: true, Cond: compare(r.Op, s.SSL.Days, r.Threshold), Value: s.SSL.Days, Detail: s.SSL.Domain}
	case "container_down":
		if s.Docker != nil {
			c, ok := s.findContainer(r.Target)
			if !ok {
				return evalResult{Known: true, Cond: true, Value: 1, Detail: "not found"}
			}
			bad := c.crashed()
			detail := c.State
			if bad {
				detail = crashReason(c)
			}
			return evalResult{Known: true, Cond: bad, Value: b2f(bad), Detail: detail}
		}
		if s.Containers == nil {
			return evalResult{}
		}
		st, ok := s.Containers[r.Target]
		if !ok {
			st = "not found"
		}
		down := st != "running"
		return evalResult{Known: true, Cond: down, Value: b2f(down), Detail: st}
	case "container_unhealthy":
		c, ok := s.findContainer(r.Target)
		if !ok || c.Health == "" {
			return evalResult{}
		}
		bad := c.Health == "unhealthy"
		return evalResult{Known: true, Cond: bad, Value: b2f(bad), Detail: c.Health}
	case "container_cpu", "container_memory":
		c, ok := s.findContainer(r.Target)
		if !ok {
			return evalResult{}
		}
		u, ok := s.Usage[c.Name]
		if !ok {
			return evalResult{}
		}
		v = u.CPU
		if r.Metric == "container_memory" {
			v = u.Memory
		}
	case "site_down":
		sr, ok := s.Sites[r.Target]
		if !ok {
			return evalResult{}
		}
		return evalResult{Known: true, Cond: !sr.OK, Value: b2f(!sr.OK), Detail: sr.Error}
	case "host_down":
		hr, ok := s.Hosts[r.Target]
		if !ok {
			return evalResult{}
		}
		return evalResult{Known: true, Cond: !hr.OK, Value: b2f(!hr.OK), Detail: hr.Error}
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
	return evalResult{Known: true, Cond: compare(r.Op, v, r.Threshold), Value: round1(v), Detail: ""}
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

// ruleKey identifies tracked state: the rule id, plus the container for "*" rules.
func ruleKey(ruleID, subject string) string {
	if subject == "" {
		return ruleID
	}
	return ruleID + "|" + subject
}

func keyRuleID(key string) string {
	if i := strings.IndexByte(key, '|'); i >= 0 {
		return key[:i]
	}
	return key
}

// Step feeds one evaluation and returns "firing", "resolved" or "".
func (t *Tracker) Step(r Rule, cond bool, now int64) string {
	return t.StepKey(r.ID, r.ForSeconds, cond, now)
}

// SubjectKeys lists tracked keys of a "*" rule (one per container).
func (t *Tracker) SubjectKeys(ruleID string) []string {
	var keys []string
	for k := range t.states {
		if strings.HasPrefix(k, ruleID+"|") {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	return keys
}

// StepKey is Step for any tracked key.
func (t *Tracker) StepKey(key string, forSeconds int, cond bool, now int64) string {
	st := t.states[key]
	if st == nil {
		st = &ruleState{}
		t.states[key] = st
	}
	if cond {
		if st.Firing {
			return ""
		}
		if st.PendingSince == 0 {
			st.PendingSince = now
		}
		if now-st.PendingSince >= int64(forSeconds)*1000 {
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
	for key := range t.states {
		if !keep[keyRuleID(key)] {
			delete(t.states, key)
		}
	}
}

func (t *Tracker) IsFiring(id string) bool {
	st := t.states[id]
	return st != nil && st.Firing
}

// lastStates returns the latest event per rule (and container, for "*" rules).
func lastStates(ev []Event) map[string]Event {
	m := map[string]Event{}
	for _, e := range ev {
		k := ruleKey(e.RuleID, e.Subject)
		if prev, ok := m[k]; !ok || e.TS >= prev.TS {
			m[k] = e
		}
	}
	return m
}

var metricLabels = map[string]string{
	"cpu": "CPU", "memory": "RAM", "disk": "Диск", "inodes": "Inode на /", "swap": "Swap", "load1": "Нагрузка",
	"container_cpu": "CPU", "container_memory": "RAM",
	"net_in": "Входящий трафик", "net_out": "Исходящий трафик", "net_usage": "Канал загружен на",
	"traffic_quota": "Израсходовано трафика",
	"ssl_days":      "SSL-сертификат",
}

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
	if metric == "net_in" || metric == "net_out" {
		return strconv.FormatFloat(math.Round(v), 'f', -1, 64) + " Мбит/с"
	}
	if percentMetrics[metric] || metric == "container_cpu" || metric == "container_memory" {
		return strconv.FormatFloat(math.Round(v), 'f', -1, 64) + "%"
	}
	return strconv.FormatFloat(v, 'f', -1, 64)
}

// eventMessage builds a human-readable Russian message, e.g. "CPU 93% > 90% уже 2 мин".
func eventMessage(r Rule, state string, res evalResult) string {
	switch r.Metric {
	case "disk_days":
		if state == "firing" {
			if res.Value < 1 {
				return "Диск / заполнится меньше чем через сутки при нынешнем росте"
			}
			return fmt.Sprintf("Диск / заполнится примерно через %d дн. при нынешнем росте", int(res.Value))
		}
		return fmt.Sprintf("Рост диска замедлился — до заполнения больше %g дн.", r.Threshold)
	case "disk_health":
		if state == "firing" {
			return res.Detail
		}
		return "С дисками снова всё в порядке"
	case "backup_age":
		if state == "firing" {
			if res.Value < 0 {
				if res.Detail != "" {
					return fmt.Sprintf("Бэкап «%s»: %s", r.Name, res.Detail)
				}
				return fmt.Sprintf("Бэкап «%s» ещё ни разу не прошёл успешно", r.Name)
			}
			return fmt.Sprintf("Бэкап «%s» не делался %s (ожидается раз в %s)", r.Name, ageText(int64(res.Value)*3600), ageText(int64(r.Threshold)*3600))
		}
		return fmt.Sprintf("Бэкап «%s» снова свежий", r.Name)
	case "ssl_days":
		days := int(math.Floor(res.Value))
		if state == "firing" {
			if days < 0 {
				return fmt.Sprintf("SSL-сертификат %s истёк", res.Detail)
			}
			return fmt.Sprintf("SSL-сертификат %s истекает через %d дн.", res.Detail, days)
		}
		return fmt.Sprintf("SSL-сертификаты в порядке: ближайший (%s) — через %d дн.", res.Detail, days)
	case "container_down":
		if state == "firing" {
			if res.Detail == "not found" {
				return fmt.Sprintf("Контейнер %s не найден", r.Target)
			}
			return fmt.Sprintf("Контейнер %s не работает (%s)", r.Target, res.Detail)
		}
		switch res.Detail {
		case "running", "":
			if res.Detail == "" && r.Target != "" {
				return fmt.Sprintf("Контейнер %s больше не в аварии", r.Target)
			}
			return fmt.Sprintf("Контейнер %s снова работает", r.Target)
		}
		return fmt.Sprintf("Контейнер %s больше не в аварии (%s)", r.Target, res.Detail)
	case "container_unhealthy":
		if state == "firing" {
			return fmt.Sprintf("Контейнер %s не проходит проверку здоровья", r.Target)
		}
		return fmt.Sprintf("Контейнер %s снова здоров", r.Target)
	case "service_down":
		if state == "firing" {
			return fmt.Sprintf("Сервис %s не активен (%s)", r.Target, res.Detail)
		}
		return fmt.Sprintf("Сервис %s снова активен", r.Target)
	case "host_down":
		if state == "firing" {
			return fmt.Sprintf("%s (%s) недоступен: %s", r.Name, r.Target, res.Detail)
		}
		return fmt.Sprintf("%s (%s) снова на связи", r.Name, r.Target)
	case "site_down":
		if state == "firing" {
			if res.Detail != "" {
				return fmt.Sprintf("Сайт %s не отвечает: %s", r.Target, res.Detail)
			}
			return fmt.Sprintf("Сайт %s не отвечает", r.Target)
		}
		return fmt.Sprintf("Сайт %s снова работает", r.Target)
	}
	label := metricLabels[r.Metric]
	if r.Metric == "container_cpu" || r.Metric == "container_memory" {
		label = "Контейнер " + r.Target + ": " + label
	}
	val := formatValue(r.Metric, res.Value)
	thr := formatValue(r.Metric, r.Threshold)
	if state == "firing" {
		msg := fmt.Sprintf("%s %s %s %s", label, val, r.Op, thr)
		if r.Metric == "traffic_quota" && res.Detail != "" {
			msg = fmt.Sprintf("%s %s (%s)", label, val, res.Detail)
		}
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

// makeSubjectEvent is makeEvent for one container of a "*" rule.
func makeSubjectEvent(r Rule, subject, state string, res evalResult, ts int64) Event {
	if subject == "" {
		return makeEvent(r, state, res, ts)
	}
	rr := r
	rr.Target = subject
	e := makeEvent(rr, state, res, ts)
	e.Subject = subject
	return e
}

// stepRule evaluates one rule against the snapshot and returns new events.
// For "*" rules a container that disappeared resolves its alert.
func stepRule(t *Tracker, r Rule, snap Snapshot, now int64) []Event {
	results, known := evaluateAll(r, snap)
	if !known {
		return nil
	}
	var out []Event
	seen := map[string]bool{}
	for _, res := range results {
		if !res.Known {
			continue
		}
		key := ruleKey(r.ID, res.Subject)
		seen[key] = true
		if tr := t.StepKey(key, r.ForSeconds, res.Cond, now); tr != "" {
			out = append(out, makeSubjectEvent(r, res.Subject, tr, res.evalResult, now))
		}
	}
	if (containerMetrics[r.Metric] || r.Metric == "site_down") && r.Target == AnyContainer {
		for _, key := range t.SubjectKeys(r.ID) {
			if seen[key] {
				continue
			}
			subject := key[len(r.ID)+1:]
			if tr := t.StepKey(key, r.ForSeconds, false, now); tr != "" {
				out = append(out, makeSubjectEvent(r, subject, tr, evalResult{Known: true}, now))
			}
			delete(t.states, key)
		}
	}
	return out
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
	if need["net_in"] || need["net_out"] || need["net_usage"] || need["traffic_quota"] {
		s.Net = freshNet(time.Now())
	}
	if need["ssl_days"] {
		s.SSL = freshSSL(time.Now())
	}
	s.Inodes, s.DiskDays = -1, -1
	if need["inodes"] {
		if p, ok := inodePercent("/"); ok {
			s.Inodes = p
		}
	}
	if need["disk_days"] {
		s.DiskDays = diskDaysLeft(loadDiskHistory())
	}
	if need["disk_health"] {
		s.Health = freshDiskHealth(time.Now())
	}
	if need["backup_age"] {
		s.Backups = backupsSnapshot(rules)
	}
	if need["site_down"] {
		s.Sites = sitesSnapshot(time.Now())
	}
	if need["host_down"] {
		s.Hosts = hostsSnapshot(rules)
	}
	if need["load1"] {
		if c, err := readFileString(procPath("loadavg")); err == nil {
			if l, err := parseLoadavg(c); err == nil {
				s.Load1 = l[0]
			}
		}
	}
	if need["container_down"] || need["container_unhealthy"] || need["container_cpu"] || need["container_memory"] {
		if cs, err := listContainers(); err == nil {
			inspectContainers(cs)
			restarts.observe(cs, time.Now().Unix())
			s.Docker = cs
			s.Containers = map[string]string{}
			for _, c := range cs {
				s.Containers[c.Name] = c.State
				s.Containers[c.ID] = c.State
			}
		}
	}
	if need["container_cpu"] || need["container_memory"] {
		if u, err := containerStats(); err == nil {
			s.Usage = u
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
		rules, isDefault, err := loadRulesInfo()
		if err != nil {
			return nil, permErr(err, alertsPath())
		}
		return struct {
			Rules   []Rule `json:"rules"`
			Default bool   `json:"default,omitempty"`
		}{rules, isDefault}, nil
	case "defaults":
		return rulesFile{Rules: defaultRules()}, nil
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
		if len(args) == 1 && args[0] == "clear" {
			if err := saveEvents([]Event{}); err != nil {
				return nil, permErr(err, eventsPath())
			}
			return empty{}, nil
		}
		rest, sinceStr, found, err := takeFlag(args, "--since")
		if err != nil {
			return nil, err
		}
		if len(rest) != 0 {
			return nil, badArgs("Использование: smagent alerts events [--since <unixMs>] | events clear")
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
			enabled := map[string]bool{}
			for _, r := range rules {
				if r.Enabled {
					enabled[r.ID] = true
				}
			}
			for _, e := range lastStates(ev) {
				if enabled[e.RuleID] && e.State == "firing" {
					res = append(res, e)
				}
			}
			sort.Slice(res, func(i, j int) bool { return res[i].TS < res[j].TS })
			return res
		}
	}
	snap := collectSnapshot(rules, -1)
	now := nowMs()
	for _, r := range rules {
		if !r.Enabled {
			continue
		}
		results, _ := evaluateAll(r, snap)
		for _, er := range results {
			if er.Known && er.Cond {
				r0 := r
				r0.ForSeconds = 0
				e := makeSubjectEvent(r0, er.Subject, "firing", er.evalResult, now)
				e.ID = "now-" + ruleKey(r.ID, er.Subject)
				res = append(res, e)
			}
		}
	}
	return res
}
