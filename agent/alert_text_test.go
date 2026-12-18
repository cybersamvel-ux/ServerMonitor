package main

import (
	"encoding/base64"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"
)

// Every metric a rule can have: headlines and sentences in both languages.
func TestEveryAlertReadsWell(t *testing.T) {
	cyr := regexp.MustCompile(`[А-Яа-яЁё]`)
	targets := map[string]string{
		"container_down": "web", "container_unhealthy": "web", "container_cpu": "web", "container_memory": "web",
		"service_down": "nginx.service", "site_down": "shop.example", "host_down": "203.0.113.7:22",
		"k8s_pod": "prod/api-1", "k8s_node": "node-1", "k8s_workload": "Deployment prod/api", "wp_updates": "/var/www/a",
	}
	details := map[string][2]string{
		"container_down": {"код выхода 1", "exit code 1"}, "service_down": {"failed", ""}, "site_down": {"HTTP 502", ""},
		"host_down": {"не отвечает 5 с", "no response for 5 s"}, "ssl_days": {"shop.example", ""},
		"disk_health": {"RAID md0 деградировал", "RAID md0 is degraded"}, "k8s_pod": {"CrashLoopBackOff", ""},
		"k8s_node": {"NotReady", ""}, "k8s_workload": {"1/3", ""}, "wp_updates": {"ядро 6.5", "core 6.5"},
		"traffic_quota": {"930 ГБ из 1 ТБ", "930 GB of 1 TB"},
	}
	for metric, titles := range alertTitles {
		if metric == "login_new" || metric == "security_updates" {
			continue // sentences of their own, tested with their code
		}
		for i, s := range titles {
			if s == "" || len([]rune(s)) > 32 || cyr.MatchString(s) == (i%2 == 1) {
				t.Errorf("%s: headline %d %q", metric, i, s)
			}
		}
		r := Rule{ID: "r", Name: "Мой сервер", Metric: metric, Target: targets[metric], Op: ">", Threshold: 90}
		for _, state := range []string{"firing", "resolved"} {
			res := evalResult{Known: true, Value: 93.2, Detail: details[metric][0], DetailEn: details[metric][1]}
			if metric == "container_down" && state == "resolved" {
				res.Detail, res.DetailEn = "exited", ""
			}
			ru := eventMessage(r, state, res, langRU)
			r.Name = "My server"
			en := eventMessage(r, state, res, langEN)
			if testing.Verbose() {
				t.Logf("%-20s %-8s %s\n%31s%s", metric, state, ru, "", en)
			}
			if !cyr.MatchString(ru) || en == "" || cyr.MatchString(en) {
				t.Errorf("%s %s: %q / %q", metric, state, ru, en)
			}
			for _, s := range []string{ru, en} {
				if strings.Contains(s, "%!") || strings.Contains(s, "  ") || strings.HasSuffix(s, ": ") || strings.Contains(s, "()") {
					t.Errorf("%s %s: %q", metric, state, s)
				}
			}
		}
	}
	// No rule may be left without a headline.
	for _, r := range defaultRules() {
		if _, ok := alertTitles[r.Metric]; !ok {
			t.Errorf("no headline for %s", r.Metric)
		}
	}
	for m := range percentMetrics {
		if _, ok := alertTitles[m]; !ok {
			t.Errorf("no headline for %s", m)
		}
	}
}

func TestAlertWording(t *testing.T) {
	for _, c := range []struct {
		r     Rule
		state string
		res   evalResult
		want  string
	}{
		{Rule{Metric: "disk", Op: ">", Threshold: 90}, "firing", evalResult{Value: 90.4}, "Диск / занят на 90,4% (порог 90%)"},
		{Rule{Metric: "ssl_days"}, "firing", evalResult{Value: 0.4, Detail: "a.com"}, "SSL-сертификат a.com истекает сегодня"},
		{Rule{Metric: "ssl_days"}, "firing", evalResult{Value: 1.2, Detail: "a.com"}, "SSL-сертификат a.com истекает через 1 день"},
		{Rule{Metric: "ssl_days"}, "firing", evalResult{Value: -2, Detail: "a.com"}, "SSL-сертификат a.com истёк"},
		{Rule{Metric: "disk_days", Threshold: 7}, "resolved", evalResult{Value: -1}, "Рост диска замедлился: до заполнения больше 7 дней"},
		{Rule{Metric: "service_down", Target: "nginx.service"}, "firing", evalResult{Detail: "inactive"}, "Сервис nginx остановлен"},
		{Rule{Metric: "container_down", Target: "web"}, "resolved", evalResult{Detail: "exited"}, "Контейнер web больше не в аварии: остановлен"},
		{Rule{Metric: "site_down", Target: "a.com"}, "firing", evalResult{Detail: "HTTP 502"}, "Сайт a.com отвечает ошибкой: HTTP 502"},
	} {
		if got := eventMessage(c.r, c.state, c.res, langRU); got != c.want {
			t.Errorf("got  %q\nwant %q", got, c.want)
		}
	}
	for sec, want := range map[int]string{45: "45 с", 90: "1 мин 30 с", 300: "5 мин", 5700: "1 ч 35 мин", 86400: "1 день", 2*86400 + 3*3600: "2 дня 3 ч"} {
		if got := formatDuration(sec, langRU); got != want {
			t.Errorf("%d: %q", sec, got)
		}
	}
}

func TestNotHealthyAgainJustBecauseStopped(t *testing.T) {
	r := Rule{ID: "u", Enabled: true, Metric: "container_unhealthy", Target: "*"}
	tr := NewTracker()
	step := func(c ...container) []Event { return stepRule(tr, r, Snapshot{Docker: c}, 1) }
	bad := container{Name: "web", State: "running", Health: "unhealthy"}
	if ev := step(bad); len(ev) != 1 {
		t.Fatalf("%+v", ev)
	}
	// Restarted, the check is only starting: neither news nor a recovery.
	if ev := step(container{Name: "web", State: "running", Health: "starting"}); len(ev) != 0 {
		t.Fatalf("starting: %+v", ev)
	}
	if ev := step(container{Name: "web", State: "exited"}); len(ev) != 1 || ev[0].Message != "Контейнер web больше не проверяется: остановлен" {
		t.Fatalf("stopped: %+v", ev)
	}
	step(bad)
	if ev := step(container{Name: "db", State: "running"}); len(ev) != 1 || ev[0].Message != "Контейнера web больше нет на сервере" {
		t.Fatalf("removed: %+v", ev)
	}
	// The same for a rule about one container: its alert must not hang forever.
	one := Rule{ID: "o", Enabled: true, Metric: "container_cpu", Target: "web", Op: ">", Threshold: 90}
	run := container{Name: "web", State: "running"}
	stepRule(tr, one, Snapshot{Docker: []container{run}, Usage: map[string]containerUsage{"web": {CPU: 99}}}, 1)
	if ev := stepRule(tr, one, Snapshot{Docker: []container{{Name: "web", State: "exited"}}}, 1); len(ev) != 1 || ev[0].State != "resolved" {
		t.Fatalf("cpu of a stopped container: %+v", ev)
	}
	if ev := stepRule(tr, one, Snapshot{}, 1); len(ev) != 0 {
		t.Fatalf("docker didn't answer: %+v", ev)
	}
}

func TestPushKnowsServerAndScreen(t *testing.T) {
	tempDirs(t)
	mine, other := "ExponentPushToken[mine]", "ExponentPushToken[other]"
	f := pushFile{Tokens: []string{mine, other}, Phones: map[string]phoneInfo{mine: {ID: "srv1", Name: "Прод"}, "ExponentPushToken[gone]": {ID: "x"}}}
	if err := savePush(f); err != nil {
		t.Fatal(err)
	}
	f, _ = loadPush()
	if len(f.Phones) != 1 {
		t.Fatalf("phones: %+v", f.Phones)
	}
	d := &daemon{host: "vps-1"}
	ev := makeSubjectEvent(Rule{ID: "c", Metric: "container_down", Target: "*"}, "web", "firing", evalResult{Cond: true, Detail: "код выхода 1"}, 5)
	m := d.eventPushes(f, time.Now(), ev, func(lg lang) (string, string) { return eventTitle(ev, lg), alertBody(ev, "Прод", lg) }, true)
	if m[0].Title != "🔴 Прод: Контейнер упал" || m[1].Title != "🔴 vps-1: Контейнер упал" {
		t.Fatalf("titles: %q %q", m[0].Title, m[1].Title)
	}
	if x := m[0].Data; x.ServerID != "srv1" || x.Metric != "container_down" || x.Target != "web" || x.State != "firing" || x.TS != 5 {
		t.Fatalf("data: %+v", x)
	}
	// A phone that never said its name has an older app without the "quiet" channel.
	if m[0].ChannelID != "alerts" || m[1].ChannelID != "" || m[0].Priority != "high" || m[0].CategoryID != "container" {
		t.Fatalf("delivery: %+v", m)
	}
	// A server watched from outside: its own name in the headline.
	ev = makeEvent(Rule{ID: "h", Name: "База", Metric: "host_down", Target: "203.0.113.7:22"}, "firing", evalResult{Detail: "не отвечает 5 с"}, 5)
	m = d.eventPushes(f, time.Now(), ev, func(lg lang) (string, string) { return eventTitle(ev, lg), alertBody(ev, "Прод", lg) }, true)
	if m[0].Title != "🔴 База: Сервер недоступен" || m[0].Body != "База (203.0.113.7:22) недоступен: не отвечает 5 с. Проверяет Прод" {
		t.Fatalf("%q %q", m[0].Title, m[0].Body)
	}
}

func TestPhoneCommandRejectsJunk(t *testing.T) {
	tempDirs(t)
	name := base64.StdEncoding.EncodeToString([]byte("Прод\n1"))
	for _, args := range [][]string{{"x", "a", name}, {"ExponentPushToken[a]", "a b", name}, {"ExponentPushToken[a]", "a", "%%"}, {"ExponentPushToken[a]"}} {
		if _, err := cmdPush("phone", args); err == nil || !strings.Contains(err.Error(), "") {
			t.Errorf("%v accepted", args)
		}
	}
	if cleanName(" Прод\n1 ") != "Прод 1" {
		t.Fatal("name")
	}
	if _, err := os.Stat(pushPath()); err == nil {
		t.Fatal("file written")
	}
}
