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
		b, err := io.ReadAll(io.LimitReader(stdin, 1<<20))
		if err != nil {
			return failed(T("Не удалось прочитать ввод: %v", "Failed to read input: %v"), err)
		}
		lines := strings.Split(strings.TrimSpace(string(b)), "\n")
		arg = strings.TrimSpace(lines[len(lines)-1])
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

// cmdChannel: smagent push channel <list|set|remove|test|chats> ...
func cmdChannel(args []string) (any, error) {
	usage := badArgs("%s", usageText("smagent push channel <list | set <base64|-> | remove <id> | test <id> | chats <base64|->>"))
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
	case "chats":
		var c channel
		if err := channelPayload(args[1], os.Stdin, &c); err != nil {
			return nil, err
		}
		return telegramChats(c)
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
	return c.view(), nil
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
			Title: "ServerMonitor: " + host, Host: host, State: "test", TS: nowMs(),
			Body: TL(parseLang(c.Lang), "Проверка канала: уведомления с этого сервера будут приходить сюда.", "Channel test: alerts from this server will arrive here."),
		})
		noteChannel(c.ID, err, time.Now())
		if err != nil {
			return nil, failed(T("Не отправлено: %v", "Not sent: %v"), err)
		}
		return empty{}, nil
	}
	return nil, newErr(codeNotFound, "%s", T("Такого канала нет", "No such channel"))
}

type telegramChat struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Type string `json:"type"`
}

// telegramChats lists chats that wrote to the bot lately, so nobody has to look
// up a chat id by hand. The token comes from the form, or from a saved channel.
func telegramChats(c channel) (any, error) {
	c.Kind = "telegram"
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
	raw, err := channelPost(c.telegramURL("getUpdates"), map[string]any{"timeout": 0, "limit": 100}, "", "")
	if err != nil {
		return nil, failed(T("Telegram не ответил: %v", "Telegram didn't answer: %v"), err)
	}
	return map[string]any{"chats": parseTelegramChats(raw)}, nil
}

func parseTelegramChats(raw []byte) []telegramChat {
	type holder struct {
		Chat struct {
			ID        int64  `json:"id"`
			Type      string `json:"type"`
			Title     string `json:"title"`
			FirstName string `json:"first_name"`
			LastName  string `json:"last_name"`
			Username  string `json:"username"`
		} `json:"chat"`
	}
	var r struct {
		Result []struct {
			Message      *holder `json:"message"`
			ChannelPost  *holder `json:"channel_post"`
			MyChatMember *holder `json:"my_chat_member"`
		} `json:"result"`
	}
	_ = json.Unmarshal(raw, &r)
	out := []telegramChat{}
	seen := map[int64]bool{}
	// Newest first.
	for i := len(r.Result) - 1; i >= 0; i-- {
		u := r.Result[i]
		for _, h := range []*holder{u.Message, u.ChannelPost, u.MyChatMember} {
			if h == nil || h.Chat.ID == 0 || seen[h.Chat.ID] {
				continue
			}
			seen[h.Chat.ID] = true
			name := h.Chat.Title
			if name == "" {
				name = strings.TrimSpace(h.Chat.FirstName + " " + h.Chat.LastName)
			}
			if name == "" {
				name = h.Chat.Username
			}
			out = append(out, telegramChat{ID: fmt.Sprint(h.Chat.ID), Name: name, Type: h.Chat.Type})
		}
	}
	return out
}
