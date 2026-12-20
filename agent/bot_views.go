package main

// What the bot says and does on this server.

import (
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// botCmds: command → button code of the same view.
var botCmds = map[string]string{
	"status": "st", "alerts": "al", "history": "hi", "docker": "dk", "containers": "dk", "services": "sv",
	"sites": "si", "traffic": "tr", "report": "rp", "mute": "mm", "unmute": "mu", "reboot": "rb",
	"restart": "dk", "logs": "dk",
}

// botNeeds: buttons that change something. "trusted" = an admin of the chat;
// "control" = also needs control switched on for the bot.
var botNeeds = map[string]string{"mu": "control", "ask": "control", "do": "control", "lg": "control", "rb": "control"}

// botCommandMenu: only what works with this bot's settings.
func botCommandMenu(lg lang, control, many bool) []map[string]string {
	t := func(ru, en string) string { return TL(lg, ru, en) }
	var out []map[string]string
	for _, c := range [][2]string{
		{"menu", t("Меню с кнопками", "Menu with buttons")},
		{"status", t("Состояние сервера", "Server status")},
		{"servers", t("Список серверов", "List of servers")},
		{"all", t("Все серверы коротко", "All servers in short")},
		{"alerts", t("Что сейчас не так", "What is wrong now")},
		{"history", t("Последние события", "Latest events")},
		{"docker", t("Контейнеры", "Containers")},
		{"services", t("Сервисы", "Services")},
		{"sites", t("Проверка сайтов", "Website checks")},
		{"traffic", t("Трафик", "Traffic")},
		{"report", t("Сводка за сутки", "Daily summary")},
		{"mute", t("Тишина: /mute 2h", "Mute: /mute 2h")},
		{"unmute", t("Включить уведомления", "Unmute")},
		{"restart", t("Перезапустить: /restart nginx", "Restart: /restart nginx")},
		{"logs", t("Логи контейнера: /logs web", "Container logs: /logs web")},
		{"reboot", t("Перезагрузить сервер", "Reboot the server")},
		{"help", t("Что умеет бот", "What the bot can do")},
	} {
		if (!control && (c[0] == "restart" || c[0] == "logs" || c[0] == "reboot")) || (!many && (c[0] == "servers" || c[0] == "all")) {
			continue
		}
		out = append(out, map[string]string{"command": c[0], "description": c[1]})
	}
	return out
}

func (q *botReq) head(icon string) string {
	return icon + " <b>" + html.EscapeString(q.name) + "</b>\n"
}

// title: what a message shows and which server it is about.
func (q *botReq) title(icon, what string) string {
	return icon + " <b>" + what + "</b> · " + html.EscapeString(q.name) + "\n\n"
}

// ago: "5 мин назад".
func (q *botReq) ago(ts int64) string {
	sec := (nowMs() - ts) / 1000
	if sec < 60 {
		return q.t("только что", "just now")
	}
	return span(sec, q.lg) + q.t(" назад", " ago")
}

func (q *botReq) back() []botButton {
	row := []botButton{q.btn(q.t("‹ Сервер", "‹ Server"), "st", "")}
	if len(q.c.Peers) > 1 {
		row = append(row, q.btn(q.t("Все серверы", "All servers"), "ls", ""))
	}
	return row
}

func (q *botReq) fail(err error) botView {
	return botView{Text: q.head("⚠️") + html.EscapeString(cutRunes(err.Error(), 600)), Rows: [][]botButton{q.back()}}
}

func (q *botReq) denied() botView {
	if q.trusted() && q.c.Bot != "control" {
		return botView{Text: q.head("🔒") + q.t("Управление выключено. Его можно разрешить в приложении: настройки бота.",
			"Control is off. Allow it in the app: bot settings.")}
	}
	return botView{Text: q.head("🔒") + q.t("Вам это не разрешено.", "You aren't allowed to do this.")}
}

func (q *botReq) control() bool { return q.c.Bot == "control" && q.trusted() }

// run answers a typed command.
func (q *botReq) run(cmd, arg string) botView {
	switch cmd {
	case "start", "help":
		v := q.help()
		v.Rows = q.menuRows()
		return v
	case "menu":
		return botView{Text: q.head("🖥") + "\n" + q.t("Что показать?", "What to show?"), Rows: q.menuRows()}
	case "id":
		return botView{Text: q.t("Номер чата: ", "Chat number: ") + "<code>" + html.EscapeString(q.c.Chat) + "</code>"}
	case "all":
		return botView{Text: q.line()}
	case "servers":
		if len(q.c.Peers) > 1 {
			return q.servers("st", "")
		}
		return q.button("st", "")
	case "mute":
		sec, ok := parseMute(arg)
		if !ok {
			return q.button("mm", "")
		}
		// Silence stops every alert, the phone's too: only those who may change things.
		if !q.control() {
			return q.denied()
		}
		return q.button("mu", strconv.Itoa(sec))
	case "unmute":
		if !q.trusted() {
			return q.denied()
		}
		return q.button("mu", "0")
	case "reboot":
		if !q.control() {
			return q.denied()
		}
		return q.button("rb", "")
	case "restart", "logs":
		if arg == "" {
			return q.button("dk", "")
		}
		if !q.control() {
			return q.denied()
		}
		kind, name := q.find(arg)
		if name == "" {
			return botView{Text: q.head("🔎") + fmt.Sprintf(q.t("Не нашёл «%s» среди контейнеров и сервисов.", "No container or service called “%s”."), html.EscapeString(arg)), Rows: [][]botButton{q.back()}}
		}
		if cmd == "restart" {
			return q.button("ask", "restart:"+kind+":"+shortHash(name))
		}
		if kind != "c" {
			return botView{Text: q.head("🔎") + q.t("Логи доступны только у контейнеров.", "Logs are available for containers only."), Rows: [][]botButton{q.back()}}
		}
		return q.button("lg", shortHash(name))
	}
	code, ok := botCmds[cmd]
	if !ok {
		return q.run("help", "")
	}
	return q.button(code, "")
}

// button renders a view or does what a pressed button says (rights are checked).
func (q *botReq) button(code, arg string) botView {
	switch code {
	case "st":
		return q.status()
	case "rn":
		return q.run("restart", arg)
	case "ln":
		return q.run("logs", arg)
	case "ls":
		return q.servers("st", "")
	case "al":
		return q.alerts()
	case "hi":
		return q.history()
	case "dk":
		return q.docker()
	case "ct":
		return q.container(arg)
	case "sv":
		return q.services()
	case "si":
		return q.sites()
	case "tr":
		return q.traffic()
	case "rp":
		return q.report()
	case "mm":
		return q.muteMenu()
	case "mu":
		// Turning alerts back on is always fine; turning them off is not for anyone.
		if arg == "0" && !q.trusted() || arg != "0" && !q.control() {
			return q.denied()
		}
		return q.mute(arg)
	case "lg":
		if !q.control() {
			return q.denied()
		}
		return q.logs(arg)
	case "rb":
		if !q.control() {
			return q.denied()
		}
		return q.confirm("reboot", "", q.t("Перезагрузить сервер?", "Reboot the server?"))
	case "ask", "do":
		if !q.control() {
			return q.denied()
		}
		return q.action(code == "do", arg)
	}
	return q.status()
}

// ---------- views ----------

func (q *botReq) help() botView {
	lines := []string{"👋 <b>servermetric</b>", "",
		q.t("Сообщаю о проблемах на серверах и показываю их состояние. Нажимайте кнопки или команды ниже.", "I report problems on your servers and show how they are doing. Use the buttons or the commands below.")}
	for _, c := range botCommandMenu(q.lg, q.c.Bot == "control", len(q.c.Peers) > 1) {
		switch c["command"] {
		case "menu":
			lines = append(lines, "", "<b>"+q.t("Посмотреть", "Look")+"</b>")
		case "mute":
			lines = append(lines, "", "<b>"+q.t("Уведомления", "Notifications")+"</b>")
		case "restart":
			lines = append(lines, "", "<b>"+q.t("Управлять", "Control")+"</b>")
		case "help":
			continue
		}
		lines = append(lines, "/"+c["command"]+" — "+html.EscapeString(c["description"]))
	}
	if len(q.c.Peers) > 1 {
		lines = append(lines, "", "💡 "+q.t("Можно сразу назвать сервер: ", "You can name the server: ")+"<code>/status "+html.EscapeString(q.name)+"</code>")
	}
	if q.inline {
		lines = append(lines, "", "💡 "+q.t("В любом чате наберите имя бота через @ и отправьте туда состояние сервера.", "In any chat type the bot's @name to send a server's status there."))
	}
	if q.c.Bot != "control" {
		lines = append(lines, "", "🔒 "+q.t("Перезапуск, логи и перезагрузка выключены в настройках бота.", "Restart, logs and reboot are off in the bot settings."))
	}
	return botView{Text: strings.Join(lines, "\n")}
}

func (q *botReq) serverRows(code, arg string) [][]botButton {
	var rows [][]botButton
	for i, p := range q.c.Peers {
		if i == 60 { // the bot APIs allow about 100 buttons
			break
		}
		b := botButton{Text: p.N, Data: botData(p.K, code, arg)}
		if i%2 == 0 {
			rows = append(rows, []botButton{b})
		} else {
			rows[len(rows)-1] = append(rows[len(rows)-1], b)
		}
	}
	return rows
}

// servers asks which server a command is for.
func (q *botReq) servers(code, arg string) botView {
	text := "🖥 <b>" + q.t("Выберите сервер", "Choose a server") + "</b>\n\n" +
		q.t("Если кнопка не отвечает, сервер сейчас не на связи.", "If a button doesn't respond, that server is offline.")
	if code == "mu" || code == "mm" {
		sec, ok := parseMute(arg)
		if code == "mu" {
			sec, ok = 0, true
		}
		if ok {
			code, arg = "mu", strconv.Itoa(sec)
		} else {
			arg = ""
		}
	} else if code != "rn" && code != "ln" {
		arg = ""
	}
	v := botView{Text: text, Rows: q.serverRows(code, arg)}
	if code == "mu" {
		v.Rows = append(v.Rows, []botButton{{Text: q.t("Все серверы", "All servers"), Data: botData("*", code, arg)}})
	}
	if len(q.c.Peers) > 60 {
		v.Text += "\n" + q.t("Показаны первые 60, остальные — по имени: ", "The first 60 are shown, the rest by name: ") + "<code>/status name</code>"
	}
	return v
}

func (q *botReq) menuRows() [][]botButton {
	rows := [][]botButton{
		{q.btn(q.t("📊 Состояние", "📊 Status"), "st", ""), q.btn(q.t("🚨 Проблемы", "🚨 Problems"), "al", "")},
		{q.btn(q.t("🐳 Контейнеры", "🐳 Containers"), "dk", ""), q.btn(q.t("⚙️ Сервисы", "⚙️ Services"), "sv", "")},
		{q.btn(q.t("🌐 Сайты", "🌐 Sites"), "si", ""), q.btn(q.t("📈 Трафик", "📈 Traffic"), "tr", "")},
		{q.btn(q.t("🕓 События", "🕓 Events"), "hi", ""), q.btn(q.t("📋 Сводка", "📋 Summary"), "rp", "")},
		{q.btn(q.t("🔕 Тишина", "🔕 Mute"), "mm", "")},
	}
	if q.c.Bot == "control" {
		rows = append(rows, []botButton{q.btn(q.t("⏻ Перезагрузить", "⏻ Reboot"), "rb", "")})
	}
	if q.inline {
		query := q.name + " "
		rows = append(rows, []botButton{{Text: q.t("↗️ Отправить в чат", "↗️ Send to a chat"), Share: &query}})
	}
	if len(q.c.Peers) > 1 {
		rows = append(rows, []botButton{q.btn(q.t("Все серверы", "All servers"), "ls", "")})
	}
	return rows
}

func share(u usagePair) float64 {
	if u.Total == 0 {
		return 0
	}
	return float64(u.Used) / float64(u.Total) * 100
}

func bar(p float64) string {
	n := int(p/10 + 0.5)
	n = max(0, min(10, n))
	return strings.Repeat("█", n) + strings.Repeat("░", 10-n)
}

// span: a length of time in its largest unit.
func span(sec int64, lg lang) string {
	switch {
	case sec < 3600:
		return fmt.Sprintf(TL(lg, "%d мин", "%d min"), sec/60)
	case sec < 2*86400:
		return fmt.Sprintf(TL(lg, "%d ч", "%d h"), sec/3600)
	}
	return fmt.Sprintf(TL(lg, "%d дн.", "%d days"), sec/86400)
}

func health(firing int, m *metricsData) string {
	if firing > 0 {
		return "🔴"
	}
	if share(m.Disk) >= 90 || share(m.Memory) >= 95 {
		return "🟠"
	}
	return "🟢"
}

// verdict: the same in words.
func (q *botReq) verdict(firing int, m *metricsData) string {
	switch {
	case firing > 0:
		return fmt.Sprintf(q.t("проблем: %d", "problems: %d"), firing)
	case share(m.Disk) >= 90:
		return q.t("диск почти заполнен", "disk almost full")
	case share(m.Memory) >= 95:
		return q.t("память на исходе", "memory running out")
	}
	return q.t("всё в порядке", "all good")
}

func (q *botReq) status() botView {
	m, err := collectMetrics()
	if err != nil {
		return q.fail(err)
	}
	firing := currentFiringOrEmpty()
	row := func(name string, p float64) string {
		return fmt.Sprintf("<code>%-5s%s %3.0f%%</code>", name, bar(p), p)
	}
	gb := func(b uint64) string { return formatGB(float64(b), q.lg) }
	lines := []string{
		health(len(firing), m) + " <b>" + html.EscapeString(q.name) + "</b> · " + q.verdict(len(firing), m), "",
		row("CPU", m.CPU.Usage),
		row("RAM", share(m.Memory)),
		row(q.t("Диск", "Disk"), share(m.Disk)),
	}
	if m.Swap.Total > 0 && share(m.Swap) >= 1 {
		lines = append(lines, row("Swap", share(m.Swap)))
	}
	lines = append(lines, "",
		"🧠 "+fmt.Sprintf(q.t("Память: занято %s из %s", "Memory: %s of %s used"), gb(m.Memory.Used), gb(m.Memory.Total)),
		"💾 "+fmt.Sprintf(q.t("Диск: свободно %s из %s", "Disk: %s of %s free"), gb(m.Disk.Total-min(m.Disk.Used, m.Disk.Total)), gb(m.Disk.Total)),
		"⚖️ "+fmt.Sprintf(q.t("Средняя нагрузка: %.2f", "Load average: %.2f"), m.Load[0]),
		"⏱ "+q.t("Без перезагрузки: ", "Up for ")+span(int64(m.Uptime), q.lg))
	if cs, err := listContainers(); err == nil && len(cs) > 0 {
		up := 0
		for _, c := range cs {
			if c.State == "running" {
				up++
			}
		}
		lines = append(lines, "🐳 "+fmt.Sprintf(q.t("Контейнеры: работают %d из %d", "Containers: %d of %d running"), up, len(cs)))
	}
	if n := len(loadSecState().FirstSeen); n > 0 {
		lines = append(lines, "🛡 "+fmt.Sprintf(q.t("Обновления безопасности: %d", "Security updates: %d"), n))
	}
	if f, err := loadPush(); err == nil && f.MuteUntil > time.Now().Unix() {
		lines = append(lines, "🔕 "+q.t("Тишина ещё ", "Muted for ")+span(f.MuteUntil-time.Now().Unix(), q.lg))
	}
	if len(firing) > 0 {
		lines = append(lines, "", "<b>"+q.t("Не решено", "Unresolved")+"</b>")
		lines = append(lines, q.eventLines(firing, 5)...)
	}
	return botView{Text: strings.Join(lines, "\n"), Rows: q.menuRows()}
}

// line: the server in one line, for /all.
func (q *botReq) line() string {
	m, err := collectMetrics()
	if err != nil {
		return q.head("⚠️") + html.EscapeString(err.Error())
	}
	f := currentFiringOrEmpty()
	s := fmt.Sprintf("%s <b>%s</b> · CPU %.0f%% · RAM %.0f%% · %s %.0f%%", health(len(f), m), html.EscapeString(q.name),
		m.CPU.Usage, share(m.Memory), q.t("диск", "disk"), share(m.Disk))
	if len(f) > 0 {
		s += "\n" + strings.Join(q.eventLines(f, 3), "\n")
	}
	return s
}

func (q *botReq) eventLines(ev []Event, limit int) []string {
	var out []string
	for i, e := range ev {
		if i == limit {
			out = append(out, fmt.Sprintf(q.t("…и ещё %d", "…and %d more"), len(ev)-limit))
			break
		}
		out = append(out, "• "+html.EscapeString(cutRunes(eventText(e, q.lg), 250))+" <i>("+q.ago(e.TS)+")</i>")
	}
	return out
}

// problems: what is wrong now, each with its headline.
func (q *botReq) problems(ev []Event, limit int) []string {
	var out []string
	for i, e := range ev {
		if i == limit {
			out = append(out, fmt.Sprintf(q.t("…и ещё %d", "…and %d more"), len(ev)-limit))
			break
		}
		out = append(out, alertIcon(e.Metric, "firing")+" <b>"+html.EscapeString(cutRunes(eventTitle(e, q.lg), 100))+"</b>\n"+
			html.EscapeString(cutRunes(eventText(e, q.lg), 250))+"\n<i>"+q.ago(e.TS)+"</i>")
	}
	return out
}

func (q *botReq) alerts() botView {
	f := currentFiringOrEmpty()
	if len(f) == 0 {
		return botView{Text: q.title("🟢", q.t("Проблем нет", "No problems")) + q.t("Всё, за чем следят алерты, в порядке.", "Everything the alerts watch is fine."), Rows: [][]botButton{{q.btn(q.t("🕓 События", "🕓 Events"), "hi", "")}, q.back()}}
	}
	rows := [][]botButton{{q.btn(q.t("↻ Обновить", "↻ Refresh"), "al", ""), q.btn(q.t("🔕 Тишина", "🔕 Mute"), "mm", "")}}
	if q.c.Bot == "control" {
		rules, _ := loadRules()
		byID := map[string]Rule{}
		for _, r := range rules {
			byID[r.ID] = r
		}
		for _, e := range f {
			if b, ok := q.restartButton(byID[e.RuleID].Metric, eventTarget(e, byID[e.RuleID]), ""); ok && len(rows) < 8 {
				rows = append(rows, []botButton{b})
			}
		}
	}
	return botView{Text: cutLines(q.title("🚨", fmt.Sprintf(q.t("Не решено: %d", "Unresolved: %d"), len(f)))+strings.Join(q.problems(f, 15), "\n\n"), 3800), Rows: append(rows, q.back())}
}

// restartButton for the container or service an alert is about.
func (q *botReq) restartButton(metric, target, prefix string) (botButton, bool) {
	kind := ""
	if containerMetrics[metric] {
		kind = "c"
	} else if metric == "service_down" {
		kind = "s"
	}
	if kind == "" || target == "" || target == AnyContainer {
		return botButton{}, false
	}
	return q.btn("🔄 "+cutRunes(target, 40), "ask", prefix+"restart:"+kind+":"+shortHash(target)), true
}

func (q *botReq) history() botView {
	ev, err := loadEvents()
	if err != nil {
		return q.fail(err)
	}
	if len(ev) == 0 {
		return botView{Text: q.title("🕓", q.t("События", "Events")) + q.t("Событий пока не было.", "No events yet."), Rows: [][]botButton{q.back()}}
	}
	sorted := append([]Event{}, ev...)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].TS > sorted[j].TS })
	var lines []string
	for i, e := range sorted {
		if i == 12 {
			break
		}
		icon := map[string]string{"firing": "🔴", "resolved": "✅"}[e.State]
		if icon == "" {
			icon = "ℹ️"
		}
		lines = append(lines, icon+" "+html.EscapeString(cutRunes(eventText(e, q.lg), 250))+"\n<i>"+q.ago(e.TS)+"</i>")
	}
	return botView{Text: cutLines(q.title("🕓", q.t("Последние события", "Latest events"))+strings.Join(lines, "\n\n"), 3800), Rows: [][]botButton{{q.btn(q.t("↻ Обновить", "↻ Refresh"), "hi", "")}, q.back()}}
}

func containerIcon(c container) string {
	switch {
	case c.crashed() || c.Health == "unhealthy":
		return "🔴"
	case c.State == "running":
		return "🟢"
	}
	return "⚪️"
}

func (q *botReq) docker() botView {
	cs, err := listContainers()
	if err != nil {
		return q.fail(err)
	}
	if len(cs) == 0 {
		return botView{Text: q.head("🐳") + q.t("Контейнеров нет.", "No containers."), Rows: [][]botButton{q.back()}}
	}
	order := map[string]int{"🔴": 0, "🟢": 1, "⚪️": 2}
	sort.SliceStable(cs, func(i, j int) bool {
		a, b := order[containerIcon(cs[i])], order[containerIcon(cs[j])]
		return a < b || (a == b && cs[i].Name < cs[j].Name)
	})
	var lines []string
	var rows [][]botButton
	for i, c := range cs {
		if i == 40 {
			lines = append(lines, fmt.Sprintf(q.t("…и ещё %d", "…and %d more"), len(cs)-40))
			break
		}
		lines = append(lines, containerIcon(c)+" "+html.EscapeString(c.Name)+" <i>"+html.EscapeString(cutRunes(c.Status, 40))+"</i>")
		if i < 20 {
			b := q.btn(cutRunes(c.Name, 30), "ct", shortHash(c.Name))
			if i%2 == 0 {
				rows = append(rows, []botButton{b})
			} else {
				rows[len(rows)-1] = append(rows[len(rows)-1], b)
			}
		}
	}
	return botView{Text: cutLines(q.title("🐳", fmt.Sprintf(q.t("Контейнеры: %d", "Containers: %d"), len(cs)))+strings.Join(lines, "\n"), 3800), Rows: append(rows, q.back())}
}

func findContainerHash(hash string) (container, error) {
	cs, err := listContainers()
	if err != nil {
		return container{}, err
	}
	for _, c := range cs {
		if shortHash(c.Name) == hash {
			return c, nil
		}
	}
	return container{}, errors.New("")
}

func (q *botReq) gone() botView {
	return botView{Text: q.head("🔎") + q.t("Его больше нет на сервере.", "It is no longer on the server."), Rows: [][]botButton{q.back()}}
}

func (q *botReq) container(hash string) botView {
	c, err := findContainerHash(hash)
	if err != nil {
		if err.Error() == "" {
			return q.gone()
		}
		return q.fail(err)
	}
	text := q.head("🐳") + containerIcon(c) + " <b>" + html.EscapeString(c.Name) + "</b>\n" +
		html.EscapeString(c.Status) + "\n<code>" + html.EscapeString(cutRunes(c.Image, 120)) + "</code>"
	rows := [][]botButton{}
	if q.c.Bot == "control" {
		arg := ":c:" + hash
		if c.State == "running" {
			rows = append(rows, []botButton{q.btn(q.t("🔄 Перезапустить", "🔄 Restart"), "ask", "restart"+arg), q.btn(q.t("⏹ Остановить", "⏹ Stop"), "ask", "stop"+arg)})
		} else {
			rows = append(rows, []botButton{q.btn(q.t("▶️ Запустить", "▶️ Start"), "ask", "start"+arg)})
		}
		rows = append(rows, []botButton{q.btn(q.t("📄 Логи", "📄 Logs"), "lg", hash)})
	}
	rows = append(rows, []botButton{q.btn(q.t("‹ Контейнеры", "‹ Containers"), "dk", "")})
	return botView{Text: text, Rows: rows}
}

func (q *botReq) logs(hash string) botView {
	c, err := findContainerHash(hash)
	if err != nil {
		if err.Error() == "" {
			return q.gone()
		}
		return q.fail(err)
	}
	res, err := cmdDockerLogs([]string{c.Name, "--tail", "40"})
	if err != nil {
		return q.fail(err)
	}
	log := []rune(strings.TrimSpace(res.(map[string]string)["logs"]))
	if len(log) > 2500 {
		log = append([]rune("…"), log[len(log)-2500:]...)
	}
	text := html.EscapeString(string(log))
	if text == "" {
		text = q.t("пусто", "empty")
	}
	return botView{Text: q.head("📄") + html.EscapeString(c.Name) + "\n<pre>" + text + "</pre>", Rows: [][]botButton{
		{q.btn(q.t("↻ Обновить", "↻ Refresh"), "lg", hash), q.btn("‹ "+cutRunes(c.Name, 30), "ct", hash)}}}
}

// watchedServices: the failed ones and those with an alert rule.
func (q *botReq) services() botView {
	res, err := cmdServices()
	if err != nil {
		return q.fail(err)
	}
	all, _ := res.([]serviceUnit)
	rules, _ := loadRules()
	watched := map[string]bool{}
	for _, r := range rules {
		if r.Enabled && r.Metric == "service_down" {
			watched[serviceBaseName(r.Target)] = true
		}
	}
	var show []serviceUnit
	running := 0
	for _, u := range all {
		if u.Active == "active" {
			running++
		}
		if u.Active == "failed" || watched[serviceBaseName(u.Name)] {
			show = append(show, u)
			delete(watched, serviceBaseName(u.Name))
		}
	}
	for n := range watched {
		show = append(show, serviceUnit{Name: n, Active: "inactive"})
	}
	sort.Slice(show, func(i, j int) bool {
		a, b := show[i].Active == "active", show[j].Active == "active"
		return (!a && b) || (a == b && show[i].Name < show[j].Name)
	})
	lines := []string{fmt.Sprintf(q.t("Работают: %d", "Running: %d"), running)}
	var rows [][]botButton
	for i, u := range show {
		if i == 15 {
			break
		}
		icon := "🔴"
		if u.Active == "active" {
			icon = "🟢"
		}
		lines = append(lines, icon+" "+html.EscapeString(serviceBaseName(u.Name)))
		if q.c.Bot == "control" {
			b := q.btn("🔄 "+cutRunes(serviceBaseName(u.Name), 30), "ask", "restart:s:"+shortHash(serviceBaseName(u.Name)))
			if i%2 == 0 {
				rows = append(rows, []botButton{b})
			} else {
				rows[len(rows)-1] = append(rows[len(rows)-1], b)
			}
		}
	}
	if len(show) == 0 {
		lines = append(lines, q.t("Упавших нет.", "None failed."))
	}
	if q.c.Bot == "control" {
		lines = append(lines, "", q.t("Любой другой: ", "Any other: ")+"<code>/restart nginx</code>")
	}
	return botView{Text: q.title("⚙️", q.t("Сервисы", "Services")) + strings.Join(lines, "\n"), Rows: append(rows, q.back())}
}

func (q *botReq) sites() botView {
	sites, err := loadSites()
	if err != nil {
		return q.fail(err)
	}
	if len(sites) == 0 {
		return botView{Text: q.head("🌐") + q.t("Сайты для проверки добавляются в приложении: сервер → «Сайты».", "Add websites to check in the app: server → Sites."), Rows: [][]botButton{q.back()}}
	}
	st := loadSitesState()
	var lines []string
	for _, s := range sites {
		r, ok := st.Results[s.ID]
		name := html.EscapeString(siteName(s))
		switch {
		case !ok:
			lines = append(lines, "⚪️ "+name)
		case r.OK:
			lines = append(lines, fmt.Sprintf(q.t("🟢 %s · %d мс", "🟢 %s · %d ms"), name, r.Ms))
		default:
			e := r.Error
			if q.lg == langEN && r.ErrorEn != "" {
				e = r.ErrorEn
			}
			lines = append(lines, "🔴 "+name+" · "+html.EscapeString(cutRunes(e, 120)))
		}
	}
	return botView{Text: cutLines(q.title("🌐", q.t("Сайты", "Sites"))+strings.Join(lines, "\n"), 3800), Rows: [][]botButton{{q.btn(q.t("↻ Обновить", "↻ Refresh"), "si", "")}, q.back()}}
}

// cutLines shortens HTML text at a line end, so no tag is cut in two.
func cutLines(s string, n int) string {
	if len([]rune(s)) <= n {
		return s
	}
	s = string([]rune(s)[:n])
	return s[:strings.LastIndexByte(s, '\n')+1] + "…"
}

func (q *botReq) traffic() botView {
	st, err := trafficStatusNow(time.Now())
	if err != nil {
		return q.fail(err)
	}
	g := func(b uint64) string { return formatGB(float64(b), q.lg) }
	lines := []string{
		fmt.Sprintf(q.t("Сейчас: ↓ %.1f · ↑ %.1f Мбит/с", "Now: ↓ %.1f · ↑ %.1f Mbit/s"), st.RateRx*8/1e6, st.RateTx*8/1e6),
		q.t("С ", "Since ") + st.PeriodStart + ": ↓ " + g(st.Rx) + " · ↑ " + g(st.Tx),
	}
	if st.QuotaBytes > 0 {
		p := float64(st.Used) / float64(st.QuotaBytes) * 100
		lines = append(lines, fmt.Sprintf("<code>%s %.0f%%</code> %s / %s", bar(p), p, g(st.Used), g(st.QuotaBytes)))
	}
	if n := len(st.Days); n > 0 {
		d := st.Days[n-1]
		lines = append(lines, d.Date+": ↓ "+g(d.Rx)+" · ↑ "+g(d.Tx))
	}
	return botView{Text: q.title("📈", q.t("Трафик", "Traffic")) + strings.Join(lines, "\n"), Rows: [][]botButton{{q.btn(q.t("↻ Обновить", "↻ Refresh"), "tr", "")}, q.back()}}
}

// bullets: plain lines as an HTML list.
func bullets(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	for i, l := range lines {
		lines[i] = "• " + html.EscapeString(l)
	}
	return strings.Join(lines, "\n")
}

func (q *botReq) report() botView {
	cpu := -1.0
	if u, ok := freshCPU(60 * time.Second); ok {
		cpu = u
	}
	_, body := digestText(digestCfg{Every: "day"}, time.Now(), cpu, len(currentFiringOrEmpty()), q.lg)
	return botView{Text: q.title("📋", q.t("Сводка за сутки", "Daily summary")) + bullets(body), Rows: [][]botButton{q.back()}}
}

// ---------- actions ----------

func (q *botReq) muteMenu() botView {
	f, _ := loadPush()
	text := q.t("На сколько отключить уведомления этого сервера? События продолжат записываться.", "Mute this server's alerts for how long? Events are still recorded.")
	rows := [][]botButton{
		{q.btn(q.t("1 час", "1 hour"), "mu", "3600"), q.btn(q.t("8 часов", "8 hours"), "mu", "28800"), q.btn(q.t("Сутки", "1 day"), "mu", "86400")},
	}
	if left := f.MuteUntil - time.Now().Unix(); left > 0 {
		text = q.t("Уведомления выключены ещё ", "Alerts are muted for ") + span(left, q.lg)
		rows = append(rows, []botButton{q.btn(q.t("🔔 Включить сейчас", "🔔 Unmute now"), "mu", "0")})
	}
	return botView{Text: q.title("🔕", q.t("Тишина", "Mute")) + text, Rows: append(rows, q.back())}
}

// parseMute: "2h", "30m", "1d", "45" (minutes) → seconds.
func parseMute(s string) (int, bool) {
	s = strings.ToLower(strings.TrimSpace(s))
	unit := 60
	for suffix, u := range map[string]int{"m": 60, "м": 60, "h": 3600, "ч": 3600, "d": 86400, "д": 86400} {
		if strings.HasSuffix(s, suffix) {
			s, unit = strings.TrimSpace(strings.TrimSuffix(s, suffix)), u
			break
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 || n > 30*86400/unit {
		return 0, false
	}
	return n * unit, true
}

func (q *botReq) mute(arg string) botView {
	sec, err := strconv.Atoi(arg)
	if err != nil || sec < 0 || sec > 30*86400 {
		return q.muteMenu()
	}
	_, err = withStateLock(func() (struct{}, error) {
		f, err := loadPush()
		if err != nil {
			return struct{}{}, err
		}
		f.MuteUntil = 0
		if sec > 0 {
			f.MuteUntil = time.Now().Unix() + int64(sec)
		}
		return struct{}{}, savePush(f)
	})
	if err != nil {
		return q.fail(err)
	}
	if sec == 0 {
		return botView{Text: q.head("🔔") + q.t("Уведомления включены.", "Alerts are on."), Rows: [][]botButton{q.back()}}
	}
	return botView{Text: q.head("🔕") + q.t("Тишина на ", "Muted for ") + span(int64(sec), q.lg) + q.t(". События записываются.", ". Events are still recorded."),
		Rows: [][]botButton{{q.btn(q.t("🔔 Включить сейчас", "🔔 Unmute now"), "mu", "0")}, q.back()}}
}

// find a container or service by its name.
func (q *botReq) find(name string) (kind, found string) {
	if cs, err := listContainers(); err == nil {
		for _, c := range cs {
			if strings.EqualFold(c.Name, name) {
				return "c", c.Name
			}
		}
	}
	for _, n := range serviceNames() {
		if strings.EqualFold(n, serviceBaseName(name)) {
			return "s", n
		}
	}
	return "", ""
}

func serviceNames() []string {
	var out []string
	if res, err := cmdServices(); err == nil {
		if us, ok := res.([]serviceUnit); ok {
			for _, u := range us {
				out = append(out, serviceBaseName(u.Name))
			}
		}
	}
	rules, _ := loadRules()
	for _, r := range rules {
		if r.Metric == "service_down" {
			out = append(out, serviceBaseName(r.Target))
		}
	}
	return out
}

func (q *botReq) confirm(act, arg, text string) botView {
	data := act
	if arg != "" {
		data += ":" + arg
	}
	return botView{Text: q.head("❓") + text, Rows: [][]botButton{{q.btn(q.t("Да", "Yes"), "do", data), q.btn(q.t("Отмена", "Cancel"), "st", "")}}}
}

// rebootServer is a variable so tests don't reboot anything.
var rebootServer = func() error {
	var stderr string
	var err error
	switch {
	case hostOS == "windows":
		_, stderr, err = runCmd("shutdown", "/r", "/t", "5")
	case hasCmd("systemctl") && hostOS == "linux":
		_, stderr, err = runCmd("systemctl", "reboot")
	case hostOS == "linux":
		_, stderr, err = runCmd("reboot")
	default:
		_, stderr, err = runCmd("shutdown", "-r", "now")
	}
	if err != nil {
		return cmdFailed("reboot", stderr, err)
	}
	return nil
}

// action asks about, or does, "restart:c:<hash>" / "stop:s:<hash>" / "reboot".
func (q *botReq) action(do bool, arg string) botView {
	f := strings.Split(arg, ":")
	if f[0] == "reboot" {
		if !do {
			return q.button("rb", "")
		}
		logf("перезагрузка по команде бота")
		rememberReboot(q.c.ID)
		if err := rebootServer(); err != nil {
			_ = os.Remove(rebootMarkPath())
			return q.fail(err)
		}
		return botView{Text: q.head("⏻") + q.t("Перезагружается. Напишу, когда сервер вернётся.", "Rebooting. I'll write when the server is back.")}
	}
	if len(f) != 3 || !serviceActions[f[0]] {
		return q.status()
	}
	act, kind, hash := f[0], f[1], f[2]
	name := ""
	if kind == "c" {
		if c, err := findContainerHash(hash); err == nil {
			name = c.Name
		}
	} else {
		for _, n := range serviceNames() {
			if shortHash(n) == hash || shortHash(n+".service") == hash {
				name = n
				break
			}
		}
	}
	if name == "" {
		return q.gone()
	}
	if act == "stop" && kind == "s" && keepRunning(name) {
		return q.denied() // the way in, and the bot itself
	}
	shown := "<b>" + html.EscapeString(name) + "</b>"
	if !do {
		ask := map[string]string{
			"restart": q.t("Перезапустить %s?", "Restart %s?"), "stop": q.t("Остановить %s?", "Stop %s?"), "start": q.t("Запустить %s?", "Start %s?"),
		}[act]
		return q.confirm(act, kind+":"+hash, fmt.Sprintf(ask, shown))
	}
	logf("%s %s по команде бота", act, name)
	var err error
	if kind == "c" {
		_, err = cmdDockerAction([]string{act, name})
	} else {
		_, err = cmdServiceAction([]string{act, name})
	}
	if err != nil {
		return q.fail(err)
	}
	done := map[string]string{
		"restart": q.t("%s перезапущен.", "%s restarted."), "stop": q.t("%s остановлен.", "%s stopped."), "start": q.t("%s запущен.", "%s started."),
	}[act]
	rows := [][]botButton{}
	if kind == "c" {
		rows = append(rows, []botButton{q.btn("🐳 "+cutRunes(name, 30), "ct", hash)})
	}
	return botView{Text: q.head("✅") + fmt.Sprintf(done, shown), Rows: append(rows, q.back())}
}

// ---------- buttons under alerts, "back online" ----------

// alertRows: buttons under an alert in a chat with the bot's commands on.
func alertRows(c channel, m channelMsg) [][]botButton {
	if c.Bot == "" || m.State != "firing" {
		return nil
	}
	q := &botReq{c: &c, lg: parseLang(c.Lang)}
	rows := [][]botButton{{q.btn(q.t("📊 Состояние", "📊 Status"), "st", "!"), q.btn(q.t("🔕 На час", "🔕 1 hour"), "mu", "!3600")}}
	if c.Bot == "control" {
		if b, ok := q.restartButton(m.Metric, m.Target, "!"); ok {
			rows = append(rows, []botButton{b})
		}
	}
	return rows
}

func rebootMarkPath() string { return filepath.Join(stateDir, "bot-reboot.json") }

type rebootMark struct {
	Channel string `json:"channel"`
	TS      int64  `json:"ts"`
}

func rememberReboot(id string) {
	if ensureStateDir() == nil {
		_ = writeJSONAtomic(rebootMarkPath(), rebootMark{Channel: id, TS: time.Now().Unix()}, 0o600)
	}
}

// announceBack tells the chat that asked for a reboot that the server is up again.
func announceBack() {
	b, err := os.ReadFile(rebootMarkPath())
	if err != nil {
		return
	}
	_ = os.Remove(rebootMarkPath())
	var mark rebootMark
	if json.Unmarshal(b, &mark) != nil || time.Now().Unix()-mark.TS > 3600 {
		return
	}
	for _, c := range activeChannels() {
		if c.ID != mark.Channel {
			continue
		}
		c.Level = "all"
		host, _ := os.Hostname()
		took := max(0, time.Now().Unix()-mark.TS)
		queueChannels([]channel{c}, channelMsg{Host: host, Server: host, State: "resolved", RuleID: "reboot", TS: nowMs()}, func(lg lang) (string, string) {
			return host + TL(lg, ": снова на связи", ": back online"), TL(lg, "Перезагрузка заняла ", "The reboot took ") + span(took, lg)
		}, time.Now())
	}
}

// keepRunning: services the bot never stops. Without sshd nobody gets back in to
// start it again, and without smagent the bot itself is gone.
func keepRunning(name string) bool {
	switch strings.TrimSuffix(strings.ToLower(name), ".service") {
	case "ssh", "sshd", "openssh", "openssh-server", "smagent":
		return true
	}
	return false
}
