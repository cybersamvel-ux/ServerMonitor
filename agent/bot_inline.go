package main

// Inline mode: "@the_bot" typed in any chat offers this bot's server views to the
// people who have access, to be sent there. The keyboard under the input field in a
// private chat is here too.

import (
	"html"
	"strconv"
	"strings"
	"time"
	"unicode"
)

type botInlineQuery struct {
	ID    string  `json:"id"`
	From  botFrom `json:"from"`
	Query string  `json:"query"`
}

type botChosen struct {
	Result   string  `json:"result_id"`
	From     botFrom `json:"from"`
	InlineID string  `json:"inline_message_id"`
}

// inlineViews can be sent to a chat: they only show things.
var inlineViews = []struct{ code, ru, en, words string }{
	{"st", "📊 Состояние", "📊 Status", "status состояние cpu ram"},
	{"al", "🚨 Проблемы", "🚨 Problems", "alerts problems проблемы алерты"},
	{"dk", "🐳 Контейнеры", "🐳 Containers", "docker containers контейнеры докер"},
	{"sv", "⚙️ Сервисы", "⚙️ Services", "services сервисы службы"},
	{"si", "🌐 Сайты", "🌐 Sites", "sites сайты"},
	{"tr", "📈 Трафик", "📈 Traffic", "traffic трафик сеть"},
	{"hi", "🕓 События", "🕓 Events", "history events события история"},
	{"rp", "📋 Сводка за сутки", "📋 Daily summary", "report summary сводка отчёт"},
}

func inlineTitle(code string, lg lang) string {
	for _, v := range inlineViews {
		if v.code == code {
			return TL(lg, v.ru, v.en)
		}
	}
	return ""
}

// channelOf: the channel a person has access to outside its chat. Someone who is
// neither its owner nor on the list must run the connected group: in a channel every
// subscriber is a "member", so membership alone says nothing.
func (s *botSession) channelOf(from int64) *channel {
	if from <= 0 {
		return nil
	}
	id := userID(from)
	for i := range s.chans {
		c := &s.chans[i]
		if c.Chat == id {
			return c
		}
		if _, listed := c.member(from); listed {
			if own, ok := c.forMember(from); ok {
				return &own
			}
			continue // this server isn't shown to them
		}
		if strings.HasPrefix(c.Chat, "-") || strings.HasPrefix(c.Chat, "@") {
			if id, ok := s.chatID(c); ok && s.groupAdmin(c, strconv.FormatInt(id, 10), from) {
				return c
			}
		}
	}
	return nil
}

func (q *botReq) inlineRows(code string) [][]botButton {
	return [][]botButton{{q.btn(q.t("↻ Обновить", "↻ Refresh"), code, "")}}
}

func (q *botReq) inlineText(code string) string { return cutLines(q.button(code, "").Text, 3800) }

// handleInline offers the views. A query can be answered once and within 5 seconds:
// the first server does, the next two step in should it be down.
func (s *botSession) handleInline(in *botInlineQuery) {
	c := s.channelOf(in.From.ID)
	if c == nil {
		b := s.bot()
		if p := s.peers(); s.knows(in.From.ID) || (len(p) > 1 && p[0].K != b.botKey()) {
			return
		}
		_, _ = b.botCall("answerInlineQuery", map[string]any{
			"inline_query_id": in.ID, "results": []any{}, "is_personal": true, "cache_time": 10,
			"button": map[string]any{"text": TL(parseLang(b.Lang), "Доступа нет: написать боту", "No access: write to the bot"), "start_parameter": "alerts"},
		})
		return
	}
	self := c.botKey()
	for i, p := range c.Peers {
		if p.K == self {
			if i > 2 {
				return
			}
			time.Sleep(time.Duration(i) * 700 * time.Millisecond)
		}
	}
	q := s.request(c, trustNo, nil, in.From.ID)
	known := c.Peers
	if len(known) == 0 {
		known = []botPeer{{K: self, N: q.name}}
	}
	key, word := takeServer(known, strings.TrimSpace(in.Query))
	word = strings.ToLower(word)

	type item struct{ key, name, code string }
	var items []item
	names := map[string]string{self: q.name}
	for _, p := range c.Peers {
		names[p.K] = p.N
	}
	named := key != ""
	if !named {
		key = self
	}
	for _, v := range inlineViews {
		if word == "" || strings.Contains(v.words, word) {
			items = append(items, item{key, names[key], v.code})
		}
	}
	// The other servers: by name, or all while nothing is typed.
	for _, p := range c.Peers {
		if !named && p.K != key && strings.Contains(strings.ToLower(p.N), word) && len(items) < 50 {
			items = append(items, item{p.K, p.N, "st"})
		}
	}

	if len(items) == 0 { // nothing like that: everything there is
		for _, v := range inlineViews {
			items = append(items, item{key, names[key], v.code})
		}
	}

	// This server's own views are ready at once; what takes too long gets a button.
	type done struct {
		i    int
		text string
	}
	ready := make(chan done, len(items))
	waiting := 0
	texts := make([]string, len(items))
	for i, it := range items {
		if it.key != self {
			continue
		}
		waiting++
		go func(i int, code string) {
			text := ""
			defer func() { ready <- done{i, text} }()
			defer guard("inline-запрос")
			text = q.inlineText(code)
		}(i, it.code)
	}
	for limit := time.After(2500 * time.Millisecond); waiting > 0; {
		select {
		case d := <-ready:
			texts[d.i] = d.text
			waiting--
		case <-limit:
			waiting = 0
		}
	}

	results := make([]map[string]any, 0, len(items))
	for i, it := range items {
		title := inlineTitle(it.code, q.lg)
		text, button := texts[i], q.t("↻ Обновить", "↻ Refresh")
		if text == "" {
			text = title + " · <b>" + html.EscapeString(it.name) + "</b>"
			button = q.t("Показать", "Show")
		}
		results = append(results, map[string]any{
			"type": "article", "id": it.key + "|" + it.code,
			"title": title, "description": it.name,
			"input_message_content": map[string]any{"message_text": text, "parse_mode": "HTML", "disable_web_page_preview": true},
			"reply_markup":          map[string]any{"inline_keyboard": [][]botButton{{{Text: button, Data: botData(it.key, it.code, "")}}}},
		})
	}
	_, err := c.botCall("answerInlineQuery", map[string]any{
		"inline_query_id": in.ID, "results": results, "is_personal": true, "cache_time": 5,
	})
	if err != nil && !strings.Contains(err.Error(), "too old") && !strings.Contains(err.Error(), "invalid") {
		logf("бот %s: %v", c.Kind, err)
	}
}

// inlineShow puts a fresh view into a message sent through the bot to some chat.
func (s *botSession) inlineShow(c *channel, from int64, inlineID, code string) {
	q := s.request(c, trustNo, nil, from)
	_, err := c.botCall("editMessageText", map[string]any{
		"inline_message_id": inlineID, "text": q.inlineText(code), "parse_mode": "HTML", "disable_web_page_preview": true,
		"reply_markup": map[string]any{"inline_keyboard": q.inlineRows(code)},
	})
	if err != nil && !strings.Contains(err.Error(), "not modified") {
		logf("бот %s: %v", c.Kind, err)
	}
}

func splitInline(data string) (key, code string, ok bool) {
	key, code, ok = strings.Cut(data, "|")
	return key, code, ok && inlineTitle(code, langRU) != ""
}

// handleChosen fills in the view at once where the bot is told what was sent.
func (s *botSession) handleChosen(ch *botChosen) {
	key, code, ok := splitInline(ch.Result)
	if !ok || ch.InlineID == "" {
		return
	}
	if c := s.channelOf(ch.From.ID); c != nil && key == c.botKey() {
		s.inlineShow(c, ch.From.ID, ch.InlineID, code)
	}
}

// handleInlineButton: a button under such a message. Anyone in that chat can press
// it, but only those with access get an answer.
func (s *botSession) handleInlineButton(id string, from int64, inlineID, data string) {
	b := s.bot()
	key, code, ok := splitInline(data)
	if !ok || key != b.botKey() {
		return
	}
	c := s.channelOf(from)
	p := map[string]any{"callback_query_id": id}
	if c == nil {
		p["text"] = TL(parseLang(b.Lang), "Вам это не разрешено", "You aren't allowed to do this")
	}
	_, _ = b.botCall("answerCallbackQuery", p)
	if c != nil {
		s.inlineShow(c, from, inlineID, code)
	}
}

// ---------- the keyboard under the input field ----------

var botKeys = []struct{ cmd, ru, en string }{
	{"status", "📊 Состояние", "📊 Status"}, {"alerts", "🚨 Проблемы", "🚨 Problems"},
	{"docker", "🐳 Контейнеры", "🐳 Containers"}, {"services", "⚙️ Сервисы", "⚙️ Services"},
	{"sites", "🌐 Сайты", "🌐 Sites"}, {"traffic", "📈 Трафик", "📈 Traffic"},
	{"history", "🕓 События", "🕓 Events"}, {"mute", "🔕 Тишина", "🔕 Mute"},
	{"all", "🖥 Все серверы", "🖥 All servers"}, {"menu", "☰ Меню", "☰ Menu"},
}

func (q *botReq) keyboard() map[string]any {
	var rows [][]map[string]string
	var row []map[string]string
	for _, k := range botKeys {
		if k.cmd == "all" && len(q.c.Peers) < 2 {
			continue
		}
		if row = append(row, map[string]string{"text": q.t(k.ru, k.en)}); len(row) == 2 {
			rows, row = append(rows, row), nil
		}
	}
	if row != nil {
		rows = append(rows, row)
	}
	return map[string]any{"keyboard": rows, "resize_keyboard": true, "is_persistent": true,
		"input_field_placeholder": q.t("Команда или кнопка", "A command or a button")}
}

// keyCommand: the command of a key, also when its word was typed by hand.
func keyCommand(text string) string {
	word := strings.TrimLeftFunc(strings.TrimSpace(text), func(r rune) bool { return !unicode.IsLetter(r) })
	if word == "" || len(word) > 60 {
		return ""
	}
	for _, k := range botKeys {
		for _, label := range []string{k.ru, k.en} {
			if strings.EqualFold(word, strings.TrimLeftFunc(label, func(r rune) bool { return !unicode.IsLetter(r) })) {
				return k.cmd
			}
		}
	}
	return ""
}
