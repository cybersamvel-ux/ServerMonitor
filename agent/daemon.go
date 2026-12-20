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
	// How long the alerts that just ended had lasted, seconds.
	lasted map[string]int64
	// woken: when each phone got its last silent push.
	woken map[string]time.Time
	// The last report for Live Activities.
	livedAt     time.Time
	livedAlerts []liveAlert
	// restart: a self-update installed a new binary.
	restart bool
	beatAt  time.Time
	files   *fileGuard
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

	d := &daemon{tracker: NewTracker(), files: newFileGuard(time.Now())}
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
			d.stopping()
			return nil
		case <-serviceStop:
			logf("служба остановлена")
			d.stopping()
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
	d.lasted = nil
	d.track(offEvents, now)
	snap := collectSnapshot(rules, usage)

	var newEvents []Event
	for _, r := range rules {
		if !r.Enabled {
			continue
		}
		newEvents = append(newEvents, stepRule(d.tracker, r, snap, now)...)
	}
	var stale []Event
	for _, key := range d.tracker.Stale(now) {
		stale = append(stale, staleEvent(key, d.firing[key], now))
	}
	d.track(stale, now)
	offEvents = append(offEvents, stale...)
	newEvents = append(newEvents, loginsTick(rules, time.Now())...)
	newEvents = append(newEvents, secUpdatesAsync(rules, time.Now())...)
	newEvents = append(newEvents, d.files.tick(time.Now())...)
	newEvents = append(newEvents, intrusionTick(time.Now())...)
	for i := range newEvents {
		if newEvents[i].Metric == "" {
			for _, r := range rules {
				if r.ID == newEvents[i].RuleID {
					describeEvent(&newEvents[i], r)
				}
			}
		}
	}
	d.track(newEvents, now)
	d.remind(rules, time.Now())
	d.digestTick(time.Now())
	d.wakeTick(time.Now())
	d.liveTick(time.Now())
	d.beatTick(time.Now())
	trimOwnLog(time.Now())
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
	byID := map[string]Rule{}
	for _, r := range rules {
		byID[r.ID] = r
	}
	name := f.serverName(d.host)
	var msgs []pushMessage
	for _, e := range events {
		if e.Quiet {
			continue
		}
		if e.Metric == "" {
			describeEvent(&e, byID[e.RuleID])
		}
		text := func(lg lang) (string, string) { return eventTitle(e, lg), alertBody(e, name, lg) }
		critical := criticalMetrics[e.Metric]
		lasted := int64(0)
		if e.State == "resolved" {
			lasted = d.lasted[ruleKey(e.RuleID, e.Subject)]
		}
		queueChannels(channels, channelMsg{
			Host: d.host, State: e.State, RuleID: e.RuleID, Metric: e.Metric,
			Target: e.Target, Critical: critical, TS: e.TS, Server: alertSubject(e, name), Lasted: lasted,
		}, channelText(text, alertSubject(e, name)), now)
		msgs = append(msgs, d.eventPushes(f, now, e, text, e.State == "firing" && critical)...)
	}
	if len(msgs) == 0 {
		return
	}
	failed, dead := sendEach(msgs)
	queuePush(failed, now)
	pruneDeadTokens(dead)
}
