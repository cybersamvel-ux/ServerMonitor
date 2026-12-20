package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeBot is a bot API that keeps updates until they are confirmed.
type fakeBot struct {
	mu      sync.Mutex
	srv     *httptest.Server
	updates []string
	calls   []string // method + body, without getUpdates
	offsets []float64
	admins  map[int64]bool
	fail    int
	failMsg string
}

func newFakeBot(t *testing.T) *fakeBot {
	f := &fakeBot{admins: map[int64]bool{}}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p map[string]any
		_ = json.NewDecoder(r.Body).Decode(&p)
		f.mu.Lock()
		defer f.mu.Unlock()
		method := r.URL.Path[strings.LastIndexByte(r.URL.Path, '/')+1:]
		ok := func(v string) { _, _ = fmt.Fprintf(w, `{"ok":true,"result":%s}`, v) }
		switch method {
		case "getUpdates":
			if f.fail != 0 {
				w.WriteHeader(f.fail)
				_, _ = fmt.Fprintf(w, `{"ok":false,"description":%q}`, f.failMsg)
				return
			}
			off, _ := p["offset"].(float64)
			f.offsets = append(f.offsets, off)
			var keep []string
			for _, u := range f.updates {
				var x botUpdate
				_ = json.Unmarshal([]byte(u), &x)
				if float64(x.ID) >= off {
					keep = append(keep, u)
				}
			}
			f.updates = keep
			ok("[" + strings.Join(keep, ",") + "]")
		case "getMe":
			ok(`{"username":"ops_bot"}`)
		case "getChat":
			ok(`{"id":-100}`) // @ops is the group -100
		case "getChatMember":
			st := "member"
			if f.admins[int64(p["user_id"].(float64))] {
				st = "administrator"
			}
			ok(`{"status":"` + st + `"}`)
		default:
			b, _ := json.Marshal(p)
			f.calls = append(f.calls, method+" "+string(b))
			ok("{}")
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeBot) take() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := strings.Join(f.calls, "\n")
	f.calls = nil
	return out
}

func msgUpdate(id int, chat, from int64, kind, text string) string {
	return fmt.Sprintf(`{"update_id":%d,"message":{"message_id":%d,"chat":{"id":%d,"type":%q},"from":{"id":%d,"first_name":"U%d"},"text":%q}}`, id, id, chat, kind, from, from, text)
}

func btnUpdate(id int, chat, from int64, kind, data string) string {
	return fmt.Sprintf(`{"update_id":%d,"callback_query":{"id":"q%d","from":{"id":%d},"data":%q,"message":{"message_id":77,"chat":{"id":%d,"type":%q}}}}`, id, id, from, data, chat, kind)
}

func startSession(t *testing.T, c channel) *botSession {
	t.Helper()
	c.ID = "b1"
	c.Enabled = true
	n, err := c.normalize()
	if err != nil {
		t.Fatal(err)
	}
	s := newBotSession()
	s.sync, s.me, s.chans, s.lastSeen = true, "ops_bot", []channel{n}, time.Now()
	s.asked, s.menuFor = time.Now(), s.menuKey()
	return s
}

func (f *fakeBot) push(t *testing.T, s *botSession, ups ...string) string {
	t.Helper()
	f.mu.Lock()
	f.updates = append(f.updates, ups...)
	f.mu.Unlock()
	if err := s.poll(time.Now()); err != nil {
		t.Fatal(err)
	}
	return f.take()
}

func TestBotSolo(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	s := startSession(t, channel{Kind: "achat", URL: f.srv.URL, Token: tgTok, Chat: "42", Bot: "control", Lang: "en"})
	rebooted := 0
	old := rebootServer
	rebootServer = func() error { rebooted++; return nil }
	t.Cleanup(func() { rebootServer = old })

	// What waited before the start is skipped: no second reboot after a reboot.
	if out := f.push(t, s, btnUpdate(1, 42, 42, "private", "me|do|reboot")); out != "" || rebooted != 0 {
		t.Fatalf("old update ran: %s", out)
	}
	out := f.push(t, s, msgUpdate(2, 42, 42, "private", "/reboot"))
	if !strings.Contains(out, "me|do|reboot") || rebooted != 0 {
		t.Fatalf("must ask first: %s", out)
	}
	out = f.push(t, s, btnUpdate(3, 42, 42, "private", "me|do|reboot"))
	if rebooted != 1 || !strings.Contains(out, "answerCallbackQuery") || !strings.Contains(out, "editMessageText") {
		t.Fatalf("reboot: %d %s", rebooted, out)
	}
	if _, err := os.Stat(rebootMarkPath()); err != nil {
		t.Fatal("no mark for the back-online message")
	}
	if out = f.push(t, s); out != "" || rebooted != 1 {
		t.Fatal("handled twice")
	}

	if out = f.push(t, s, msgUpdate(4, 42, 42, "private", "/mute 2h")); !strings.Contains(out, "Muted for 2 h") {
		t.Fatalf("mute: %s", out)
	}
	if p, _ := loadPush(); p.MuteUntil < time.Now().Unix()+7000 {
		t.Fatalf("not muted: %+v", p)
	}
	// Text for people and commands for other bots are not ours.
	if out = f.push(t, s, msgUpdate(5, 42, 42, "private", "hello"), msgUpdate(6, 42, 42, "private", "/status@other_bot")); out != "" {
		t.Fatalf("answered: %s", out)
	}
	// Strangers get their number only.
	out = f.push(t, s, msgUpdate(7, 99, 99, "private", "/start"), msgUpdate(8, 99, 99, "private", "/status"), btnUpdate(9, 99, 99, "private", "me|do|reboot"))
	if strings.Count(out, "\n") != 0 || !strings.Contains(out, "99") || rebooted != 1 {
		t.Fatalf("stranger: %s", out)
	}
	// They show up in the app, to be let in.
	if ch := loadSeenChats()[s.bot().tokenKey()]; len(ch) != 2 || ch[0].ID != "99" {
		t.Fatalf("seen: %+v", ch)
	}
}

func TestBotRoles(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	f.admins[5] = true
	group := channel{Kind: "telegram", URL: f.srv.URL, Token: tgTok, Chat: "-100", Bot: "control", Lang: "en"}
	s := startSession(t, group)
	f.push(t, s)
	// No list of people: the group's admins may, others may not.
	if out := f.push(t, s, btnUpdate(1, -100, 6, "supergroup", "me|rb")); strings.Contains(out, "Reboot the server?") {
		t.Fatalf("member: %s", out)
	}
	if out := f.push(t, s, btnUpdate(2, -100, 5, "supergroup", "me|rb")); !strings.Contains(out, "Reboot the server?") {
		t.Fatalf("admin: %s", out)
	}
	if out := f.push(t, s, msgUpdate(3, -100, 6, "supergroup", "/alerts")); !strings.Contains(out, "No problems") {
		t.Fatalf("looking is allowed: %s", out)
	}

	// With a list only those on it may, the group's admins no longer.
	group.Members = []botMember{{ID: 6, Role: "control"}, {ID: 7, Role: "read"}}
	s = startSession(t, group)
	f.push(t, s)
	if out := f.push(t, s, btnUpdate(4, -100, 5, "supergroup", "me|rb")); strings.Contains(out, "Reboot the server?") {
		t.Fatalf("admin not on the list: %s", out)
	}
	if out := f.push(t, s, btnUpdate(5, -100, 6, "supergroup", "me|rb")); !strings.Contains(out, "Reboot the server?") {
		t.Fatalf("on the list: %s", out)
	}
	// Their own private chats work too, each with their rights.
	if out := f.push(t, s, msgUpdate(6, 7, 7, "private", "/reboot")); !strings.Contains(out, "allowed") {
		t.Fatalf("read: %s", out)
	}
	if out := f.push(t, s, msgUpdate(7, 6, 6, "private", "/reboot")); !strings.Contains(out, "do|reboot") {
		t.Fatalf("control: %s", out)
	}
	if out := f.push(t, s, msgUpdate(8, 7, 7, "private", "/mute 1h")); !strings.Contains(out, "allowed") {
		t.Fatalf("read can't mute for all: %s", out)
	}

	// The bot set to "read": nobody controls.
	group.Bot = "read"
	s = startSession(t, group)
	f.push(t, s)
	if out := f.push(t, s, btnUpdate(9, -100, 6, "supergroup", "me|do|reboot")); !strings.Contains(out, "Control is off") {
		t.Fatalf("read bot: %s", out)
	}
}

func TestBotSharedByServers(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	peers := []botPeer{{"aa", "web 1"}, {"bb", "db1"}, {"cc", "mail"}}
	mk := func(self string) *botSession {
		return startSession(t, channel{Kind: "achat", URL: f.srv.URL, Token: tgTok, Chat: "42", Bot: "control", Lang: "en", Peers: peers, Self: self,
			Members: []botMember{{ID: 8, Role: "read", Servers: []string{"bb", "cc"}}}})
	}
	ss := []*botSession{mk("aa"), mk("bb"), mk("cc")}
	// Everyone sees the same updates; returns what each server sent.
	push := func(ups ...string) (out []string) {
		f.mu.Lock()
		f.updates = append(f.updates, ups...)
		f.mu.Unlock()
		for _, s := range ss {
			if err := s.poll(time.Now()); err != nil {
				t.Fatal(err)
			}
			out = append(out, f.take())
		}
		return out
	}
	who := func(out []string) string {
		w := ""
		for i, o := range out {
			if o != "" {
				w += peers[i].K + " "
			}
		}
		return strings.TrimSpace(w)
	}
	push()

	out := push(msgUpdate(1, 42, 42, "private", "/status"))
	if who(out) != "aa" || !strings.Contains(out[0], "bb|st") || !strings.Contains(out[0], "db1") {
		t.Fatalf("one server offers the choice: %v", out)
	}
	// Asked again: the next one answers, the first may be down.
	if out = push(msgUpdate(2, 42, 42, "private", "/status")); who(out) != "bb" {
		t.Fatalf("repeat: %v", out)
	}
	if out = push(msgUpdate(3, 42, 42, "private", "/alerts WEB 1")); who(out) != "aa" || !strings.Contains(out[0], "No problems") {
		t.Fatalf("by name: %v", out)
	}
	if out = push(btnUpdate(4, 42, 42, "private", "cc|al")); who(out) != "cc" {
		t.Fatalf("button: %v", out)
	}
	if out = push(msgUpdate(5, 42, 42, "private", "/restart nginx")); who(out) != "aa" || !strings.Contains(out[0], "bb|rn|nginx") {
		t.Fatalf("keeps the name: %v", out)
	}
	if out = push(btnUpdate(6, 42, 42, "private", "*|mu|3600")); who(out) != "aa bb cc" {
		t.Fatalf("all servers: %v", out)
	}

	// Person 8 sees two servers only, and the first of those answers.
	if out = push(msgUpdate(7, 8, 8, "private", "/status")); who(out) != "bb" || strings.Contains(out[1], "web 1") || !strings.Contains(out[1], "mail") {
		t.Fatalf("hidden server shown: %v", out)
	}
	if out = push(btnUpdate(8, 8, 8, "private", "aa|st")); who(out) != "" {
		t.Fatalf("hidden server answered: %v", out)
	}

	// Nothing is confirmed until the others had time to see it.
	for _, o := range f.offsets {
		if o != 0 {
			t.Fatalf("confirmed too early: %v", f.offsets)
		}
	}
	if err := ss[0].poll(time.Now().Add(3 * time.Minute)); err != nil {
		t.Fatal(err)
	}
	if last := f.offsets[len(f.offsets)-1]; last != 9 {
		t.Fatalf("offset %v", last)
	}
}

func TestBotConflictAndConfig(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	s := startSession(t, channel{Kind: "telegram", URL: f.srv.URL, Token: tgTok, Chat: "42", Bot: "read"})
	f.fail, f.failMsg = 409, "Conflict: terminated by other getUpdates request"
	err := s.poll(time.Now())
	if err == nil || !s.shared(time.Now()) || botBackoff(err, 0, 0) > 3*time.Second {
		t.Fatalf("another reader: %v", err)
	}
	f.failMsg = "Conflict: can't use getUpdates method while webhook is active"
	if err = s.poll(time.Now()); err == nil || botBackoff(err, 0, 0) < time.Minute {
		t.Fatalf("webhook: %v", err)
	}

	ok := channel{Kind: "achat", Token: tgTok, Chat: "42", Bot: "control"}
	for name, c := range map[string]func(c *channel){
		"plain http":    func(c *channel) { c.URL = "http://bots.example" },
		"not in peers":  func(c *channel) { c.Peers, c.Self = []botPeer{{"aa", "x"}}, "bb" },
		"bad key":       func(c *channel) { c.Peers, c.Self = []botPeer{{"a|a", "x"}}, "a|a" },
		"same person":   func(c *channel) { c.Members = []botMember{{ID: 1}, {ID: 1}} },
		"not a person":  func(c *channel) { c.Members = []botMember{{ID: -5}} },
		"digest's time": func(c *channel) { c.Digest = &digestCfg{Every: "day", At: 5000} },
	} {
		x := ok
		c(&x)
		if _, err := x.normalize(); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestAlertsForMembersAndButtons(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	c, err := channel{ID: "b", Enabled: true, Kind: "achat", URL: f.srv.URL, Token: tgTok, Chat: "42", Bot: "control",
		Members: []botMember{{ID: 7, Role: "read", Alerts: true}, {ID: 8, Role: "control"}, {ID: 42, Role: "control", Alerts: true}}}.normalize()
	if err != nil {
		t.Fatal(err)
	}
	if err := saveChannels([]channel{c}); err != nil {
		t.Fatal(err)
	}
	m := firing()
	m.Metric, m.Target = "container_down", strings.Repeat("длинное-имя", 10)
	now := time.Now()
	queueChannels(activeChannels(), m, func(lang) (string, string) { return "t", "b" }, now)
	drainChannels(time.Now)
	calls := strings.Split(f.take(), "\n")
	if len(calls) != 2 {
		t.Fatalf("the chat and one person: %v", calls)
	}
	for _, call := range calls {
		var p struct {
			Chat   string `json:"chat_id"`
			Markup struct {
				Rows [][]botButton `json:"inline_keyboard"`
			} `json:"reply_markup"`
		}
		_ = json.Unmarshal([]byte(call[strings.IndexByte(call, ' '):]), &p)
		restart := false
		for _, row := range p.Markup.Rows {
			for _, b := range row {
				restart = restart || strings.Contains(b.Data, "restart")
				if len(b.Data) > 64 {
					t.Errorf("button data too long: %s", b.Data)
				}
			}
		}
		if (p.Chat == "42") != restart {
			t.Errorf("chat %s, restart button %v", p.Chat, restart)
		}
	}
}

func TestChannelDigestAndBack(t *testing.T) {
	tempDirs(t)
	now := time.Now().UTC()
	c := channel{ID: "b", Enabled: true, Kind: "ntfy", URL: "http://x", Topic: "a", Level: "critical",
		Digest: &digestCfg{Every: "day", At: now.Hour()*60 + now.Minute(), TZ: "0"}}
	if err := saveChannels([]channel{c}); err != nil {
		t.Fatal(err)
	}
	d := &daemon{host: "web1"}
	d.digestTick(now)
	d.digestTick(now)
	if q := loadChannelQueue(); len(q) != 1 || q[0].Msg.RuleID != "digest" {
		t.Fatalf("digest once: %+v", q)
	}
	rememberReboot("b")
	announceBack()
	announceBack()
	if q := loadChannelQueue(); len(q) != 2 || q[1].Msg.RuleID != "reboot" {
		t.Fatalf("back online once: %+v", q)
	}
}

func TestParseMute(t *testing.T) {
	for in, want := range map[string]int{"2h": 7200, "30m": 1800, "45": 2700, "1d": 86400, "2 ч": 7200, "": 0, "x": 0, "-1h": 0, "99d": 0} {
		if got, _ := parseMute(in); got != want {
			t.Errorf("%q: %d", in, got)
		}
	}
}
