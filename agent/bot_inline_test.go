package main

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func inlineUpdate(id int, from int64, query string) string {
	return fmt.Sprintf(`{"update_id":%d,"inline_query":{"id":"i%d","from":{"id":%d},"query":%q}}`, id, id, from, query)
}

func inlinePress(id int, from int64, data string) string {
	return fmt.Sprintf(`{"update_id":%d,"callback_query":{"id":"q%d","from":{"id":%d},"data":%q,"inline_message_id":"m1"}}`, id, id, from, data)
}

func TestBotInline(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	f.admins[5] = true
	s := startSession(t, channel{Kind: "achat", URL: f.srv.URL, Token: tgTok, Chat: "-100", Bot: "control", Lang: "en"})
	f.push(t, s)
	out := f.push(t, s, inlineUpdate(1, 5, "problems"))
	if strings.Count(out, `"article"`) != 1 || !strings.Contains(out, "No problems") || !strings.Contains(out, "me|al") {
		t.Fatalf("admin: %s", out)
	}
	// An ordinary member or a stranger learns nothing.
	if out = f.push(t, s, inlineUpdate(2, 6, "")); strings.Contains(out, "article") || !strings.Contains(out, "No access") {
		t.Fatalf("stranger: %s", out)
	}
	if out = f.push(t, s, inlinePress(3, 6, "me|al")); strings.Contains(out, "editMessageText") || !strings.Contains(out, "allowed") {
		t.Fatalf("stranger's press: %s", out)
	}
	if out = f.push(t, s, inlinePress(4, 5, "me|al")); !strings.Contains(out, `"inline_message_id":"m1"`) || !strings.Contains(out, "No problems") {
		t.Fatalf("press: %s", out)
	}
	// Nothing can be changed from such a message, whoever presses.
	if out = f.push(t, s, inlinePress(5, 5, "me|do|reboot"), inlinePress(6, 5, "me|mu|3600"), inlinePress(7, 5, "me|rb")); out != "" {
		t.Fatalf("action: %s", out)
	}
}

func TestBotInlineManyServers(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	s := startSession(t, channel{Kind: "achat", URL: f.srv.URL, Token: tgTok, Chat: "42", Bot: "read", Lang: "en", Self: "aa",
		Peers: []botPeer{{"aa", "web"}, {"bb", "mail"}}, Members: []botMember{{ID: 8, Role: "read", Servers: []string{"bb"}}}})
	f.push(t, s)
	if out := f.push(t, s, inlineUpdate(1, 42, "mail")); !strings.Contains(out, "bb|st") || strings.Contains(out, "aa|") {
		t.Fatalf("by name: %s", out)
	}
	// This server isn't shown to them: the other one answers.
	if out := f.push(t, s, inlineUpdate(2, 8, "")); out != "" {
		t.Fatalf("hidden server: %s", out)
	}
}

func TestBotKeyboardAndMenu(t *testing.T) {
	tempDirs(t)
	f := newFakeBot(t)
	s := startSession(t, channel{Kind: "achat", URL: f.srv.URL, Token: tgTok, Chat: "42", Bot: "read", Lang: "ru"})
	s.menuFor = ""
	if out := f.push(t, s); !strings.Contains(out, "setMyCommands") || strings.Contains(out, "reboot") || strings.Contains(out, `"servers"`) {
		t.Fatalf("menu: %s", out)
	}
	if out := f.push(t, s, msgUpdate(1, 42, 42, "private", "/start")); !strings.Contains(out, "resize_keyboard") || !strings.Contains(out, "me|st") || strings.Contains(out, "setMyCommands") {
		t.Fatalf("start: %s", out)
	}
	for i, text := range []string{"🚨 Проблемы", "проблемы", "🚨 Problems"} {
		if out := f.push(t, s, msgUpdate(10+i, 42, 42, "private", text)); !strings.Contains(out, "Проблем нет") {
			t.Fatalf("%s: %s", text, out)
		}
	}
	// In a group such words are people's talk.
	s.chans[0].Chat = "-100"
	if out := f.push(t, s, msgUpdate(20, -100, 42, "supergroup", "проблемы")); out != "" {
		t.Fatalf("group: %s", out)
	}
}

func TestCriticalOnlyIsExplained(t *testing.T) {
	tempDirs(t)
	c := channel{ID: "c1", Kind: "ntfy", Level: "critical", Lang: "ru"}
	m := channelMsg{State: "firing", Metric: "net_out"}
	text := func(lang) (string, string) { return "web: Исходящий трафик", "" }
	queueChannels([]channel{c}, m, text, time.Now())
	m.State = "resolved"
	queueChannels([]channel{c}, m, text, time.Now())
	noteChannel("c1", nil, time.Now())
	if s := loadChannelStates()["c1"]; s.Skipped != 1 || s.SkippedTitle != "web: Исходящий трафик" || s.OkAt == 0 {
		t.Fatalf("%+v", s)
	}
	if !strings.Contains(testBody(c), "не придут") {
		t.Fatal(testBody(c))
	}
	clearSkipped("c1")
	if s := loadChannelStates()["c1"]; s.Skipped != 0 || s.OkAt == 0 {
		t.Fatalf("%+v", s)
	}
}

func TestValueAroundThresholdFiresOnce(t *testing.T) {
	r := Rule{ID: "n", Enabled: true, Metric: "cpu", Op: ">", Threshold: 50}
	tr := NewTracker()
	n := 0
	now := int64(1_000_000)
	for i := 0; i < 20; i++ {
		n += len(stepRule(tr, r, Snapshot{CPU: float64(40 + 20*(i%2))}, now))
		now += 15_000
	}
	if n != 1 {
		t.Fatalf("%d events", n)
	}
	for i := 0; i < 5; i++ {
		n += len(stepRule(tr, r, Snapshot{CPU: 10}, now))
		now += 15_000
	}
	if n != 2 {
		t.Fatalf("not resolved: %d", n)
	}
}

func TestBotTextLayout(t *testing.T) {
	m := channelMsg{Title: "web <1>: cpu в норме", Server: "web <1>", Body: "a < b", State: "resolved", Lasted: 5400}
	if got, want := botText(m, langRU), "✅ <b>Cpu в норме</b>\n🖥 web &lt;1&gt;\n\na &lt; b\n\n⏱ Длилось 1 ч 30 мин"; got != want {
		t.Fatalf("%q", got)
	}
	m.Server, m.Lasted = "", 0 // queued by an older agent
	if got, want := botText(m, langRU), "✅ <b>web &lt;1&gt;: cpu в норме</b>\n\na &lt; b"; got != want {
		t.Fatalf("%q", got)
	}
}
