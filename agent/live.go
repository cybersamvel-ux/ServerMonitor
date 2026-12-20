package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync/atomic"
	"time"
)

// Live Activity: while a phone wants it (`smagent push live <token> on`), the
// numbers and firing alerts go to the relay once a minute, and at once when an
// alert starts or ends. The relay draws them on the phone's Lock Screen.

// liveEvery is a little under a minute: ticks come every 15 s.
const liveEvery = 55 * time.Second

type liveAlert struct {
	RU string `json:"ru"`
	EN string `json:"en"`
}

type liveReport struct {
	Phones map[string]string `json:"phones"` // push token → this server's id on that phone
	CPU    float64           `json:"cpu"`
	RAM    float64           `json:"ram"`
	Disk   float64           `json:"disk"` // percent; -1 = unknown
	Alerts []liveAlert       `json:"alerts"`
}

var liveBusy atomic.Bool

// livePhones: who wants the numbers, with the id the app knows this server by.
func livePhones(f pushFile) map[string]string {
	out := map[string]string{}
	for _, t := range f.Tokens {
		if id := f.Phones[t].ID; f.Live[t] && id != "" {
			out[t] = id
		}
	}
	return out
}

func (d *daemon) liveAlerts() []liveAlert {
	out := []liveAlert{}
	var keys []string
	for k := range d.firing {
		if d.tracker.IsFiring(k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		e := d.firing[k].Event
		out = append(out, liveAlert{RU: eventText(e, langRU), EN: eventText(e, langEN)})
	}
	return out[:min(len(out), 10)]
}

func (d *daemon) liveTick(now time.Time) {
	f, err := loadPush()
	if err != nil || len(f.Live) == 0 {
		return
	}
	phones := livePhones(f)
	t, err := loadTransport()
	if err != nil {
		return
	}
	// Each relay gets only the phones of its account.
	groups := map[relayCfg]map[string]string{}
	for tok, id := range phones {
		if r := t.relayFor(tok); r != nil {
			if groups[*r] == nil {
				groups[*r] = map[string]string{}
			}
			groups[*r][tok] = id
		}
	}
	if len(groups) == 0 {
		return
	}
	alerts := []liveAlert{}
	if f.MuteUntil <= now.Unix() {
		alerts = d.liveAlerts()
	}
	if now.Sub(d.livedAt) < liveEvery && slices.Equal(alerts, d.livedAlerts) {
		return
	}
	if !liveBusy.CompareAndSwap(false, true) {
		return
	}
	d.livedAt, d.livedAlerts = now, alerts
	r := liveReport{CPU: d.lastCPU, RAM: -1, Disk: -1, Alerts: alerts}
	if mem, _, err := readMemory(); err == nil && mem.Total > 0 {
		r.RAM = float64(mem.Used) / float64(mem.Total) * 100
	}
	if total, used, err := diskUsage(rootPath()); err == nil && total > 0 {
		r.Disk = float64(used) / float64(total) * 100
	}
	// In the background: a slow network must not hold up the alerts.
	go func() {
		defer guard("Live Activity")
		defer liveBusy.Store(false)
		for relay, list := range groups {
			r.Phones = list
			stopLive(sendLive(&relay, r))
		}
	}()
}

// sendLive returns the phones that no longer want the numbers. A lost report is
// not repeated: the next one is a minute away.
func sendLive(relay *relayCfg, r liveReport) []string {
	base, ok := strings.CutSuffix(relay.URL, "/relay")
	if !ok {
		return nil // someone's own relay
	}
	body, _ := json.Marshal(r)
	req, err := http.NewRequest(http.MethodPost, base+"/live/report", bytes.NewReader(body))
	if err != nil {
		return nil
	}
	req.Header.Set("Authorization", "Bearer "+relay.Secret)
	req.Header.Set("Content-Type", "application/json")
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	var out struct {
		Off []string `json:"off"`
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK || json.Unmarshal(raw, &out) != nil {
		return nil
	}
	// Only phones in this report: one relay can't stop another's.
	var off []string
	for _, t := range out.Off {
		if _, ours := r.Phones[t]; ours {
			off = append(off, t)
		}
	}
	return off
}

func stopLive(tokens []string) {
	if len(tokens) == 0 {
		return
	}
	_, _ = withStateLock(func() (struct{}, error) {
		f, err := loadPush()
		if err != nil {
			return struct{}{}, nil
		}
		for _, t := range tokens {
			delete(f.Live, t)
		}
		if err := savePush(f); err != nil {
			logf("запись %s: %v", pushPath(), err)
		}
		return struct{}{}, nil
	})
}
