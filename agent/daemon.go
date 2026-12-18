package main

import (
	"context"
	"errors"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"
)

const daemonInterval = 15 * time.Second

type daemon struct {
	tracker *Tracker
	prevCPU cpuSample
	hasPrev bool
	host    string
	lastCPU float64
	// Alerts firing now, for reminders (see notify.go).
	firing map[string]*firingAlert
	// restart: a self-update installed a new binary.
	restart bool
}

// daemonMode: slow checks (smartctl, kubectl) run in the background.
var daemonMode bool

func runDaemon() error {
	daemonMode = true
	if err := requireRoot(); err != nil {
		return err
	}
	if err := ensureStateDir(); err != nil {
		return failed(T("Не удалось создать %s: %v", "Failed to create %s: %v"), stateDir, err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	d := &daemon{tracker: NewTracker()}
	d.host, _ = os.Hostname()
	// Restore firing state from the event log so a restart does not re-notify.
	if ev, err := loadEvents(); err == nil {
		for id, e := range lastStates(ev) {
			if e.State == "firing" {
				d.tracker.SetFiring(id)
				d.track([]Event{e}, nowMs())
			}
		}
	}
	logf("демон запущен (версия %s), интервал %s", version, daemonInterval)
	go func() {
		defer guard("объявление обновления")
		announceUpdate()
	}()
	go channelWorker()
	go botWorker()

	ticker := time.NewTicker(daemonInterval)
	defer ticker.Stop()
	for {
		d.safeTick()
		if d.restart {
			// A new binary is in place: exit, the service manager starts it.
			return errRestartForUpdate
		}
		select {
		case <-ctx.Done():
			logf("получен сигнал, завершение")
			return nil
		case <-ticker.C:
		}
	}
}

// safeTick runs one iteration; a panic is logged and never crashes the daemon.
func (d *daemon) safeTick() {
	defer func() {
		if r := recover(); r != nil {
			logf("паника в цикле демона: %v", r)
		}
	}()
	d.tick()
	// The download can take minutes: off the alert loop.
	slow.Lock()
	if slow.updateRestart {
		d.restart = true
	}
	if !slow.updating {
		slow.updating = true
		go func() {
			defer guard("автообновление")
			restart := false
			defer func() {
				slow.Lock()
				slow.updating = false
				slow.updateRestart = slow.updateRestart || restart
				slow.Unlock()
			}()
			restart = errors.Is(autoUpdateTick(time.Now()), errRestartForUpdate)
		}()
	}
	slow.Unlock()
}

// slow holds the checks that may take minutes (package lists, self-update): they
// run in the background and their events are picked up on the next tick, so a
// slow apt or download never delays alerts or the CPU sample.
var slow struct {
	sync.Mutex
	updating      bool
	updateRestart bool
	secRunning    bool
	secReady      []Event
}

func secUpdatesAsync(rules []Rule, now time.Time) []Event {
	slow.Lock()
	defer slow.Unlock()
	out := slow.secReady
	slow.secReady = nil
	if !slow.secRunning {
		slow.secRunning = true
		go func() {
			defer guard("обновления безопасности")
			var ev []Event
			defer func() {
				slow.Lock()
				slow.secRunning = false
				slow.secReady = append(slow.secReady, ev...)
				slow.Unlock()
			}()
			ev = secUpdatesTick(rules, now)
		}()
	}
	return out
}

func (d *daemon) sampleCPU() float64 {
	s, _, err := readCPUSample()
	if err != nil {
		logf("чтение /proc/stat: %v", err)
		return -1
	}
	if !d.hasPrev {
		time.Sleep(300 * time.Millisecond)
		d.prevCPU, d.hasPrev = s, true
		if s, _, err = readCPUSample(); err != nil {
			return -1
		}
	}
	u := cpuUsagePercent(d.prevCPU, s)
	d.prevCPU = s
	return u
}

func (d *daemon) tick() {
	now := nowMs()
	usage := d.sampleCPU()
	d.lastCPU = usage
	if usage >= 0 {
		if err := writeJSONAtomic(cpuPath(), cpuFile{Usage: usage, TS: now}, 0o644); err != nil {
			logf("запись %s: %v", cpuPath(), err)
		}
	}

	retryOutbox(time.Now())
	trafficTick(time.Now())
	sitesTick(time.Now())
	diskHistoryTick(time.Now())
	historyTick(time.Now(), usage)

	rules, err := loadRules()
	if err != nil {
		logf("чтение правил: %v", err)
		return
	}
	// Closed silently (no push): the user turned the rule off themselves.
	var offEvents []Event
	for _, key := range d.tracker.Prune(rules) {
		offEvents = append(offEvents, ruleOffEvent(key, d.firing[key], now))
	}
	d.track(offEvents, now)
	snap := collectSnapshot(rules, usage)

	var newEvents []Event
	for _, r := range rules {
		if !r.Enabled {
			continue
		}
		newEvents = append(newEvents, stepRule(d.tracker, r, snap, now)...)
	}
	newEvents = append(newEvents, loginsTick(rules, time.Now())...)
	newEvents = append(newEvents, secUpdatesAsync(rules, time.Now())...)
	d.track(newEvents, now)
	d.remind(rules, time.Now())
	d.digestTick(time.Now())
	if len(newEvents) == 0 && len(offEvents) == 0 {
		return
	}
	_, _ = withStateLock(func() (struct{}, error) {
		ev, err := loadEvents()
		if err != nil {
			ev = []Event{}
		}
		if err := saveEvents(appendEvents(ev, append(offEvents, newEvents...))); err != nil {
			logf("запись событий: %v", err)
		}
		return struct{}{}, nil
	})
	d.notify(newEvents, rules)
}

func (d *daemon) notify(events []Event, rules []Rule) {
	f, err := loadPush()
	if err != nil {
		logf("чтение токенов: %v", err)
		return
	}
	channels := activeChannels()
	if len(f.Tokens) == 0 && len(channels) == 0 {
		return
	}
	now := time.Now()
	if f.MuteUntil > now.Unix() {
		return // maintenance mode: events are in the log, no pushes
	}
	metric := map[string]string{}
	byID := map[string]Rule{}
	for _, r := range rules {
		metric[r.ID] = r.Metric
		byID[r.ID] = r
	}
	var msgs []pushMessage
	for _, e := range events {
		text := func(lg lang) (string, string) {
			title := d.host + ": " + ruleTitle(e.RuleID, e.RuleName, lg)
			if e.State == "resolved" {
				title = d.host + TL(lg, ": решено — ", ": resolved — ") + ruleTitle(e.RuleID, e.RuleName, lg)
			}
			return title, eventText(e, lg)
		}
		queueChannels(channels, channelMsg{
			Host: d.host, State: e.State, RuleID: e.RuleID, Metric: metric[e.RuleID],
			Target: eventTarget(e, byID[e.RuleID]), Critical: channelCriticalMetrics[metric[e.RuleID]], TS: e.TS,
		}, text, now)
		critical := e.State == "firing" && criticalMetrics[metric[e.RuleID]]
		m := alertMessages(f, now, text, ruleKey(e.RuleID, e.Subject), critical)
		decorate(m, metric[e.RuleID], eventTarget(e, byID[e.RuleID]), e.State)
		msgs = append(msgs, m...)
	}
	if len(msgs) == 0 {
		return
	}
	sent, dead, err := sendPush(msgs)
	if err != nil {
		logf("отправка push: %v", err)
		if sent == 0 {
			queuePush(msgs, now)
		}
	}
	pruneDeadTokens(dead)
}
