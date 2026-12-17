package main

import (
	"strings"
	"testing"
	"time"
)

func TestLangSelect(t *testing.T) {
	for in, want := range map[string]lang{"": langRU, "ru": langRU, "en": langEN, "en_US.UTF-8": langEN, "EN": langEN, "de": langRU} {
		if got := parseLang(in); got != want {
			t.Errorf("parseLang(%q) = %q", in, got)
		}
	}
	old := cliLang
	defer func() { cliLang = old }()
	cliLang = langEN
	if T("да", "yes") != "yes" {
		t.Fatal("T en")
	}
	err := badArgs(T("Неизвестная команда %q", "Unknown command %q"), "x")
	if err.Error() != `Unknown command "x"` {
		t.Fatalf("%q", err)
	}
	cliLang = langRU
	if T("да", "yes") != "да" || TL(langEN, "да", "yes") != "yes" {
		t.Fatal("T ru")
	}
}

func TestEventMessageEnglish(t *testing.T) {
	r := Rule{ID: "c", Name: "CPU", Enabled: true, Metric: "cpu", Op: ">", Threshold: 90, ForSeconds: 120}
	tr := NewTracker()
	stepRule(tr, r, Snapshot{CPU: 95}, 1000)
	ev := stepRule(tr, r, Snapshot{CPU: 95}, 121_000)
	if len(ev) != 1 || ev[0].MessageEn == "" || ev[0].Message == "" {
		t.Fatalf("%+v", ev)
	}
	if ev[0].MessageEn != "CPU 95% > 90% for 2 min" || ev[0].Message != "CPU 95% > 90% уже 2 мин" {
		t.Fatalf("%q / %q", ev[0].Message, ev[0].MessageEn)
	}
	// Every metric gets an English text without Cyrillic.
	cs := []container{{Name: "db", State: "exited", ExitCode: 137}}
	for _, r := range []Rule{
		{Metric: "container_down", Target: "db"}, {Metric: "disk_days", Op: "<", Threshold: 7},
		{Metric: "ssl_days", Op: "<", Threshold: 14}, {Metric: "site_down", Target: "a.com"},
		{Metric: "host_down", Name: "b", Target: "1.2.3.4:22"}, {Metric: "backup_age", Name: "x", Threshold: 24},
		{Metric: "traffic_quota", Op: ">", Threshold: 90}, {Metric: "net_in", Op: ">", Threshold: 100, ForSeconds: 3600},
	} {
		res := evalResult{Value: 3, Detail: "деталь", DetailEn: "detail"}
		if r.Metric == "container_down" {
			res = crashResult(cs[0])
		}
		for _, st := range []string{"firing", "resolved"} {
			m := eventMessage(r, st, res, langEN)
			if m == "" || strings.ContainsAny(m, "абвгдежзийклмнопрстуфхцчшщыьэюяАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЫЬЭЮЯ") {
				t.Errorf("%s %s: %q", r.Metric, st, m)
			}
		}
	}
	l := sshLogin{User: "sam", IP: "203.0.113.8", Method: "password"}
	if m := loginMessage(l, langEN); m != "Login sam from a new address 203.0.113.8, with a password" {
		t.Fatalf("%q", m)
	}
}

func TestPushLangPerToken(t *testing.T) {
	old := configDir
	configDir = t.TempDir()
	oldState := stateDir
	stateDir = t.TempDir()
	defer func() { configDir, stateDir = old, oldState }()

	ru, en := "ExponentPushToken[ru]", "ExponentPushToken[en]"
	f := pushFile{Tokens: []string{ru, en}, Lang: map[string]string{en: "en", "ExponentPushToken[gone]": "en"}}
	if err := savePush(f); err != nil {
		t.Fatal(err)
	}
	f, _ = loadPush()
	if len(f.Lang) != 1 || f.lang(en) != langEN || f.lang(ru) != langRU {
		t.Fatalf("lang not pruned/kept: %+v", f.Lang)
	}
	e := Event{RuleID: "default-cpu", RuleName: "Высокая нагрузка CPU", State: "resolved", Message: "ру", MessageEn: "en text"}
	msgs := alertMessages(f, time.Now(), func(lg lang) (string, string) {
		return "h" + TL(lg, ": решено — ", ": resolved — ") + ruleTitle(e.RuleID, e.RuleName, lg), eventText(e, lg)
	}, "r", true)
	if msgs[0].Title != "h: решено — Высокая нагрузка CPU" || msgs[0].Body != "ру" {
		t.Fatalf("ru: %+v", msgs[0])
	}
	if msgs[1].Title != "h: resolved — High CPU load" || msgs[1].Body != "en text" {
		t.Fatalf("en: %+v", msgs[1])
	}
	// Renamed default rule keeps the user's name; old events fall back to Message.
	if ruleTitle("default-cpu", "Мой CPU", langEN) != "Мой CPU" || eventText(Event{Message: "ру"}, langEN) != "ру" {
		t.Fatal("fallbacks")
	}
	_, body := digestText(digestCfg{Every: "week"}, time.Now(), 12, 1, langEN)
	if !strings.Contains(body, "Unresolved now: 1") || strings.Contains(body, "Сейчас") {
		t.Fatalf("digest: %q", body)
	}
}
