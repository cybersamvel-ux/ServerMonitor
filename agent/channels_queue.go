package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Messages for the extra channels wait here until delivered: retried after 30 s,
// 1 min, 2 min, then every 5 min, for up to an hour; kept across restarts.
type channelItem struct {
	ID       string     `json:"id"`
	Channel  string     `json:"channel"`
	To       int64      `json:"to,omitempty"` // a member of the bot instead of its chat
	Msg      channelMsg `json:"msg"`
	First    int64      `json:"first"` // unix sec
	Next     int64      `json:"next"`
	Attempts int        `json:"attempts"`
}

// channelState: how the last deliveries went (unix seconds).
type channelState struct {
	OkAt   int64  `json:"okAt,omitempty"`
	FailAt int64  `json:"failAt,omitempty"`
	Error  string `json:"error,omitempty"`
	// Alerts kept back because the channel takes only the critical ones.
	Skipped      int    `json:"skipped,omitempty"`
	SkippedAt    int64  `json:"skippedAt,omitempty"`
	SkippedTitle string `json:"skippedTitle,omitempty"`
}

const channelMaxAge = 60 * 60

func channelStatePath() string  { return filepath.Join(stateDir, "channels-state.json") }
func channelOutboxPath() string { return filepath.Join(stateDir, "channels-outbox.json") }

// Only the daemon uses the queue, so a process-wide lock is enough.
var channelQueueMu sync.Mutex
var channelWake = make(chan struct{}, 1)

func loadChannelQueue() []channelItem {
	var q []channelItem
	if b, err := os.ReadFile(channelOutboxPath()); err == nil {
		_ = json.Unmarshal(b, &q)
	}
	return q
}

func saveChannelQueue(q []channelItem) {
	if len(q) == 0 {
		_ = os.Remove(channelOutboxPath())
		return
	}
	if len(q) > 300 {
		q = q[len(q)-300:]
	}
	if err := ensureStateDir(); err != nil {
		return
	}
	if err := writeJSONAtomic(channelOutboxPath(), q, 0o600); err != nil {
		logf("запись %s: %v", channelOutboxPath(), err)
	}
}

func randomID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// queueChannels hands a message to every channel that wants it, in that
// channel's language.
func queueChannels(list []channel, m channelMsg, text pushText, now time.Time) {
	var add []channelItem
	for _, c := range list {
		if c.Level == "critical" && !m.Critical {
			if m.State == "firing" {
				title, _ := text(parseLang(c.Lang))
				noteSkipped(c.ID, title, now)
			}
			continue
		}
		x := m
		x.Title, x.Body = text(parseLang(c.Lang))
		// A bot shared by several servers knows this one's name in the app.
		for _, p := range c.Peers {
			if p.K == c.Self && m.Host != "" {
				if rest, ok := strings.CutPrefix(x.Title, m.Host+": "); ok {
					x.Title = p.N + ": " + rest
				}
				if x.Server == m.Host || strings.HasPrefix(x.Title, p.N+": ") {
					x.Server = p.N
				}
			}
		}
		it := channelItem{Channel: c.ID, Msg: x, First: now.Unix(), Next: now.Unix()}
		for _, to := range append([]int64{0}, c.alertMembers()...) {
			it.ID, it.To = randomID(), to
			add = append(add, it)
		}
	}
	if len(add) == 0 {
		return
	}
	channelQueueMu.Lock()
	saveChannelQueue(append(loadChannelQueue(), add...))
	channelQueueMu.Unlock()
	select {
	case channelWake <- struct{}{}:
	default:
	}
}

// channelWorker sends what is queued until the daemon exits.
func channelWorker() {
	t := time.NewTicker(daemonInterval)
	defer t.Stop()
	for {
		func() {
			defer guard("каналы уведомлений")
			drainChannels(time.Now)
		}()
		select {
		case <-channelWake:
		case <-t.C:
		}
	}
}

// drainChannels tries every message whose time has come. Channels are served side
// by side; after a failure the channel's later messages wait, keeping the order.
func drainChannels(clock func() time.Time) {
	channelQueueMu.Lock()
	q := loadChannelQueue()
	channelQueueMu.Unlock()
	if len(q) == 0 {
		return
	}
	byID := map[string]channel{}
	for _, c := range activeChannels() {
		byID[c.ID] = c
	}
	type dest struct {
		id string
		to int64
	}
	groups := map[dest][]channelItem{}
	for _, it := range q {
		d := dest{it.Channel, it.To}
		groups[d] = append(groups[d], it)
	}
	var wg sync.WaitGroup
	for d, items := range groups {
		c, ok := byID[d.id]
		if ok && d.to != 0 {
			c, ok = c.forMember(d.to)
		}
		if !ok { // removed or switched off meanwhile
			for _, it := range items {
				updateItem(it.ID, nil)
			}
			continue
		}
		wg.Add(1)
		go func(c channel, items []channelItem) {
			defer wg.Done()
			defer guard("канал " + c.Kind)
			for _, it := range items {
				if !tryItem(c, it, clock) {
					return
				}
			}
		}(c, items)
	}
	wg.Wait()
}

// tryItem sends one message; false = the channel isn't working now, stop here.
func tryItem(c channel, it channelItem, clock func() time.Time) bool {
	now := clock().Unix()
	if now < it.Next {
		return false
	}
	if now-it.First > channelMaxAge {
		logf("канал %s: сообщение не доставлено за час, отброшено", c.Kind)
		updateItem(it.ID, nil)
		return true
	}
	m := it.Msg
	if late := (now - it.First) / 60; late >= 2 {
		m.Body += TL(parseLang(c.Lang), fmt.Sprintf(" (доставлено с задержкой %d мин)", late), fmt.Sprintf(" (delivered %d min late)", late))
	}
	err := sendChannel(c, m)
	if it.To == 0 { // a member who blocked the bot is no fault of the channel
		noteChannel(c.ID, err, clock())
	}
	var perm permanentErr
	if err == nil || errors.As(err, &perm) {
		if err != nil {
			logf("канал %s: %v", c.Kind, err)
		}
		updateItem(it.ID, nil)
		return true
	}
	if it.Attempts == 0 {
		logf("канал %s: %v, повторю", c.Kind, err)
	}
	it.Attempts++
	it.Next = clock().Unix() + outboxDelay(it.Attempts)
	updateItem(it.ID, &it)
	return false
}

// updateItem replaces a queued message (nil = removes it). The file is read
// again: new messages may have been queued meanwhile.
func updateItem(id string, with *channelItem) {
	channelQueueMu.Lock()
	defer channelQueueMu.Unlock()
	var rest []channelItem
	for _, it := range loadChannelQueue() {
		if it.ID != id {
			rest = append(rest, it)
		} else if with != nil {
			rest = append(rest, *with)
		}
	}
	saveChannelQueue(rest)
}

var channelStateMu sync.Mutex

func loadChannelStates() map[string]channelState {
	m := map[string]channelState{}
	if b, err := os.ReadFile(channelStatePath()); err == nil {
		_ = json.Unmarshal(b, &m)
	}
	return m
}

func noteChannel(id string, err error, now time.Time) {
	channelStateMu.Lock()
	defer channelStateMu.Unlock()
	m := loadChannelStates()
	s := m[id]
	if err == nil {
		s.OkAt, s.FailAt, s.Error = now.Unix(), 0, ""
	} else {
		s.FailAt, s.Error = now.Unix(), cutRunes(err.Error(), 300)
	}
	m[id] = s
	saveChannelStates(m)
}

func saveChannelStates(m map[string]channelState) {
	if e := ensureStateDir(); e == nil {
		_ = writeJSONAtomic(channelStatePath(), m, 0o600)
	}
}

// noteSkipped lets the app say why an alert didn't arrive.
func noteSkipped(id, title string, now time.Time) {
	channelStateMu.Lock()
	defer channelStateMu.Unlock()
	m := loadChannelStates()
	s := m[id]
	s.Skipped++
	s.SkippedAt, s.SkippedTitle = now.Unix(), cutRunes(title, 120)
	m[id] = s
	saveChannelStates(m)
}

func clearSkipped(id string) {
	channelStateMu.Lock()
	defer channelStateMu.Unlock()
	m := loadChannelStates()
	if s := m[id]; s.Skipped > 0 {
		s.Skipped, s.SkippedAt, s.SkippedTitle = 0, 0, ""
		m[id] = s
		saveChannelStates(m)
	}
}
