package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"time"
)

var reChannelID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,40}$`)

// channelPayload reads base64(JSON) from the argument, or from stdin for "-":
// tokens in arguments would end up in the sudo log. The last line counts: the
// lines before it may be a password that sudo didn't need.
func channelPayload(arg string, stdin io.Reader, v any) error {
	if arg == "-" {
		var err error
		if arg, err = stdinLine(stdin); err != nil {
			return err
		}
	}
	raw, err := base64.StdEncoding.DecodeString(arg)
	if err != nil {
		return badArgs("%s", T("Ожидается base64(JSON)", "base64(JSON) expected"))
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return badArgs("%s", T("Некорректный JSON канала", "Invalid channel JSON"))
	}
	return nil
}

// stdinLine: the last line of stdin. A sudo password may come first: sudo leaves it
// unread when it doesn't ask.
func stdinLine(stdin io.Reader) (string, error) {
	b, err := io.ReadAll(io.LimitReader(stdin, 1<<20))
	if err != nil {
		return "", failed(T("Не удалось прочитать ввод: %v", "Failed to read input: %v"), err)
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	return strings.TrimSpace(lines[len(lines)-1]), nil
}

// cmdChannel: smagent push channel <list|set|remove|test|chats> ...
func cmdChannel(args []string) (any, error) {
	usage := badArgs("%s", usageText("smagent push channel <list | set <base64|-> | remove <id> | test <id> | bot <id> | unhook <id> | chats <base64|->>"))
	if len(args) == 0 || len(args) > 2 || (args[0] == "list") != (len(args) == 1) {
		return nil, usage
	}
	if err := requireRoot(); err != nil {
		return nil, err
	}
	switch args[0] {
	case "list":
		return listChannels()
	case "set":
		var c channel
		if err := channelPayload(args[1], os.Stdin, &c); err != nil {
			return nil, err
		}
		return withStateLock(func() (any, error) { return setChannel(c) })
	case "remove":
		return withStateLock(func() (any, error) { return removeChannel(args[1]) })
	case "test":
		return testChannel(args[1])
	case "bot":
		return botStatus(args[1])
	case "unhook":
		return botUnhook(args[1])
	case "chats":
		var c channel
		if err := channelPayload(args[1], os.Stdin, &c); err != nil {
			return nil, err
		}
		return botChats(c)
	}
	return nil, usage
}

func listChannels() (any, error) {
	list, err := loadChannels()
	if err != nil {
		return nil, permErr(err, channelsPath())
	}
	states := loadChannelStates()
	out := make([]channelView, 0, len(list))
	for _, c := range list {
		v := c.view()
		if s, ok := states[c.ID]; ok {
			v.State = &s
		}
		out = append(out, v)
	}
	return map[string]any{"channels": out}, nil
}

func setChannel(c channel) (any, error) {
	list, err := loadChannels()
	if err != nil {
		return nil, permErr(err, channelsPath())
	}
	if c.ID == "" {
		c.ID = randomID()
	} else if !reChannelID.MatchString(c.ID) {
		return nil, badArgs("%s", T("Некорректный id канала", "Invalid channel id"))
	}
	at := -1
	for i := range list {
		if list[i].ID == c.ID {
			at = i
			c = c.inherit(list[i])
		}
	}
	if c, err = c.normalize(); err != nil {
		return nil, err
	}
	if at >= 0 {
		list[at] = c
	} else if len(list) >= maxChannels {
		return nil, badArgs(T("Не больше %d каналов", "At most %d channels"), maxChannels)
	} else {
		list = append(list, c)
	}
	if err := saveChannels(list); err != nil {
		return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), channelsPath(), err)
	}
	if c.Level == "all" {
		clearSkipped(c.ID)
	}
	return c.view(), nil
}

// testBody tells what will come, and what is wrong already: an alert comes only when
// something changes, so a problem from before would never be mentioned.
func testBody(c channel) string {
	lg := parseLang(c.Lang)
	s := TL(lg, "Это проверка. Уведомления с этого сервера будут приходить сюда.", "This is a test. Alerts from this server will arrive here.")
	if c.Level == "critical" {
		s += "\n" + TL(lg, "Выбраны только важные: диск, память, не отвечает сервер, сайт, сервис или контейнер, сбой диска. Остальные алерты, например процессор и трафик, сюда не придут.",
			"Critical only: disk, memory, a server, site, service or container that is down, a failing disk. Other alerts, such as CPU and traffic, won't come here.")
	}
	for i, e := range currentFiringOrEmpty() {
		if i == 0 {
			s += "\n\n" + TL(lg, "Уже сработало и не решено:", "Already firing:")
		}
		if i == 5 {
			break
		}
		s += "\n• " + cutRunes(eventText(e, lg), 200)
	}
	return s
}

func removeChannel(id string) (any, error) {
	list, err := loadChannels()
	if err != nil {
		return nil, permErr(err, channelsPath())
	}
	rest := []channel{}
	for _, c := range list {
		if c.ID != id {
			rest = append(rest, c)
		}
	}
	if err := saveChannels(rest); err != nil {
		return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), channelsPath(), err)
	}
	return empty{}, nil
}

func testChannel(id string) (any, error) {
	list, err := loadChannels()
	if err != nil {
		return nil, permErr(err, channelsPath())
	}
	for _, c := range list {
		if c.ID != id {
			continue
		}
		host, _ := os.Hostname()
		err := sendChannel(c, channelMsg{
			Title: host + TL(parseLang(c.Lang), ": проверка связи", ": test"), Host: host, Server: host, State: "test", TS: nowMs(),
			Body: testBody(c),
		})
		noteChannel(c.ID, err, time.Now())
		if err != nil {
			return nil, failed(T("Не отправлено: %v", "Not sent: %v"), err)
		}
		return empty{}, nil
	}
	return nil, newErr(codeNotFound, "%s", T("Такого канала нет", "No such channel"))
}

type botChat struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Type   string `json:"type"`
	Thread int64  `json:"thread,omitempty"`
	Topic  string `json:"topic,omitempty"`
	Forum  bool   `json:"forum,omitempty"`
}

// botChats lists chats that wrote to the A-chat or Telegram bot lately or that it
// was added to, so nobody has to look up a chat id by hand, and the bot's name for
// links to it. The token comes from the form, or from a saved channel.
func botChats(c channel) (any, error) {
	if c.Kind != "achat" {
		c.Kind = "telegram"
	}
	if c.ID != "" {
		list, err := loadChannels()
		if err != nil {
			return nil, permErr(err, channelsPath())
		}
		for _, o := range list {
			if o.ID == c.ID {
				c = c.inherit(o)
			}
		}
	}
	c.Chat = "0"
	c, err := c.normalize()
	if err != nil {
		return nil, err
	}
	raw, err := channelPost(c.botURL("getMe"), map[string]any{}, "", "")
	if err != nil {
		return nil, failed(T("Бот не ответил: %v", "The bot didn't answer: %v"), err)
	}
	var me struct {
		Result struct {
			Username string `json:"username"`
		} `json:"result"`
	}
	_ = json.Unmarshal(raw, &me)
	// Without an offset nothing is confirmed: the bot's own program still gets it all.
	raw, err = channelPost(c.botURL("getUpdates"), map[string]any{"timeout": 0, "limit": 100}, "", "")
	// 409: the updates go to a webhook, or the daemon (another program) is reading them.
	busy := err != nil && strings.HasPrefix(err.Error(), "HTTP 409")
	webhook := busy && strings.Contains(err.Error(), "webhook")
	if err != nil && !busy {
		return nil, failed(T("Бот не ответил: %v", "The bot didn't answer: %v"), err)
	}
	var fresh []botChat
	gone := map[string]bool{}
	if !busy {
		fresh, gone = parseBotChats(raw)
	}
	chats := mergeChats(fresh, loadSeenChats()[c.tokenKey()], gone)
	if c.Kind == "achat" {
		chats = withTopics(c, chats)
	}
	return map[string]any{"bot": me.Result.Username, "webhook": webhook, "chats": chats}, nil
}

// withTopics adds the topics of groups that have them (A-chat can list them).
func withTopics(c channel, chats []botChat) []botChat {
	out := []botChat{}
	asked := 0
	for _, ch := range chats {
		out = append(out, ch)
		if !ch.Forum || asked >= 5 {
			continue
		}
		asked++
		raw, err := channelPost(c.botURL("getForumTopics"), map[string]any{"chat_id": ch.ID, "limit": 20}, "", "")
		if err != nil {
			continue
		}
		var r struct {
			Result []struct {
				ID     int64  `json:"message_thread_id"`
				Name   string `json:"name"`
				Closed bool   `json:"is_closed"`
			} `json:"result"`
		}
		_ = json.Unmarshal(raw, &r)
		for _, t := range r.Result {
			if !t.Closed && t.ID != 0 {
				x := ch
				x.Thread, x.Topic = t.ID, t.Name
				out = append(out, x)
			}
		}
	}
	return out
}

// parseBotChats: the chats in getUpdates (and, with type "person", those who wrote in
// groups), and the chats the bot was removed from.
func parseBotChats(raw []byte) (out []botChat, gone map[string]bool) {
	type holder struct {
		Chat struct {
			ID        int64  `json:"id"`
			Type      string `json:"type"`
			Title     string `json:"title"`
			FirstName string `json:"first_name"`
			LastName  string `json:"last_name"`
			Username  string `json:"username"`
			IsForum   bool   `json:"is_forum"`
		} `json:"chat"`
		From struct {
			ID        int64  `json:"id"`
			IsBot     bool   `json:"is_bot"`
			FirstName string `json:"first_name"`
			LastName  string `json:"last_name"`
			Username  string `json:"username"`
		} `json:"from"`
		New struct {
			Status string `json:"status"`
		} `json:"new_chat_member"`
	}
	var r struct {
		Result []struct {
			Message     json.RawMessage `json:"message"`
			ChannelPost json.RawMessage `json:"channel_post"`
			MyMember    json.RawMessage `json:"my_chat_member"`
		} `json:"result"`
	}
	_ = json.Unmarshal(raw, &r)
	out, gone = []botChat{}, map[string]bool{}
	seen := map[int64]bool{}
	var people []botChat
	// Newest first.
	for i := len(r.Result) - 1; i >= 0; i-- {
		u := r.Result[i]
		for _, b := range []json.RawMessage{u.Message, u.ChannelPost, u.MyMember} {
			var h holder
			if len(b) == 0 || json.Unmarshal(b, &h) != nil || h.Chat.ID == 0 {
				continue
			}
			if f := h.From; f.ID != 0 && !f.IsBot && h.Chat.ID != f.ID && h.New.Status == "" {
				name := strings.TrimSpace(f.FirstName + " " + f.LastName)
				if name == "" {
					name = f.Username
				}
				people = append(people, botChat{ID: fmt.Sprint(f.ID), Name: name, Type: "person"})
			}
			if seen[h.Chat.ID] {
				continue
			}
			seen[h.Chat.ID] = true
			if h.New.Status == "left" || h.New.Status == "kicked" {
				gone[fmt.Sprint(h.Chat.ID)] = true
				continue // removed from the group, or blocked
			}
			name := h.Chat.Title
			if name == "" {
				name = strings.TrimSpace(h.Chat.FirstName + " " + h.Chat.LastName)
			}
			if name == "" {
				name = h.Chat.Username
			}
			out = append(out, botChat{ID: fmt.Sprint(h.Chat.ID), Name: name, Type: h.Chat.Type, Forum: h.Chat.IsForum})
		}
	}
	return append(out, people...), gone
}

func findChannel(id string) (channel, error) {
	list, err := loadChannels()
	if err != nil {
		return channel{}, permErr(err, channelsPath())
	}
	for _, c := range list {
		if c.ID == id && c.isBot() {
			return c, nil
		}
	}
	return channel{}, newErr(codeNotFound, "%s", T("Такого бота на сервере нет", "No such bot on the server"))
}

// botStatus: is the bot alive, who reads its updates, whom it has seen.
func botStatus(id string) (any, error) {
	c, err := findChannel(id)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"chats": mergeChats(nil, loadSeenChats()[c.tokenKey()], nil)}
	if r, ok := loadBotRuns()[c.tokenKey()]; ok {
		out["run"] = r
	}
	raw, err := channelPost(c.botURL("getMe"), map[string]any{}, "", "")
	if err != nil {
		out["error"] = err.Error()
		return out, nil
	}
	var me struct {
		Result struct {
			Username string `json:"username"`
			Name     string `json:"first_name"`
			Inline   bool   `json:"supports_inline_queries"`
		} `json:"result"`
	}
	_ = json.Unmarshal(raw, &me)
	out["bot"], out["name"], out["inline"] = me.Result.Username, me.Result.Name, me.Result.Inline
	if raw, err = channelPost(c.botURL("getWebhookInfo"), map[string]any{}, "", ""); err == nil {
		var h struct {
			Result struct {
				URL string `json:"url"`
			} `json:"result"`
		}
		_ = json.Unmarshal(raw, &h)
		out["webhook"] = h.Result.URL != ""
	}
	return out, nil
}

// botUnhook removes the bot's webhook, so that the agent can read its updates.
func botUnhook(id string) (any, error) {
	c, err := findChannel(id)
	if err != nil {
		return nil, err
	}
	if _, err := channelPost(c.botURL("deleteWebhook"), map[string]any{}, "", ""); err != nil {
		return nil, failed(T("Не получилось: %v", "Failed: %v"), err)
	}
	return empty{}, nil
}
