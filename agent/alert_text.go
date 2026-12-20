package main

// What an alert says: the headline of a push and the sentence under it.

import (
	"fmt"
	"math"
	"strconv"
	"strings"
)

// alertTitles: headlines by metric — firing ru, en; resolved ru, en.
var alertTitles = map[string][4]string{
	"intrusion":           {"Признак взлома", "Possible break-in", "Признак взлома снят", "Break-in sign cleared"},
	"agent_changed":       {"Файлы агента изменены", "Agent files changed", "Файлы агента в порядке", "Agent files are fine"},
	"agent_removed":       {"Агент удалён", "Agent removed", "Агент установлен", "Agent installed"},
	"cpu":                 {"Высокая нагрузка CPU", "High CPU load", "CPU в норме", "CPU back to normal"},
	"memory":              {"Заканчивается память", "Memory running out", "Память в норме", "Memory back to normal"},
	"disk":                {"Диск почти заполнен", "Disk almost full", "Место на диске есть", "Disk space is fine"},
	"inodes":              {"Заканчиваются inode", "Inodes running out", "Inode в норме", "Inodes back to normal"},
	"swap":                {"Заканчивается swap", "Swap running out", "Swap в норме", "Swap back to normal"},
	"load1":               {"Высокая средняя нагрузка", "High load average", "Нагрузка в норме", "Load back to normal"},
	"net_in":              {"Много входящего трафика", "High incoming traffic", "Входящий трафик в норме", "Incoming traffic is normal"},
	"net_out":             {"Много исходящего трафика", "High outgoing traffic", "Исходящий трафик в норме", "Outgoing traffic is normal"},
	"net_usage":           {"Канал перегружен", "Link overloaded", "Канал в норме", "Link back to normal"},
	"traffic_quota":       {"Заканчивается трафик", "Traffic running out", "Лимит трафика в норме", "Traffic quota is fine"},
	"ssl_days":            {"Истекает SSL-сертификат", "SSL certificate expiring", "SSL-сертификаты в порядке", "SSL certificates are fine"},
	"disk_days":           {"Диск скоро заполнится", "Disk will fill up soon", "Диск заполняется медленнее", "Disk growth slowed down"},
	"disk_health":         {"Проблема с дисками", "Disk problem", "Диски в порядке", "Disks are healthy"},
	"backup_age":          {"Нет свежего бэкапа", "No fresh backup", "Бэкап снова свежий", "Backup is fresh again"},
	"security_updates":    {"Нужны обновления безопасности", "Security updates needed", "Обновления установлены", "Updates installed"},
	"wp_updates":          {"Обновите WordPress", "Update WordPress", "WordPress обновлён", "WordPress updated"},
	"login_new":           {"Вход с нового адреса", "Login from a new address", "", ""},
	"container_down":      {"Контейнер упал", "Container crashed", "Контейнер в порядке", "Container is fine"},
	"container_unhealthy": {"Контейнер нездоров", "Container unhealthy", "Контейнер в порядке", "Container is fine"},
	"container_cpu":       {"Контейнер грузит CPU", "Container CPU is high", "CPU контейнера в норме", "Container CPU is normal"},
	"container_memory":    {"Контейнер занял много памяти", "Container memory is high", "Память контейнера в норме", "Container memory is normal"},
	"service_down":        {"Сервис не работает", "Service is down", "Сервис снова работает", "Service is up again"},
	"site_down":           {"Сайт не работает", "Site is down", "Сайт снова работает", "Site is up again"},
	"host_down":           {"Сервер недоступен", "Server unreachable", "Сервер снова на связи", "Server is back online"},
	"k8s_pod":             {"Под в аварии", "Pod is failing", "Под в порядке", "Pod is fine"},
	"k8s_node":            {"Нода не готова", "Node not ready", "Нода снова готова", "Node is ready again"},
	"k8s_workload":        {"Не хватает реплик", "Replicas missing", "Все реплики готовы", "All replicas ready"},
}

// eventTitle: the headline of an event; events of older agents have no metric
// and keep their rule's name.
func eventTitle(e Event, lg lang) string {
	t, ok := alertTitles[e.Metric]
	i := 0
	if e.State == "resolved" {
		i = 2
	}
	if lg == langEN {
		i++
	}
	if ok && t[i] != "" {
		return t[i]
	}
	name := ruleTitle(e.RuleID, e.RuleName, lg)
	if e.State == "resolved" {
		return TL(lg, "решено — ", "resolved — ") + name
	}
	return name
}

// describeEvent fills in what an event is about: its metric, object and headlines.
func describeEvent(e *Event, r Rule) {
	e.Metric, e.Target = r.Metric, eventTarget(*e, r)
	if r.Metric == "host_down" {
		e.Host = r.Name
	}
	e.Title, e.TitleEn = eventTitle(*e, langRU), eventTitle(*e, langEN)
}

// alertSubject: whose name stands before the headline. For a server watched from
// outside it is that server, not the one that noticed.
func alertSubject(e Event, server string) string {
	if e.Metric == "host_down" && e.Host != "" {
		return e.Host
	}
	return server
}

// alertBody: the sentence, and who noticed when it's about another server.
func alertBody(e Event, server string, lg lang) string {
	s := eventText(e, lg)
	if e.Metric == "host_down" && e.Host != "" {
		s += TL(lg, ". Проверяет ", ". Checked from ") + server
	}
	return s
}

func alertIcon(metric, state string) string {
	switch state {
	case "firing":
		if criticalMetrics[metric] {
			return "🔴"
		}
		return "🟠"
	case "resolved":
		return "✅"
	}
	if metric == "login_new" {
		return "🔑"
	}
	return "ℹ️"
}

func days(n int, lg lang) string {
	if lg == langEN {
		if n == 1 {
			return "1 day"
		}
		return fmt.Sprintf("%d days", n)
	}
	return fmt.Sprintf("%d %s", n, plural(n, "день", "дня", "дней"))
}

// formatDuration: "45 с", "5 мин", "1 ч 35 мин", "2 дня 3 ч".
func formatDuration(sec int, lg lang) string {
	h, m, s := TL(lg, "ч", "h"), TL(lg, "мин", "min"), TL(lg, "с", "s")
	two := func(a string, n int, unit string) string {
		if n == 0 {
			return a
		}
		return fmt.Sprintf("%s %d %s", a, n, unit)
	}
	switch {
	case sec >= 86400:
		return two(days(sec/86400, lg), sec%86400/3600, h)
	case sec >= 3600:
		return two(fmt.Sprintf("%d %s", sec/3600, h), sec%3600/60, m)
	case sec >= 60:
		return two(fmt.Sprintf("%d %s", sec/60, m), sec%60, s)
	}
	return fmt.Sprintf("%d %s", sec, s)
}

func decimal(v float64, lg lang) string {
	s := strconv.FormatFloat(v, 'f', -1, 64)
	if lg == langRU {
		s = strings.Replace(s, ".", ",", 1)
	}
	return s
}

func formatValue(metric string, v float64, lg lang) string {
	if metric == "net_in" || metric == "net_out" {
		return decimal(math.Round(v), lg) + TL(lg, " Мбит/с", " Mbit/s")
	}
	if percentMetrics[metric] || metric == "container_cpu" || metric == "container_memory" {
		return decimal(v, lg) + "%"
	}
	return decimal(v, lg)
}

// valueText rounds to whole numbers unless that would hide which side of the
// threshold the value is on ("90% (порог 90%)").
func valueText(r Rule, v float64, lg lang) string {
	if r.Metric != "load1" && math.Round(v) != math.Round(r.Threshold) {
		v = math.Round(v)
	}
	return formatValue(r.Metric, v, lg)
}

// usageText: "CPU загружен на 93%", "Диск / занят на 93%"…
func metricText(r Rule, val, detail string, lg lang) string {
	t := func(ru, en string) string { return TL(lg, ru, en) }
	switch r.Metric {
	case "cpu":
		return t("CPU загружен на ", "CPU is at ") + val
	case "memory":
		return t("Память занята на ", "Memory is at ") + val
	case "disk":
		return t("Диск / занят на ", "Disk / is at ") + val
	case "inodes":
		return t("Inode на / заняты на ", "Inodes on / are at ") + val
	case "swap":
		return t("Swap занят на ", "Swap is at ") + val
	case "load1":
		return t("Средняя нагрузка ", "Load average is ") + val
	case "net_in":
		return t("Входящий трафик ", "Incoming traffic is ") + val
	case "net_out":
		return t("Исходящий трафик ", "Outgoing traffic is ") + val
	case "net_usage":
		return t("Канал загружен на ", "The link is at ") + val
	case "traffic_quota":
		s := t("Израсходовано ", "Used ") + val + t(" трафика", " of the traffic")
		if detail != "" {
			s += ": " + detail
		}
		return s
	case "container_cpu":
		return fmt.Sprintf(t("Контейнер %s загрузил CPU на %s", "Container %s uses %s CPU"), r.Target, val)
	case "container_memory":
		return fmt.Sprintf(t("Контейнер %s занял %s памяти", "Container %s uses %s of memory"), r.Target, val)
	}
	return r.Metric + " " + val
}

// containerState: Docker's word for a state in plain language.
func containerState(s string, lg lang) string {
	words := map[string][2]string{
		"running": {"работает", "running"}, "exited": {"остановлен", "stopped"},
		"created": {"создан, не запущен", "created, not started"}, "paused": {"на паузе", "paused"},
		"restarting": {"запускается снова", "starting again"}, "removing": {"удаляется", "being removed"},
	}
	if w, ok := words[s]; ok {
		return TL(lg, w[0], w[1])
	}
	return s
}

func serviceMessage(name, state string, lg lang) string {
	t := func(ru, en string) string { return TL(lg, ru, en) }
	s := t("Сервис ", "Service ") + strings.TrimSuffix(name, ".service")
	switch state {
	case "failed":
		return s + t(" упал", " has failed")
	case "inactive", "deactivating":
		return s + t(" остановлен", " is stopped")
	case "activating":
		return s + t(" никак не запустится", " can't finish starting")
	case "unknown", "not-found", "":
		return s + t(" не найден на сервере", " is not found on the server")
	}
	return s + t(" не работает: ", " is not running: ") + state
}

// eventMessage builds the sentence of an alert, e.g. "CPU загружен на 93% уже
// 2 мин (порог 90%)". It has to make sense without the headline: the app's lists
// and the bots show it alone.
func eventMessage(r Rule, state string, res evalResult, lg lang) string {
	t := func(ru, en string) string { return TL(lg, ru, en) }
	detail := res.detail(lg)
	firing := state == "firing"
	if !firing && res.Gone {
		switch {
		case r.Metric == "site_down":
			return fmt.Sprintf(t("Сайт %s больше не проверяется", "Site %s is no longer checked"), r.Target)
		case r.Metric == "k8s_pod":
			return fmt.Sprintf(t("Пода %s больше нет", "Pod %s is gone"), r.Target)
		case r.Metric == "k8s_node":
			return fmt.Sprintf(t("Ноды %s больше нет в кластере", "Node %s left the cluster"), r.Target)
		case r.Metric == "k8s_workload":
			return fmt.Sprintf(t("%s больше нет", "%s is gone"), r.Target)
		case r.Metric == "container_cpu" || r.Metric == "container_memory":
			return fmt.Sprintf(t("Контейнер %s больше не работает", "Container %s is no longer running"), r.Target)
		}
		return fmt.Sprintf(t("Контейнера %s больше нет на сервере", "Container %s is no longer on the server"), r.Target)
	}
	if k8sMetrics[r.Metric] {
		return kubeMessage(r, state, res, lg)
	}
	switch r.Metric {
	case "wp_updates":
		return wpMessage(r, state, res, lg)
	case "disk_days":
		if firing {
			if res.Value < 1 {
				return t("При нынешнем росте диск / заполнится меньше чем через сутки", "At the current growth rate disk / will be full in less than a day")
			}
			return fmt.Sprintf(t("При нынешнем росте диск / заполнится примерно через %s", "At the current growth rate disk / will be full in about %s"), days(int(res.Value), lg))
		}
		return fmt.Sprintf(t("Рост диска замедлился: до заполнения больше %s", "Disk growth slowed down: more than %s until full"), daysGen(int(r.Threshold), lg))
	case "disk_health":
		if firing {
			return detail
		}
		return t("С дисками снова всё в порядке", "Disks are healthy again")
	case "backup_age":
		if !firing {
			return fmt.Sprintf(t("Бэкап «%s» снова свежий", "Backup “%s” is fresh again"), r.Name)
		}
		if res.Value < 0 {
			if detail != "" {
				return fmt.Sprintf(t("Бэкап «%s»: %s", "Backup “%s”: %s"), r.Name, detail)
			}
			return fmt.Sprintf(t("Бэкап «%s» ещё ни разу не прошёл успешно", "Backup “%s” has never succeeded yet"), r.Name)
		}
		return fmt.Sprintf(t("Бэкап «%s» не делался %s (порог %s)", "Backup “%s” has not run for %s (limit %s)"), r.Name,
			ageText(int64(res.Value)*3600, lg), ageText(int64(r.Threshold)*3600, lg))
	case "ssl_days":
		n := int(math.Floor(res.Value))
		if !firing {
			s := t("SSL-сертификаты в порядке", "SSL certificates are fine")
			if detail != "" && n > 0 {
				s += fmt.Sprintf(t(": ближайший, %s, истекает через %s", ": the nearest, %s, expires in %s"), detail, days(n, lg))
			}
			return s
		}
		switch {
		case n < 0:
			return fmt.Sprintf(t("SSL-сертификат %s истёк", "SSL certificate of %s has expired"), detail)
		case n == 0:
			return fmt.Sprintf(t("SSL-сертификат %s истекает сегодня", "SSL certificate of %s expires today"), detail)
		}
		return fmt.Sprintf(t("SSL-сертификат %s истекает через %s", "SSL certificate of %s expires in %s"), detail, days(n, lg))
	case "container_down":
		if firing {
			if res.Detail == "not found" {
				return fmt.Sprintf(t("Контейнер %s не найден", "Container %s not found"), r.Target)
			}
			return fmt.Sprintf(t("Контейнер %s не работает: %s", "Container %s is down: %s"), r.Target, detail)
		}
		if res.Detail == "running" {
			return fmt.Sprintf(t("Контейнер %s снова работает", "Container %s is running again"), r.Target)
		}
		s := fmt.Sprintf(t("Контейнер %s больше не в аварии", "Container %s is no longer failing"), r.Target)
		if detail != "" {
			s += ": " + containerState(res.Detail, lg)
		}
		return s
	case "container_unhealthy":
		if firing {
			return fmt.Sprintf(t("Контейнер %s работает, но не проходит проверку здоровья", "Container %s is running but failing its health check"), r.Target)
		}
		if res.Detail != "" && res.Detail != "healthy" && res.Detail != "running" {
			return fmt.Sprintf(t("Контейнер %s больше не проверяется: %s", "Container %s is no longer checked: %s"), r.Target, containerState(res.Detail, lg))
		}
		return fmt.Sprintf(t("Контейнер %s снова здоров", "Container %s is healthy again"), r.Target)
	case "service_down":
		if firing {
			return serviceMessage(r.Target, res.Detail, lg)
		}
		return fmt.Sprintf(t("Сервис %s снова работает", "Service %s is running again"), strings.TrimSuffix(r.Target, ".service"))
	case "host_down":
		if firing {
			return fmt.Sprintf(t("%s (%s) недоступен: %s", "%s (%s) is unreachable: %s"), r.Name, r.Target, detail)
		}
		return fmt.Sprintf(t("%s (%s) снова на связи", "%s (%s) is reachable again"), r.Name, r.Target)
	case "site_down":
		if firing {
			s := fmt.Sprintf(t("Сайт %s не отвечает", "Site %s is not responding"), r.Target)
			if strings.HasPrefix(res.Detail, "HTTP ") {
				s = fmt.Sprintf(t("Сайт %s отвечает ошибкой", "Site %s responds with an error"), r.Target)
			}
			if detail != "" {
				s += ": " + detail
			}
			return s
		}
		return fmt.Sprintf(t("Сайт %s снова работает", "Site %s is up again"), r.Target)
	}
	s := metricText(r, valueText(r, res.Value, lg), detail, lg)
	if !firing {
		return s + t(", снова в норме", ", back to normal")
	}
	if r.ForSeconds > 0 {
		s += t(" уже ", " for ") + formatDuration(r.ForSeconds, lg)
	}
	return s + t(" (порог ", " (limit ") + formatValue(r.Metric, r.Threshold, lg) + ")"
}

// daysGen: genitive, after "больше": "больше 1 дня", "больше 7 дней".
func daysGen(n int, lg lang) string {
	if lg == langRU {
		return fmt.Sprintf("%d %s", n, plural(n, "дня", "дней", "дней"))
	}
	return days(n, lg)
}
