package main

// The agent watches over itself. The owner removes it as before (the app, or
// install.sh --uninstall); what changes is that nobody does it unnoticed:
//   - servermetric.dev hears from it every minute. Silent for 5 minutes (killed,
//     the server off, the network gone), and the phones are told from there.
//   - Stopped, it says so on the way out. Back within 2 minutes, it was a restart
//     (an update, new settings) and nothing is said; otherwise "the agent stopped".
//   - Removed, it says so at once, everywhere: the owner who did it sees it was
//     done, anyone else's removal doesn't go unnoticed.
//   - Its program or service file changed, not by its own update: an alert.
// Root can still do anything on its own server; this is so it shows.

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"
)

const (
	beatEvery  = time.Minute
	guardEvery = 5 * time.Minute
	// An update or a reinstall within this long changes files on purpose.
	selfUpdateGrace = 15 * time.Minute
)

func selfUpdatePath() string { return filepath.Join(stateDir, ".self-update") }
func removingPath() string   { return filepath.Join(stateDir, ".removing") }
func agentIDPath() string    { return filepath.Join(stateDir, "agent-id") }

// noteSelfUpdate: the agent's own files are about to change on purpose.
func noteSelfUpdate() {
	if ensureStateDir() == nil {
		_ = os.WriteFile(selfUpdatePath(), []byte(time.Now().UTC().Format(time.RFC3339)), 0o600)
	}
}

func recentSelfUpdate(now time.Time) bool {
	st, err := os.Stat(selfUpdatePath())
	return err == nil && now.Sub(st.ModTime()) < selfUpdateGrace
}

// agentID: this agent among the account's others, made once.
func agentID() string {
	if b, err := os.ReadFile(agentIDPath()); err == nil {
		if id := strings.TrimSpace(string(b)); len(id) == 32 {
			return id
		}
	}
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	id := hex.EncodeToString(b)
	if ensureStateDir() == nil {
		_ = os.WriteFile(agentIDPath(), []byte(id+"\n"), 0o644)
	}
	return id
}

// ---------- its own files ----------

// guardFiles: the program and the service file that starts it.
func guardFiles() []string {
	var out []string
	if exe, err := os.Executable(); err == nil {
		if real, err := filepath.EvalSymlinks(exe); err == nil {
			exe = real
		}
		out = append(out, exe)
	}
	for _, p := range []string{
		"/etc/systemd/system/smagent.service", "/etc/init.d/smagent", "/usr/local/etc/rc.d/smagent",
		"/etc/sv/smagent/run", "/etc/runit/sv/smagent/run",
	} {
		if fileExists(p) {
			out = append(out, p)
		}
	}
	return out
}

func fileHash(p string) string {
	f, err := os.Open(p)
	if err != nil {
		return "gone"
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, io.LimitReader(f, 512<<20)); err != nil {
		return "unreadable"
	}
	return hex.EncodeToString(h.Sum(nil))
}

type fileGuard struct {
	hashes map[string]string
	at     time.Time
}

func newFileGuard(now time.Time) *fileGuard {
	g := &fileGuard{hashes: map[string]string{}, at: now}
	for _, p := range guardFiles() {
		g.hashes[p] = fileHash(p)
	}
	return g
}

// tick: an alert for each file changed since the last look, unless the agent's own
// update or a reinstall changed it.
func (g *fileGuard) tick(now time.Time) []Event {
	if g == nil || now.Sub(g.at) < guardEvery {
		return nil
	}
	g.at = now
	planned := recentSelfUpdate(now)
	var out []Event
	ms := now.UnixMilli()
	for p, was := range g.hashes {
		is := fileHash(p)
		if is == was {
			continue
		}
		g.hashes[p] = is
		if planned {
			continue
		}
		ru, en := "Изменён файл агента "+p, "Agent file changed: "+p
		if is == "gone" {
			ru, en = "Удалён файл агента "+p, "Agent file deleted: "+p
		}
		e := Event{
			ID: newEventID(ms), RuleID: "agent-guard", RuleName: "smagent", State: "info", Metric: "agent_changed",
			Value: 1, TS: ms, Subject: p,
			Message:   ru + ". Если это не вы и не обновление агента, сервер могли взломать.",
			MessageEn: en + ". If it wasn't you or an agent update, the server may be compromised.",
		}
		e.Title, e.TitleEn = eventTitle(e, langRU), eventTitle(e, langEN)
		out = append(out, e)
	}
	return out
}

// ---------- servermetric.dev hears from it ----------

type beatReport struct {
	Agent string `json:"agent"`
	Every int    `json:"every"` // seconds
	// "stopped" | "removed" on the way out.
	Stop string `json:"stop,omitempty"`
	// Ready for each phone: sent by servermetric.dev when the agent falls silent,
	// when it stopped and didn't come back, and when it is heard again.
	Silent  []pushMessage `json:"silent"`
	Stopped []pushMessage `json:"stopped"`
	Back    []pushMessage `json:"back"`
}

var beatBusy atomic.Bool

// The Windows service manager stops the daemon here instead of with a signal.
var (
	serviceStop    = make(chan struct{})
	serviceStopped atomic.Bool
	systemShutdown atomic.Bool
)

func stopFromService(shutdown bool) {
	systemShutdown.Store(shutdown)
	if serviceStopped.CompareAndSwap(false, true) {
		close(serviceStop)
	}
}

// beatTick: every minute, to each account's servermetric.dev.
func (d *daemon) beatTick(now time.Time) {
	if now.Sub(d.beatAt) < beatEvery || !beatBusy.CompareAndSwap(false, true) {
		return
	}
	d.beatAt = now
	go func() {
		defer guard("сигнал servermetric.dev")
		defer beatBusy.Store(false)
		d.beat(now, "", 10*time.Second)
	}()
}

// beat sends the reports; stop is "" on the usual minute.
func (d *daemon) beat(now time.Time, stop string, wait time.Duration) {
	f, err := loadPush()
	if err != nil || len(f.Tokens) == 0 {
		return
	}
	t, err := loadTransport()
	if err != nil {
		return
	}
	msgs := func(metric, ru, en, bodyRU, bodyEN string) []pushMessage {
		text := func(lg lang) (string, string) { return TL(lg, ru, en), TL(lg, bodyRU, bodyEN) }
		m := alertMessages(f, now, text, "agent-guard|"+metric, true)
		e := Event{Metric: metric, State: "firing", TS: now.UnixMilli()}
		if metric == "agent_back" {
			e.State = "resolved"
		}
		decorate(m, e)
		f.address(m, d.host, alertIcon(metric, e.State), "")
		return m
	}
	silent := msgs("agent_silent", "Агент не выходит на связь", "Agent is not responding",
		"Больше 5 минут ни слова от smagent: сервер выключен, нет сети, или агент остановлен.",
		"Not a word from smagent for over 5 minutes: the server is off, offline, or the agent was stopped.")
	stopped := msgs("agent_stopped", "Агент остановлен", "Agent stopped",
		"smagent остановили, и он не вернулся. Алертов с сервера не будет, пока его не запустят.",
		"smagent was stopped and didn't come back. No alerts from the server until it is started.")
	back := msgs("agent_back", "Агент снова на связи", "Agent is back", "smagent снова присылает данные.", "smagent is reporting again.")
	if f.MuteUntil > now.Unix() {
		silent, stopped = nil, nil // maintenance: the owner is at work on it
	}
	id := agentID()
	// Each servermetric.dev gets only its own account's phones.
	groups := map[relayCfg]*beatReport{}
	pick := func(list []pushMessage, add func(*beatReport, pushMessage)) {
		for _, m := range list {
			r := t.relayFor(m.To)
			if r == nil || !strings.HasSuffix(r.URL, "/relay") {
				continue
			}
			if groups[*r] == nil {
				groups[*r] = &beatReport{Agent: id, Every: int(beatEvery / time.Second), Stop: stop,
					Silent: []pushMessage{}, Stopped: []pushMessage{}, Back: []pushMessage{}}
			}
			add(groups[*r], m)
		}
	}
	pick(silent, func(b *beatReport, m pushMessage) { b.Silent = append(b.Silent, m) })
	pick(stopped, func(b *beatReport, m pushMessage) { b.Stopped = append(b.Stopped, m) })
	pick(back, func(b *beatReport, m pushMessage) { b.Back = append(b.Back, m) })
	done := make(chan struct{}, len(groups))
	for relay, r := range groups {
		go func() {
			defer func() { done <- struct{}{} }()
			sendBeat(relay, *r, wait)
		}()
	}
	deadline := time.After(wait)
	for range groups {
		select {
		case <-done:
		case <-deadline:
			return
		}
	}
}

func sendBeat(relay relayCfg, r beatReport, wait time.Duration) {
	base, _ := strings.CutSuffix(relay.URL, "/relay")
	body, _ := json.Marshal(r)
	req, err := http.NewRequest(http.MethodPost, base+"/agent/beat", bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+relay.Secret)
	req.Header.Set("Content-Type", "application/json")
	c := &http.Client{Timeout: wait}
	if resp, err := c.Do(req); err == nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()
	}
}

// ---------- on the way out ----------

// shuttingDown: the whole server is going down, not just the agent. Its return is
// waited for by servermetric.dev: if it stays off, the phones hear of it there.
func shuttingDown() bool {
	if systemShutdown.Load() {
		return true
	}
	if out, _, _ := runCmdTimeout(3*time.Second, "systemctl", "is-system-running"); strings.TrimSpace(out) == "stopping" {
		return true
	}
	return fileExists("/run/nologin") || fileExists("/var/run/nologin")
}

// stopping: the daemon got a stop signal.
func (d *daemon) stopping() {
	if shuttingDown() {
		return
	}
	if !fileExists(removingPath()) {
		d.beat(time.Now(), "stopped", 5*time.Second)
		return
	}
	// Removed: said here at once, on every channel, then servermetric.dev forgets it.
	now := time.Now()
	ms := now.UnixMilli()
	e := Event{ID: newEventID(ms), RuleID: "agent-guard", RuleName: "smagent", State: "info", Metric: "agent_removed",
		Value: 1, TS: ms, Subject: "smagent",
		Message:   "smagent удалён с сервера. Если это не вы, сервер могли взломать.",
		MessageEn: "smagent was removed from the server. If it wasn't you, the server may be compromised.",
	}
	e.Title, e.TitleEn = eventTitle(e, langRU), eventTitle(e, langEN)
	d.notify([]Event{e}, nil)
	sent := make(chan struct{})
	go func() {
		defer close(sent)
		defer guard("каналы при удалении")
		drainChannels(time.Now)
	}()
	select {
	case <-sent:
	case <-time.After(8 * time.Second):
	}
	d.beat(now, "removed", 5*time.Second)
}
