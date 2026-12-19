package main

// Section 8 of the roadmap: repeat a push while a problem lasts, action
// buttons on pushes, watching another server from outside, and a daily or
// weekly digest.

import (
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ---------- host_down: is another server reachable from this one ----------

type hostResult struct {
	OK      bool
	Error   string
	ErrorEn string
}

func validHostPort(t string) bool {
	if len(t) > 260 || strings.ContainsAny(t, " \t\n\r/") {
		return false
	}
	h, p, err := net.SplitHostPort(t)
	if err != nil || h == "" {
		return false
	}
	n, err := strconv.Atoi(p)
	return err == nil && n >= 1 && n <= 65535
}

// dialHost tries a TCP connection twice (a single lost SYN is not an outage).
func dialHost(target string) hostResult {
	var last error
	for i := 0; i < 2; i++ {
		c, err := net.DialTimeout("tcp", target, 5*time.Second)
		if err == nil {
			c.Close()
			return hostResult{OK: true}
		}
		last = err
	}
	return hostResult{Error: dialError(last, langRU), ErrorEn: dialError(last, langEN)}
}

func dialError(err error, lg lang) string {
	s := err.Error()
	switch {
	case strings.Contains(s, "refused"):
		return TL(lg, "порт закрыт (connection refused)", "port closed (connection refused)")
	case strings.Contains(s, "timeout") || strings.Contains(s, "i/o timeout"):
		return TL(lg, "не отвечает 5 с", "no response for 5 s")
	case strings.Contains(s, "no such host"):
		return TL(lg, "имя не находится в DNS", "name not found in DNS")
	case strings.Contains(s, "unreachable"):
		return TL(lg, "сеть недоступна", "network unreachable")
	}
	return s
}

func hostsSnapshot(rules []Rule) map[string]hostResult {
	targets := map[string]bool{}
	for _, r := range rules {
		if r.Enabled && r.Metric == "host_down" {
			targets[r.Target] = true
		}
	}
	res := map[string]hostResult{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	for t := range targets {
		wg.Add(1)
		go func(t string) {
			defer wg.Done()
			defer guard("проверка хоста")
			r := dialHost(t)
			mu.Lock()
			res[t] = r
			mu.Unlock()
		}(t)
	}
	wg.Wait()
	return res
}

// ---------- push extras: action buttons ----------

// pushCategory picks the buttons the phone shows on a push.
func pushCategory(metric, state string) string {
	if state == "resolved" {
		return ""
	}
	switch {
	case state == "firing" && containerMetrics[metric]:
		return "container"
	case state == "firing" && metric == "service_down":
		return "service"
	}
	return "alert"
}

// decorate adds what the phone needs for the buttons and to open the right screen.
func decorate(msgs []pushMessage, e Event) {
	cat := pushCategory(e.Metric, e.State)
	for i := range msgs {
		d := &msgs[i].Data
		d.Metric, d.Target, d.State, d.TS = e.Metric, e.Target, e.State, e.TS
		msgs[i].CategoryID = cat
	}
}

// eventPushes: the pushes about one event, one per phone.
func (d *daemon) eventPushes(f pushFile, now time.Time, e Event, text pushText, critical bool) []pushMessage {
	m := alertMessages(f, now, text, ruleKey(e.RuleID, e.Subject), critical)
	decorate(m, e)
	f.address(m, d.host, alertIcon(e.Metric, e.State), alertSubject(e, ""))
	return m
}

// channelText: the same for chats and mail, where there's no phone to ask for the name.
func channelText(text pushText, name string) pushText {
	return func(lg lang) (string, string) {
		title, body := text(lg)
		return name + ": " + title, body
	}
}

// eventTarget: the container or service an event is about.
func eventTarget(e Event, r Rule) string {
	if e.Subject != "" {
		return e.Subject
	}
	if r.Target == AnyContainer {
		return ""
	}
	return r.Target
}

// ---------- escalation ----------

type firingAlert struct {
	Event    Event
	LastSent int64 // ms
	Repeats  int
}

// maxRepeats: after this many reminders the alert goes quiet until it resolves.
const maxRepeats = 24

// track keeps the alerts that are firing now, for reminders.
func (d *daemon) track(events []Event, now int64) {
	if d.firing == nil {
		d.firing = map[string]*firingAlert{}
	}
	for _, e := range events {
		k := ruleKey(e.RuleID, e.Subject)
		switch e.State {
		case "firing":
			d.firing[k] = &firingAlert{Event: e, LastSent: now}
		case "resolved":
			if a := d.firing[k]; a != nil {
				if d.lasted == nil {
					d.lasted = map[string]int64{}
				}
				d.lasted[k] = (e.TS - a.Event.TS) / 1000
			}
			delete(d.firing, k)
		}
	}
}

// dueReminders returns alerts to remind about now and marks them sent.
func dueReminders(firing map[string]*firingAlert, stillFiring func(string) bool, repeatMin int, now int64) []*firingAlert {
	if repeatMin <= 0 {
		return nil
	}
	var due []*firingAlert
	keys := make([]string, 0, len(firing))
	for k := range firing {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		a := firing[k]
		if !stillFiring(k) {
			delete(firing, k)
			continue
		}
		if a.Repeats >= maxRepeats || now-a.LastSent < int64(repeatMin)*60_000 {
			continue
		}
		a.LastSent = now
		a.Repeats++
		due = append(due, a)
	}
	return due
}

func (d *daemon) remind(rules []Rule, now time.Time) {
	if len(d.firing) == 0 {
		return
	}
	f, err := loadPush()
	if err != nil || f.RepeatMin <= 0 {
		return
	}
	channels := activeChannels()
	if len(f.Tokens) == 0 && len(channels) == 0 {
		return
	}
	if f.MuteUntil > now.Unix() {
		// Maintenance: don't fire a pile of reminders the moment it ends.
		for _, a := range d.firing {
			a.LastSent = now.UnixMilli()
		}
		return
	}
	byID := map[string]Rule{}
	for _, r := range rules {
		byID[r.ID] = r
	}
	due := dueReminders(d.firing, d.tracker.IsFiring, f.RepeatMin, now.UnixMilli())
	var msgs []pushMessage
	for _, a := range due {
		r := byID[a.Event.RuleID]
		e := a.Event
		if e.Metric == "" {
			describeEvent(&e, r) // recorded by an older agent
		}
		mins := int((now.UnixMilli() - e.TS) / 60_000)
		name := f.serverName(d.host)
		text := func(lg lang) (string, string) {
			lasts := TL(lg, "Не решено уже ", "Unresolved for ") + formatDuration(mins*60, lg)
			return eventTitle(e, lg), lasts + ". " + alertBody(e, name, lg)
		}
		queueChannels(channels, channelMsg{
			Host: d.host, State: "firing", RuleID: e.RuleID, Metric: r.Metric,
			Target: eventTarget(e, r), Critical: criticalMetrics[r.Metric], TS: e.TS, Server: alertSubject(e, name),
		}, channelText(text, alertSubject(e, name)), now)
		msgs = append(msgs, d.eventPushes(f, now, e, text, criticalMetrics[r.Metric])...)
	}
	if len(msgs) == 0 {
		return
	}
	_, dead, err := sendPush(msgs)
	if err != nil {
		logf("отправка напоминания: %v", err)
	}
	pruneDeadTokens(dead)
}

// ---------- digest ----------

type digestCfg struct {
	Every   string `json:"every"` // day | week
	At      int    `json:"at"`    // minutes since midnight, phone's time zone
	Weekday int    `json:"weekday,omitempty"`
	TZ      string `json:"tz,omitempty"`
}

func (c digestCfg) location() *time.Location { return quietHours{TZ: c.TZ}.location() }

// lastSlot: the most recent scheduled moment at or before now.
func (c digestCfg) lastSlot(now time.Time) time.Time {
	t := now.In(c.location())
	slot := time.Date(t.Year(), t.Month(), t.Day(), c.At/60, c.At%60, 0, 0, t.Location())
	if slot.After(t) {
		slot = slot.AddDate(0, 0, -1)
	}
	if c.Every == "week" {
		for slot.Weekday() != time.Weekday(c.Weekday) {
			slot = slot.AddDate(0, 0, -1)
		}
	}
	return slot
}

func (c digestCfg) period() time.Duration {
	if c.Every == "week" {
		return 7 * 24 * time.Hour
	}
	return 24 * time.Hour
}

func digestStatePath() string { return filepath.Join(stateDir, "digest.json") }

func loadDigestState() map[string]int64 {
	m := map[string]int64{}
	if b, err := os.ReadFile(digestStatePath()); err == nil {
		_ = json.Unmarshal(b, &m)
	}
	return m
}

// dueDigest: a slot passed that wasn't sent yet, and not long ago (after a
// long downtime a stale digest is skipped instead of arriving at 3 a.m.).
func dueDigest(c digestCfg, last int64, now time.Time) bool {
	slot := c.lastSlot(now)
	return slot.Unix() > last && now.Sub(slot) < 3*time.Hour
}

func (d *daemon) digestTick(now time.Time) {
	f, err := loadPush()
	if err != nil {
		return
	}
	var channels []channel
	for _, c := range activeChannels() {
		if c.Digest != nil {
			channels = append(channels, c)
		}
	}
	if len(f.Digest) == 0 && len(channels) == 0 {
		return
	}
	state := loadDigestState()
	changed := false
	for _, c := range channels {
		key := "channel:" + c.ID
		if !dueDigest(*c.Digest, state[key], now) {
			continue
		}
		state[key] = now.Unix()
		changed = true
		if f.MuteUntil > now.Unix() {
			continue
		}
		c.Level = "all" // the digest was asked for, whatever alerts the channel takes
		queueChannels([]channel{c}, channelMsg{Host: d.host, State: "info", RuleID: "digest", TS: now.UnixMilli(), Server: f.serverName(d.host)}, channelText(func(lg lang) (string, string) {
			return digestText(*c.Digest, now, d.lastCPU, len(d.firing), lg)
		}, f.serverName(d.host)), now)
	}
	for tok, c := range f.Digest {
		if !dueDigest(c, state[tok], now) {
			continue
		}
		state[tok] = now.Unix()
		changed = true
		if f.MuteUntil > now.Unix() {
			continue
		}
		title, body := digestText(c, now, d.lastCPU, len(d.firing), f.lang(tok))
		_, dead, err := sendPush(digestMessage(f, d.host, tok, title, body))
		if err != nil {
			logf("отправка сводки: %v", err)
		}
		pruneDeadTokens(dead)
	}
	if changed {
		if err := writeJSONAtomic(digestStatePath(), state, 0o600); err != nil {
			logf("запись %s: %v", digestStatePath(), err)
		}
	}
}

func digestMessage(f pushFile, host, tok, title, body string) []pushMessage {
	m := buildMessages([]string{tok}, title, body, "digest")
	m[0].Sound = ""
	m[0].InterruptionLevel = "passive"
	f.address(m, host, "📊", "")
	return m
}

// eventText: the event's message in a language (Russian when there is no
// English text, e.g. events of older agents).
func eventText(e Event, lg lang) string {
	if lg == langEN && e.MessageEn != "" {
		return e.MessageEn
	}
	return e.Message
}

func digestText(c digestCfg, now time.Time, cpu float64, firingNow int, lg lang) (string, string) {
	t := func(ru, en string) string { return TL(lg, ru, en) }
	since := now.Add(-c.period())
	word := t("сутки", "day")
	if c.Every == "week" {
		word = t("неделю", "week")
	}
	var lines []string

	ev, _ := loadEvents()
	counts := map[string]int{}
	total := 0
	for _, e := range filterEventsSince(ev, since.UnixMilli()) {
		if e.State == "firing" || e.State == "info" {
			counts[eventTitle(e, lg)]++
			total++
		}
	}
	if total == 0 {
		lines = append(lines, t("Алертов не было", "No alerts"))
	} else {
		names := make([]string, 0, len(counts))
		for n := range counts {
			names = append(names, n)
		}
		sort.Slice(names, func(i, j int) bool {
			if counts[names[i]] != counts[names[j]] {
				return counts[names[i]] > counts[names[j]]
			}
			return names[i] < names[j]
		})
		parts := []string{}
		for i, n := range names {
			if i == 3 {
				parts = append(parts, "…")
				break
			}
			if counts[n] > 1 {
				n = fmt.Sprintf("%s ×%d", n, counts[n])
			}
			parts = append(parts, n)
		}
		lines = append(lines, fmt.Sprintf(t("Алертов: %d (%s)", "Alerts: %d (%s)"), total, strings.Join(parts, ", ")))
	}
	if firingNow > 0 {
		lines = append(lines, fmt.Sprintf(t("Сейчас не решено: %d", "Unresolved now: %d"), firingNow))
	}

	snap := collectSnapshot([]Rule{
		{Enabled: true, Metric: "memory"}, {Enabled: true, Metric: "disk"}, {Enabled: true, Metric: "load1"},
		{Enabled: true, Metric: "container_down", Target: AnyContainer},
	}, -1)
	stats := []string{}
	if cpu >= 0 {
		stats = append(stats, fmt.Sprintf("CPU %.0f%%", cpu))
	}
	stats = append(stats, fmt.Sprintf("RAM %.0f%%", snap.Memory), fmt.Sprintf(t("диск %.0f%%", "disk %.0f%%"), snap.Disk),
		fmt.Sprintf(t("нагрузка %.2f", "load %.2f"), snap.Load1))
	lines = append(lines, strings.Join(stats, " · "))

	more := []string{}
	if snap.Docker != nil {
		up := 0
		for _, c := range snap.Docker {
			if c.State == "running" {
				up++
			}
		}
		more = append(more, fmt.Sprintf(t("работает контейнеров: %d из %d", "containers running: %d of %d"), up, len(snap.Docker)))
	}
	if left := diskDaysLeft(loadDiskHistory()); left >= 0 && left < 60 {
		more = append(more, fmt.Sprintf(t("диск заполнится через ~%s", "disk full in ~%s"), days(int(left), lg)))
	}
	if rx, tx := trafficSince(since); rx+tx > 0 {
		more = append(more, t("трафик ↓", "traffic ↓")+formatGB(float64(rx), lg)+" ↑"+formatGB(float64(tx), lg))
	}
	if bt := bootTime(); bt > 0 {
		more = append(more, t("аптайм ", "uptime ")+ageText(now.Unix()-bt, lg))
	}
	if len(more) > 0 {
		lines = append(lines, strings.Join(more, " · "))
	}
	return t("сводка за ", "summary for the ") + word, strings.Join(lines, "\n")
}

// trafficSince sums the daemon's per-day totals from the day of `since`.
func trafficSince(since time.Time) (rx, tx uint64) {
	st, err := trafficStatusNow(time.Now())
	if err != nil || st == nil {
		return 0, 0
	}
	from := since.Format("2006-01-02")
	for _, d := range st.Days {
		if d.Date > from {
			rx += d.Rx
			tx += d.Tx
		}
	}
	return rx, tx
}

var weekdays = map[string]int{"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6}

// parseDigestArgs: day HH:MM [tz] | week HH:MM <mon..sun> [tz]
func parseDigestArgs(args []string) (digestCfg, error) {
	bad := badArgs("%s", usageText(T("smagent push digest <token> off | day ЧЧ:ММ [пояс] | week ЧЧ:ММ <mon..sun> [пояс] | now", "smagent push digest <token> off | day HH:MM [tz] | week HH:MM <mon..sun> [tz] | now")))
	if len(args) < 2 {
		return digestCfg{}, bad
	}
	c := digestCfg{Every: args[0]}
	if c.Every != "day" && c.Every != "week" {
		return c, bad
	}
	hm := strings.Split(args[1], ":")
	if len(hm) != 2 {
		return c, bad
	}
	h, err1 := strconv.Atoi(hm[0])
	m, err2 := strconv.Atoi(hm[1])
	if err1 != nil || err2 != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return c, badArgs("%s", T("Время в виде 09:00", "Time as 09:00"))
	}
	c.At = h*60 + m
	rest := args[2:]
	if c.Every == "week" {
		if len(rest) == 0 {
			return c, bad
		}
		wd, ok := weekdays[rest[0]]
		if !ok {
			return c, badArgs("%s", T("День недели: mon, tue, wed, thu, fri, sat, sun", "Weekday: mon, tue, wed, thu, fri, sat, sun"))
		}
		c.Weekday = wd
		rest = rest[1:]
	}
	if len(rest) > 1 {
		return c, bad
	}
	if len(rest) == 1 {
		c.TZ = rest[0]
		if _, err := time.LoadLocation(c.TZ); err != nil {
			if off, err := strconv.Atoi(c.TZ); err != nil || off < -14*60 || off > 14*60 {
				return c, badArgs(T("Неизвестный часовой пояс %q", "Unknown time zone %q"), c.TZ)
			}
		}
	}
	return c, nil
}

func currentFiringOrEmpty() []Event {
	rules, err := loadRules()
	if err != nil {
		return nil
	}
	return currentFiring(rules)
}
