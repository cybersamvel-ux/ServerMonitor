package main

import (
	"bufio"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/http/httptest"
	"net/mail"
	"strings"
	"sync"
	"testing"
	"time"
)

const tgTok = "123456789:AAExampleExampleExampleExample12345"

func tempDirs(t *testing.T) {
	t.Helper()
	oc, os := configDir, stateDir
	configDir, stateDir = t.TempDir(), t.TempDir()
	t.Cleanup(func() { configDir, stateDir = oc, os })
}

type recorder struct {
	mu     sync.Mutex
	paths  []string
	bodies []string
	heads  []http.Header
	status int
	reply  string
}

func (r *recorder) ServeHTTP(w http.ResponseWriter, q *http.Request) {
	b, _ := io.ReadAll(q.Body)
	r.mu.Lock()
	defer r.mu.Unlock()
	r.paths, r.bodies, r.heads = append(r.paths, q.URL.Path), append(r.bodies, string(b)), append(r.heads, q.Header)
	if r.status != 0 {
		w.WriteHeader(r.status)
	}
	_, _ = w.Write([]byte(r.reply))
}

func firing() channelMsg {
	return channelMsg{Title: "web1: Диск", Body: "95%", Host: "web1", State: "firing", Metric: "disk", Critical: true, TS: 1}
}

func TestChannelTelegramNtfyWebhook(t *testing.T) {
	rec := &recorder{}
	srv := httptest.NewServer(rec)
	defer srv.Close()

	if err := sendChannel(channel{Kind: "telegram", URL: srv.URL, Token: tgTok, Chat: "-100500", Thread: 7}, firing()); err != nil {
		t.Fatal(err)
	}
	var tg map[string]any
	_ = json.Unmarshal([]byte(rec.bodies[0]), &tg)
	if rec.paths[0] != "/bot"+tgTok+"/sendMessage" || tg["chat_id"] != "-100500" || tg["message_thread_id"] != 7.0 || tg["text"] != "🔴 <b>web1: Диск</b>\n\n95%" {
		t.Fatalf("telegram: %s %v", rec.paths[0], tg)
	}

	if err := sendChannel(channel{Kind: "ntfy", URL: srv.URL, Topic: "ops", Token: "tk_x"}, firing()); err != nil {
		t.Fatal(err)
	}
	var nt map[string]any
	_ = json.Unmarshal([]byte(rec.bodies[1]), &nt)
	if nt["topic"] != "ops" || nt["priority"] != 5.0 || rec.heads[1].Get("Authorization") != "Bearer tk_x" {
		t.Fatalf("ntfy: %v %v", nt, rec.heads[1])
	}

	if err := sendChannel(channel{Kind: "webhook", URL: srv.URL + "/hook", Secret: "s3cret"}, firing()); err != nil {
		t.Fatal(err)
	}
	mac := hmac.New(sha256.New, []byte("s3cret"))
	mac.Write([]byte(rec.bodies[2]))
	var wh map[string]any
	_ = json.Unmarshal([]byte(rec.bodies[2]), &wh)
	if rec.heads[2].Get("X-ServerMonitor-Signature") != "sha256="+hex.EncodeToString(mac.Sum(nil)) || wh["metric"] != "disk" || wh["state"] != "firing" || wh["text"] == "" {
		t.Fatalf("webhook: %v %v", wh, rec.heads[2])
	}
}

func TestChannelErrorsHideTokenAndKnowPermanent(t *testing.T) {
	c := channel{Kind: "telegram", URL: "http://127.0.0.1:1", Token: tgTok, Chat: "1"}
	err := sendChannel(c, firing())
	var perm permanentErr
	if err == nil || strings.Contains(err.Error(), tgTok) || errors.As(err, &perm) {
		t.Fatalf("network error: %v", err)
	}
	rec := &recorder{status: 403, reply: `{"ok":false,"description":"Forbidden: bot was kicked"}`}
	srv := httptest.NewServer(rec)
	defer srv.Close()
	c.URL = srv.URL
	err = sendChannel(c, firing())
	if !errors.As(err, &perm) || !strings.Contains(err.Error(), "bot was kicked") {
		t.Fatalf("403: %v", err)
	}
	for _, code := range []int{429, 502} {
		rec.status = code
		if err = sendChannel(c, firing()); err == nil || errors.As(err, &perm) {
			t.Fatalf("%d must be retried: %v", code, err)
		}
	}
	rec.status = 302 // not followed, not a success
	if err = sendChannel(c, firing()); err == nil {
		t.Fatal("a redirect is not a delivery")
	}
}

func TestChannelSetKeepsAndHidesSecrets(t *testing.T) {
	tempDirs(t)
	res, err := setChannel(channel{Kind: "telegram", Token: tgTok, Chat: "@ops_chat", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	v := res.(channelView)
	out, _ := json.Marshal(v)
	if strings.Contains(string(out), tgTok) || !v.HasToken || v.ID == "" || v.Level != "all" {
		t.Fatalf("view: %s", out)
	}
	// Edited with the token left blank: kept.
	if _, err := setChannel(channel{ID: v.ID, Kind: "telegram", Chat: "42", Level: "critical"}); err != nil {
		t.Fatal(err)
	}
	list, _ := loadChannels()
	if len(list) != 1 || list[0].Token != tgTok || list[0].Chat != "42" || list[0].Level != "critical" {
		t.Fatalf("saved: %+v", list)
	}
	// Another API server must not get the old token.
	if _, err := setChannel(channel{ID: v.ID, Kind: "telegram", Chat: "42", URL: "https://other.example"}); err == nil {
		t.Fatal("token went to another server")
	}

	res, err = setChannel(channel{Kind: "webhook", URL: "https://hooks.slack.com/services/T/B/KEY", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	out, _ = json.Marshal(res)
	if strings.Contains(string(out), "KEY") || !strings.Contains(string(out), "hooks.slack.com") {
		t.Fatalf("webhook view: %s", out)
	}
	if _, err := removeChannel(v.ID); err != nil {
		t.Fatal(err)
	}
	if list, _ = loadChannels(); len(list) != 1 || list[0].Kind != "webhook" {
		t.Fatalf("after remove: %+v", list)
	}
}

func TestChannelValidation(t *testing.T) {
	for name, c := range map[string]channel{
		"token":    {Kind: "telegram", Token: "nope", Chat: "1"},
		"chat":     {Kind: "telegram", Token: tgTok, Chat: "ops chat"},
		"topic":    {Kind: "ntfy", Topic: "a/b"},
		"url":      {Kind: "webhook", URL: "ftp://x"},
		"no pass":  {Kind: "email", Host: "smtp.x.com", User: "a@x.com", To: "b@x.com"},
		"bad to":   {Kind: "email", Host: "smtp.x.com", From: "a@x.com", To: "b"},
		"bad host": {Kind: "email", Host: "smtp x", From: "a@x.com", To: "b@x.com"},
		"kind":     {Kind: "fax"},
	} {
		if _, err := c.normalize(); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	c, err := channel{Kind: "email", Host: " smtp.x.com ", User: "a@x.com", Pass: "p", To: "b@x.com, c@x.com"}.normalize()
	if err != nil || c.Port != 465 || c.Security != "tls" || c.From != "a@x.com" || c.Host != "smtp.x.com" {
		t.Fatalf("defaults: %+v %v", c, err)
	}
	if c, err = (channel{Kind: "ntfy", Topic: "ops"}).normalize(); err != nil || c.URL != ntfyDefaultServer {
		t.Fatalf("ntfy default: %+v %v", c, err)
	}
}

func TestChannelPayloadFromStdin(t *testing.T) {
	b64 := base64.StdEncoding.EncodeToString([]byte(`{"kind":"ntfy","topic":"x"}`))
	var c channel
	// sudo didn't ask, so its password line is still there.
	if err := channelPayload("-", strings.NewReader("password\n"+b64+"\n"), &c); err != nil || c.Topic != "x" {
		t.Fatalf("%+v %v", c, err)
	}
	if err := channelPayload("%%%", nil, &c); err == nil {
		t.Fatal("bad base64 accepted")
	}
}

func TestChannelQueue(t *testing.T) {
	tempDirs(t)
	rec := &recorder{status: 500}
	srv := httptest.NewServer(rec)
	defer srv.Close()
	okRec := &recorder{}
	okSrv := httptest.NewServer(okRec)
	defer okSrv.Close()
	list := []channel{
		{ID: "bad", Kind: "ntfy", URL: srv.URL, Topic: "a", Enabled: true, Level: "all", Lang: "en"},
		{ID: "good", Kind: "ntfy", URL: okSrv.URL, Topic: "b", Enabled: true, Level: "critical"},
	}
	if err := saveChannels(list); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_000_000, 0)
	clock := func() time.Time { return now }
	text := func(lg lang) (string, string) { return TL(lg, "Заголовок", "Title"), "body" }
	crit := firing()
	minor := crit
	minor.Critical = false
	queueChannels(activeChannels(), crit, text, now)
	queueChannels(activeChannels(), minor, text, now)
	if q := loadChannelQueue(); len(q) != 3 {
		t.Fatalf("queued %d, a critical-only channel skips minor alerts", len(q))
	}

	drainChannels(clock)
	if len(okRec.bodies) != 1 || !strings.Contains(okRec.bodies[0], "Заголовок") {
		t.Fatalf("good: %v", okRec.bodies)
	}
	// The broken one tried once and keeps both, in order.
	if q := loadChannelQueue(); len(rec.bodies) != 1 || len(q) != 2 || q[0].Attempts != 1 || q[1].Attempts != 0 {
		t.Fatalf("bad: %d tries, %+v", len(rec.bodies), q)
	}
	drainChannels(clock) // not due yet
	if len(rec.bodies) != 1 {
		t.Fatal("retried too early")
	}
	if s := loadChannelStates(); s["good"].OkAt == 0 || s["bad"].FailAt == 0 || !strings.Contains(s["bad"].Error, "500") {
		t.Fatalf("states: %+v", s)
	}

	rec.status = 200
	now = now.Add(5 * time.Minute)
	drainChannels(clock)
	if len(rec.bodies) != 3 || !strings.Contains(rec.bodies[1], "5 min late") || len(loadChannelQueue()) != 0 {
		t.Fatalf("recovery: %v %+v", rec.bodies, loadChannelQueue())
	}
	if s := loadChannelStates(); s["bad"].Error != "" {
		t.Fatalf("error kept after recovery: %+v", s)
	}

	// Too old, or the channel is gone: dropped unsent.
	queueChannels(activeChannels(), crit, text, now)
	_ = saveChannels(list[:1])
	now = now.Add(2 * time.Hour)
	drainChannels(clock)
	if len(loadChannelQueue()) != 0 || len(rec.bodies) != 3 || len(okRec.bodies) != 1 {
		t.Fatal("stale messages were sent or kept")
	}
}

func TestDaemonNotifiesChannelsWithoutPhones(t *testing.T) {
	tempDirs(t)
	if err := saveChannels([]channel{{ID: "a", Kind: "ntfy", URL: "http://x", Topic: "a", Enabled: true, Level: "all"}, {ID: "off", Kind: "ntfy", URL: "http://x", Topic: "b", Level: "all"}}); err != nil {
		t.Fatal(err)
	}
	d := &daemon{host: "web1"}
	ev := []Event{{RuleID: "r", RuleName: "Диск", State: "firing", TS: 5}}
	rules := []Rule{{ID: "r", Metric: "disk", Enabled: true}}
	d.notify(ev, rules)
	q := loadChannelQueue()
	if len(q) != 1 || q[0].Channel != "a" || !q[0].Msg.Critical || q[0].Msg.Metric != "disk" || !strings.HasPrefix(q[0].Msg.Title, "web1: ") {
		t.Fatalf("queue: %+v", q)
	}
	// Maintenance silences channels too.
	_ = savePush(pushFile{MuteUntil: time.Now().Unix() + 600})
	d.notify(ev, rules)
	if len(loadChannelQueue()) != 1 {
		t.Fatal("muted alert queued")
	}
}

func TestAchat(t *testing.T) {
	tempDirs(t)
	tok := "7000000123:" + strings.Repeat("aB3_-", 8) + "xyz"
	c, err := channel{Kind: "achat", Token: tok, Chat: "-7000000099"}.normalize()
	if err != nil || c.botURL("getMe") != "https://api.a-chat.app/bot"+tok+"/getMe" {
		t.Fatalf("%+v %v", c, err)
	}
	if _, err := (channel{Kind: "achat", Token: "x", Chat: "1"}).normalize(); err == nil || !strings.Contains(err.Error(), "@achatbot") {
		t.Fatalf("bad token: %v", err)
	}

	hook := false
	var sent map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch strings.TrimPrefix(r.URL.Path, "/bot"+tok+"/") {
		case "getMe":
			_, _ = w.Write([]byte(`{"ok":true,"result":{"id":7000000123,"is_bot":true,"username":"ops_bot"}}`))
		case "getUpdates":
			if hook {
				w.WriteHeader(409)
				_, _ = w.Write([]byte(`{"ok":false,"error_code":409,"description":"Conflict: can't use getUpdates method while webhook is active"}`))
				return
			}
			_, _ = w.Write([]byte(`{"ok":true,"result":[
				{"update_id":1,"message":{"chat":{"id":7000000042,"type":"private","first_name":"Ann"},"text":"/start"}},
				{"update_id":2,"my_chat_member":{"chat":{"id":-7000000098,"type":"supergroup","title":"Old"},"new_chat_member":{"status":"member"}}},
				{"update_id":3,"my_chat_member":{"chat":{"id":-7000000098,"type":"supergroup","title":"Old"},"new_chat_member":{"status":"left"}}},
				{"update_id":4,"my_chat_member":{"chat":{"id":-7000000099,"type":"supergroup","title":"Ops","is_forum":true},"new_chat_member":{"status":"member"}}}]}`))
		case "getForumTopics":
			_, _ = w.Write([]byte(`{"ok":true,"result":[{"message_thread_id":5,"name":"Alerts"},{"message_thread_id":6,"name":"Shut","is_closed":true}]}`))
		case "sendMessage":
			_ = json.NewDecoder(r.Body).Decode(&sent)
			_, _ = w.Write([]byte(`{"ok":true,"result":{}}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()

	res, err := botChats(channel{Kind: "achat", URL: srv.URL, Token: tok})
	if err != nil {
		t.Fatal(err)
	}
	got := res.(map[string]any)
	chats := got["chats"].([]botChat)
	if got["bot"] != "ops_bot" || len(chats) != 3 || chats[0].Name != "Ops" || chats[1].Thread != 5 || chats[1].Topic != "Alerts" || chats[2].ID != "7000000042" {
		t.Fatalf("%+v", got)
	}
	hook = true
	if res, err = botChats(channel{Kind: "achat", URL: srv.URL, Token: tok}); err != nil || res.(map[string]any)["webhook"] != true || res.(map[string]any)["bot"] != "ops_bot" {
		t.Fatalf("webhook: %+v %v", res, err)
	}

	m := firing()
	m.Title, m.Body = "web1: <Диск>", "a & b"
	if err := sendChannel(channel{Kind: "achat", URL: srv.URL, Token: tok, Chat: "-7000000099", Thread: 5}, m); err != nil {
		t.Fatal(err)
	}
	if sent["text"] != "🔴 <b>web1: &lt;Диск&gt;</b>\n\na &amp; b" || sent["parse_mode"] != "HTML" || sent["message_thread_id"] != 5.0 {
		t.Fatalf("sent: %v", sent)
	}
}

func TestTelegramChats(t *testing.T) {
	raw := []byte(`{"ok":true,"result":[
		{"message":{"chat":{"id":11,"type":"private","first_name":"Ann","last_name":"Lee"}}},
		{"my_chat_member":{"chat":{"id":-1002233445566,"type":"supergroup","title":"Ops"}}},
		{"message":{"chat":{"id":11,"type":"private","first_name":"Ann"}}},
		{"channel_post":{"chat":{"id":-100,"type":"channel","title":"News"}}},
		{"callback_query":{}}]}`)
	got, _ := parseBotChats(raw)
	if len(got) != 3 || got[0].Name != "News" || got[1].ID != "11" || got[2].ID != "-1002233445566" || got[2].Name != "Ops" {
		t.Fatalf("%+v", got)
	}
}

// fakeSMTP accepts one message on localhost and returns what it got.
func fakeSMTP(t *testing.T, ext string, authReply string) (int, chan string) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	got := make(chan string, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		r := bufio.NewReader(conn)
		say := func(s string) { _, _ = conn.Write([]byte(s + "\r\n")) }
		say("220 test")
		var log strings.Builder
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				got <- log.String()
				return
			}
			log.WriteString(line)
			switch cmd := strings.ToUpper(line); {
			case strings.HasPrefix(cmd, "EHLO"):
				say("250-test")
				say("250 " + ext)
			case strings.HasPrefix(cmd, "AUTH LOGIN"):
				say("334 " + base64.StdEncoding.EncodeToString([]byte("Username:")))
				u, _ := r.ReadString('\n')
				say("334 " + base64.StdEncoding.EncodeToString([]byte("Password:")))
				p, _ := r.ReadString('\n')
				log.WriteString(u + p)
				say(authReply)
			case strings.HasPrefix(cmd, "AUTH"):
				say(authReply)
			case strings.HasPrefix(cmd, "DATA"):
				say("354 go")
				for {
					l, err := r.ReadString('\n')
					if err != nil || l == ".\r\n" {
						break
					}
					log.WriteString(l)
				}
				say("250 ok")
			case strings.HasPrefix(cmd, "QUIT"):
				say("221 bye")
				got <- log.String()
				return
			default:
				say("250 ok")
			}
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, got
}

func TestChannelEmail(t *testing.T) {
	port, got := fakeSMTP(t, "AUTH LOGIN", "235 ok")
	c := channel{Kind: "email", Host: "127.0.0.1", Port: port, Security: "none", User: "a@x.com", Pass: "pw", From: "a@x.com", To: "Bob <b@x.com>, c@x.com"}
	m := firing()
	m.Title = "web1: Диск\r\nBcc: evil@x.com"
	if err := sendChannel(c, m); err != nil {
		t.Fatal(err)
	}
	log := <-got
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	for _, want := range []string{"RCPT TO:<b@x.com>", "RCPT TO:<c@x.com>", b64("a@x.com"), b64("pw")} {
		if !strings.Contains(log, want) {
			t.Errorf("missing %q in\n%s", want, log)
		}
	}
	i := strings.Index(log, "From:")
	msg, err := mail.ReadMessage(strings.NewReader(log[i:]))
	if err != nil {
		t.Fatal(err)
	}
	subj, _ := new(mime.WordDecoder).DecodeHeader(msg.Header.Get("Subject"))
	body, _ := io.ReadAll(base64.NewDecoder(base64.StdEncoding, msg.Body))
	if msg.Header.Get("Bcc") != "" || !strings.HasPrefix(subj, "🔴 web1: Диск") || !strings.Contains(string(body), "95%") {
		t.Fatalf("subject %q, body %q, header %v", subj, body, msg.Header)
	}

	port, _ = fakeSMTP(t, "AUTH PLAIN", "535 bad password")
	c.Port = port
	var perm permanentErr
	if err := sendChannel(c, firing()); !errors.As(err, &perm) || !strings.Contains(err.Error(), "bad password") {
		t.Fatalf("535: %v", err)
	}

	// No STARTTLS offered: refuse instead of sending the password in the clear.
	port, got = fakeSMTP(t, "AUTH PLAIN", "235 ok")
	c.Port, c.Security = port, "starttls"
	if err := sendChannel(c, firing()); !errors.As(err, &perm) {
		t.Fatalf("starttls: %v", err)
	}
	if log := <-got; strings.Contains(log, "AUTH") {
		t.Fatalf("password sent without TLS:\n%s", log)
	}
}
