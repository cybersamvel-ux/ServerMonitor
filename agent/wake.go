package main

import (
	"sync/atomic"
	"time"
)

// Silent pushes: iOS wakes the closed app for a few seconds and it refreshes its
// widgets over SSH. The app asks for them with `smagent push wake`.

// wakeTTL: a wake that comes late is useless, the next one is on its way.
const wakeTTL = 10 * 60

var wakeBusy atomic.Bool

// dueWakes: phones whose interval has passed. last is kept in memory, so after a
// restart the first wake waits a whole interval instead of adding one more.
func dueWakes(f pushFile, last map[string]time.Time, now time.Time) []pushMessage {
	var msgs []pushMessage
	for _, tok := range f.Tokens {
		every := f.Wake[tok]
		if every <= 0 {
			continue
		}
		t, ok := last[tok]
		if !ok {
			last[tok] = now
			continue
		}
		if now.Sub(t) < time.Duration(every)*time.Minute {
			continue
		}
		last[tok] = now
		msgs = append(msgs, pushMessage{
			To:               tok,
			Data:             pushData{ServerID: f.Phones[tok].ID, Wake: true},
			ContentAvailable: true,
			Priority:         "normal",
			TTL:              wakeTTL,
		})
	}
	return msgs
}

func (d *daemon) wakeTick(now time.Time) {
	f, err := loadPush()
	if err != nil || len(f.Wake) == 0 {
		return
	}
	if d.woken == nil {
		d.woken = map[string]time.Time{}
	}
	msgs := dueWakes(f, d.woken, now)
	// In the background: a slow network must not hold up the alerts.
	if len(msgs) == 0 || !wakeBusy.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer guard("обновление виджетов")
		defer wakeBusy.Store(false)
		_, dead, err := sendPush(msgs)
		if err != nil {
			logf("тихий push: %v", err)
		}
		pruneDeadTokens(dead)
	}()
}
