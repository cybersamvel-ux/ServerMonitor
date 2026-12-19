package main

// Extra alert channels next to phone pushes: A-chat, Telegram, ntfy, e-mail, webhook.
// For several people watching a server, or when pushes don't get through.
//
// The daemon puts messages into an on-disk queue (channels_queue.go) and a
// separate goroutine sends them, so a blocked Telegram never holds up alert
// checks or phone pushes, and one broken channel doesn't affect the others.

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"net/http"
	"net/mail"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
)

type channel struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"` // achat | telegram | ntfy | email | webhook
	Name    string `json:"name,omitempty"`
	Enabled bool   `json:"enabled"`
	Level   string `json:"level"` // all | critical
	Lang    string `json:"lang,omitempty"`

	// telegram: bot API address (empty = api.telegram.org); ntfy: server; webhook: where to.
	URL    string `json:"url,omitempty"`
	Token  string `json:"token,omitempty"`  // bot of achat or telegram, ntfy access token
	Chat   string `json:"chat,omitempty"`   // achat, telegram
	Thread int64  `json:"thread,omitempty"` // achat, telegram: topic of a group
	Topic  string `json:"topic,omitempty"`  // ntfy
	Secret string `json:"secret,omitempty"` // webhook: signs the body

	Host     string `json:"host,omitempty"` // email
	Port     int    `json:"port,omitempty"`
	Security string `json:"security,omitempty"` // tls | starttls | none
	User     string `json:"user,omitempty"`
	Pass     string `json:"pass,omitempty"`
	From     string `json:"from,omitempty"`
	To       string `json:"to,omitempty"`

	// Commands in the chat (bot.go): "" off | read | control.
	Bot string `json:"bot,omitempty"`
	// Servers that share the bot, and which of them this one is.
	Peers []botPeer `json:"peers,omitempty"`
	Self  string    `json:"self,omitempty"`
	// People with access of their own, besides the chat above.
	Members []botMember `json:"members,omitempty"`
	// Changed by the app to restart the bot.
	Rev    int64      `json:"rev,omitempty"`
	Digest *digestCfg `json:"digest,omitempty"`
}

type channelFile struct {
	Channels []channel `json:"channels"`
}

// channelView is what leaves the server: secrets are only reported as present.
type channelView struct {
	channel
	HasToken  bool          `json:"hasToken,omitempty"`
	HasPass   bool          `json:"hasPass,omitempty"`
	HasSecret bool          `json:"hasSecret,omitempty"`
	HasURL    bool          `json:"hasUrl,omitempty"`
	State     *channelState `json:"state,omitempty"`
}

type channelMsg struct {
	Title    string `json:"title"`
	Body     string `json:"body"`
	Host     string `json:"host"`
	State    string `json:"state"` // firing | resolved | info | test
	RuleID   string `json:"ruleId,omitempty"`
	Metric   string `json:"metric,omitempty"`
	Target   string `json:"target,omitempty"`
	Critical bool   `json:"critical"`
	TS       int64  `json:"ts"` // unix ms
	// Whose name stands before the headline in Title, and how long a problem that is
	// over had lasted (seconds).
	Server string `json:"server,omitempty"`
	Lasted int64  `json:"lasted,omitempty"`
}

// botText lays a message out for a chat: headline, server, what happened.
func botText(m channelMsg, lg lang) string {
	headline := cutRunes(m.Title, 300)
	server := m.Server
	rest, ok := strings.CutPrefix(headline, server+": ")
	if ok && server != "" {
		headline = rest
		if r := []rune(rest); len(r) > 0 {
			headline = string(unicode.ToUpper(r[0])) + string(r[1:])
		}
	} else {
		server = "" // an older message: the name stays in the headline
	}
	s := m.icon() + " <b>" + html.EscapeString(headline) + "</b>"
	if server != "" {
		s += "\n🖥 " + html.EscapeString(server)
	}
	body := html.EscapeString(cutRunes(m.Body, 1700))
	if m.RuleID == "digest" {
		body = bullets(cutRunes(m.Body, 1700))
	}
	s += "\n\n" + body
	if m.Lasted >= 60 {
		s += "\n\n⏱ " + TL(lg, "Длилось ", "Lasted ") + formatDuration(int(m.Lasted), lg)
	}
	return s
}

const (
	maxChannels       = 20
	ntfyDefaultServer = "https://ntfy.sh"
	telegramAPI       = "https://api.telegram.org"
	achatAPI          = "https://api.a-chat.app"
)

func channelsPath() string { return filepath.Join(configDir, "channels.json") }

func loadChannels() ([]channel, error) {
	var f channelFile
	b, err := os.ReadFile(channelsPath())
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, fmt.Errorf(T("повреждён %s: %v", "%s is corrupted: %v"), channelsPath(), err)
	}
	return f.Channels, nil
}

func saveChannels(list []channel) error {
	if err := ensureConfigDir(); err != nil {
		return err
	}
	return writeJSONAtomic(channelsPath(), channelFile{Channels: list}, 0o600)
}

// activeChannels: the enabled ones (the daemon's view; errors are logged).
func activeChannels() []channel {
	list, err := loadChannels()
	if err != nil {
		logf("чтение каналов: %v", err)
		return nil
	}
	var out []channel
	for _, c := range list {
		if c.Enabled {
			out = append(out, c)
		}
	}
	return out
}

func (c channel) view() channelView {
	v := channelView{channel: c, HasToken: c.Token != "", HasPass: c.Pass != "", HasSecret: c.Secret != ""}
	v.Token, v.Pass, v.Secret = "", "", ""
	if c.Kind == "webhook" {
		// The address itself is the key (Slack, Discord): only its host is shown.
		v.HasURL = c.URL != ""
		v.URL = ""
		if u, err := url.Parse(c.URL); err == nil {
			v.Host = u.Host
		}
	}
	return v
}

// ---------- validation ----------

var (
	reTgToken   = regexp.MustCompile(`^\d{5,20}:[A-Za-z0-9_-]{20,100}$`)
	reTgChat    = regexp.MustCompile(`^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,40})$`)
	reNtfyTopic = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	reSMTPHost  = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.:-]{0,251}[A-Za-z0-9])?$`)
)

func validHTTPURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Host != "" && !strings.ContainsAny(s, "\r\n\t ")
}

func emailList(s string) ([]string, error) {
	list, err := mail.ParseAddressList(s)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(list))
	for _, a := range list {
		out = append(out, a.Address)
	}
	return out, nil
}

// normalize trims, fills defaults and checks one channel.
func (c channel) normalize() (channel, error) {
	for _, p := range []*string{&c.Name, &c.URL, &c.Token, &c.Chat, &c.Topic, &c.Host, &c.User, &c.From, &c.To} {
		*p = strings.TrimSpace(*p)
	}
	if r := []rune(c.Name); len(r) > 60 {
		c.Name = string(r[:60])
	}
	if c.Level != "critical" {
		c.Level = "all"
	}
	// Only this kind's fields are kept.
	n := channel{ID: c.ID, Kind: c.Kind, Name: c.Name, Enabled: c.Enabled, Level: c.Level, Lang: string(parseLang(c.Lang))}
	badURL := badArgs("%s", T("Адрес должен начинаться с https:// или http://", "The address must start with https:// or http://"))
	switch c.Kind {
	case "achat", "telegram":
		n.URL, n.Token, n.Chat, n.Thread = strings.TrimRight(c.URL, "/"), c.Token, c.Chat, c.Thread
		if n.URL != "" && !validHTTPURL(n.URL) {
			return n, badURL
		}
		if !reTgToken.MatchString(n.Token) {
			from := "@BotFather"
			if c.Kind == "achat" {
				from = "@achatbot"
			}
			return n, badArgs("%s", T("Токен бота выглядит как 7000000123:AbC… — бота создаёт ", "A bot token looks like 7000000123:AbC…; the bot is made with ")+from)
		}
		if !reTgChat.MatchString(n.Chat) {
			return n, badArgs("%s", T("Чат — число (например -1001234567890) или @имя_канала", "The chat is a number (like -1001234567890) or @channel_name"))
		}
	case "ntfy":
		n.URL, n.Topic, n.Token = strings.TrimRight(c.URL, "/"), c.Topic, c.Token
		if n.URL == "" {
			n.URL = ntfyDefaultServer
		}
		if !validHTTPURL(n.URL) {
			return n, badURL
		}
		if !reNtfyTopic.MatchString(n.Topic) {
			return n, badArgs("%s", T("Тема ntfy — латинские буквы, цифры, _ и -", "An ntfy topic has letters, digits, _ and -"))
		}
		if strings.ContainsAny(n.Token, "\r\n") {
			return n, badArgs("%s", T("Некорректный токен ntfy", "Invalid ntfy token"))
		}
	case "email":
		n.Host, n.Port, n.Security, n.User, n.Pass, n.From, n.To = c.Host, c.Port, c.Security, c.User, c.Pass, c.From, c.To
		if !reSMTPHost.MatchString(n.Host) {
			return n, badArgs("%s", T("Укажите SMTP-сервер, например smtp.example.com", "Enter the SMTP server, e.g. smtp.example.com"))
		}
		if n.Security != "starttls" && n.Security != "none" {
			n.Security = "tls"
		}
		if n.Port == 0 {
			n.Port = map[string]int{"tls": 465, "starttls": 587, "none": 25}[n.Security]
		}
		if n.Port < 1 || n.Port > 65535 {
			return n, badArgs("%s", T("Порт — от 1 до 65535", "The port is 1 to 65535"))
		}
		if n.From == "" {
			n.From = n.User
		}
		if _, err := mail.ParseAddress(n.From); err != nil {
			return n, badArgs("%s", T("Некорректный адрес отправителя", "Invalid sender address"))
		}
		if _, err := emailList(n.To); err != nil {
			return n, badArgs("%s", T("Некорректный адрес получателя", "Invalid recipient address"))
		}
		if n.User != "" && n.Pass == "" {
			return n, badArgs("%s", T("Введите пароль от почты (часто нужен отдельный пароль приложения)", "Enter the mail password (often a separate app password)"))
		}
	case "webhook":
		n.URL, n.Secret = c.URL, c.Secret
		if !validHTTPURL(n.URL) {
			return n, badURL
		}
	default:
		return n, badArgs(T("Неизвестный вид канала %q", "Unknown channel kind %q"), c.Kind)
	}
	if c.isBot() {
		if err := c.normalizeBot(&n); err != nil {
			return n, err
		}
	}
	if d := c.Digest; d != nil && (d.Every == "day" || d.Every == "week") {
		if d.At < 0 || d.At >= 24*60 || d.Weekday < 0 || d.Weekday > 6 || !validTZ(d.TZ) {
			return n, badArgs("%s", T("Некорректное время сводки", "Invalid digest time"))
		}
		n.Digest = d
	}
	return n, nil
}

func validTZ(tz string) bool {
	if _, err := time.LoadLocation(tz); err == nil {
		return true
	}
	off, err := strconv.Atoi(tz)
	return err == nil && off >= -14*60 && off <= 14*60
}

// inherit takes secrets left blank in the form from the saved channel, but only
// while they would still go to the same place.
func (c channel) inherit(old channel) channel {
	if c.Kind != old.Kind {
		return c
	}
	trim := func(s string) string { return strings.TrimRight(strings.TrimSpace(s), "/") }
	switch c.Kind {
	case "webhook":
		if c.URL == "" {
			c.URL = old.URL
		}
		if c.Secret == "" && c.URL == old.URL {
			c.Secret = old.Secret
		}
	case "achat", "telegram", "ntfy":
		if c.Token == "" && (trim(c.URL) == old.URL || (trim(c.URL) == "" && old.URL == ntfyDefaultServer)) {
			c.Token = old.Token
		}
	case "email":
		if c.Pass == "" && strings.TrimSpace(c.Host) == old.Host && strings.TrimSpace(c.User) == old.User {
			c.Pass = old.Pass
		}
	}
	return c
}

// ---------- sending ----------

// permanentErr: trying again won't help (wrong token, unknown chat).
type permanentErr struct{ error }

func (p permanentErr) Unwrap() error { return p.error }

// No redirects: a redirected POST would silently turn into a GET.
var channelClient = &http.Client{
	Timeout:       15 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// channelPost sends JSON, signed when there is a secret. Errors never contain
// the address: it may hold a token.
func channelPost(addr string, payload any, bearer, sign string) ([]byte, error) {
	return postJSON(channelClient, addr, payload, bearer, sign)
}

func postJSON(client *http.Client, addr string, payload any, bearer, sign string) ([]byte, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, permanentErr{err}
	}
	req, err := http.NewRequest(http.MethodPost, addr, bytes.NewReader(body))
	if err != nil {
		return nil, permanentErr{errors.New(T("некорректный адрес", "invalid address"))}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "smagent/"+version)
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	if sign != "" {
		mac := hmac.New(sha256.New, []byte(sign))
		mac.Write(body)
		req.Header.Set("X-ServerMonitor-Signature", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	}
	resp, err := client.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode/100 == 2 {
		return raw, nil
	}
	err = fmt.Errorf("HTTP %d%s", resp.StatusCode, replyText(raw))
	if resp.StatusCode < 500 && resp.StatusCode != http.StatusTooManyRequests && resp.StatusCode != http.StatusRequestTimeout {
		err = permanentErr{err}
	}
	return raw, err
}

// replyText: the service's own explanation, if it gave one.
func replyText(raw []byte) string {
	var r struct {
		Description string `json:"description"` // A-chat, Telegram
		Message     string `json:"message"`     // Discord
		Error       any    `json:"error"`       // ntfy
	}
	s := strings.TrimSpace(string(raw))
	if json.Unmarshal(raw, &r) == nil {
		s = r.Description
		if s == "" {
			s = r.Message
		}
		if e, ok := r.Error.(string); ok && s == "" {
			s = e
		}
	} else if strings.HasPrefix(s, "<") {
		s = "" // an HTML error page
	}
	if s == "" {
		return ""
	}
	return ": " + cutRunes(s, 200)
}

func cutRunes(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

func (m channelMsg) icon() string {
	if m.Critical && m.State == "firing" {
		return "🔴"
	}
	switch {
	case m.RuleID == "digest":
		return "📊"
	case m.State == "test":
		return "🔔"
	}
	return alertIcon(m.Metric, m.State)
}

// botURL: A-chat's bot API has the same shape as Telegram's.
func (c channel) botURL(method string) string {
	base := c.URL
	if base == "" {
		base = telegramAPI
		if c.Kind == "achat" {
			base = achatAPI
		}
	}
	return base + "/bot" + c.Token + "/" + method
}

func sendChannel(c channel, m channelMsg) error {
	switch c.Kind {
	case "achat", "telegram":
		p := map[string]any{
			"chat_id":                  c.Chat,
			"text":                     botText(m, parseLang(c.Lang)),
			"parse_mode":               "HTML",
			"disable_web_page_preview": true,
			"disable_notification":     m.State == "info",
		}
		if c.Thread != 0 {
			p["message_thread_id"] = c.Thread
		}
		if rows := alertRows(c, m); rows != nil {
			p["reply_markup"] = map[string]any{"inline_keyboard": rows}
		}
		_, err := channelPost(c.botURL("sendMessage"), p, "", "")
		return err
	case "ntfy":
		prio, tag := 3, "information_source"
		switch {
		case m.State == "firing" && m.Critical:
			prio, tag = 5, "rotating_light"
		case m.State == "firing":
			prio, tag = 4, "warning"
		case m.State == "resolved":
			tag = "white_check_mark"
		case m.State == "info":
			prio = 2
		}
		_, err := channelPost(c.URL, map[string]any{
			"topic": c.Topic, "title": m.Title, "message": cutRunes(m.Body, 1500), "priority": prio, "tags": []string{tag},
		}, c.Token, "")
		return err
	case "email":
		return sendMail(c, m)
	case "webhook":
		return sendWebhook(c, m)
	}
	return permanentErr{fmt.Errorf("unknown channel kind %q", c.Kind)}
}

func sendWebhook(c channel, m channelMsg) error {
	text := m.icon() + " " + m.Title + "\n" + m.Body
	host := ""
	if u, err := url.Parse(c.URL); err == nil {
		host = u.Hostname()
	}
	var payload any
	switch host {
	case "hooks.slack.com":
		payload = map[string]any{"text": text}
	case "discord.com", "discordapp.com":
		payload = map[string]any{"content": cutRunes(text, 1900), "allowed_mentions": map[string]any{"parse": []string{}}}
	default:
		// "text" also suits Mattermost, Rocket.Chat and the like.
		payload = struct {
			Text string `json:"text"`
			channelMsg
		}{text, m}
	}
	_, err := channelPost(c.URL, payload, "", c.Secret)
	return err
}
