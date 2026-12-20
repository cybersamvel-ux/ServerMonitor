package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // quiet hours in the phone's time zone on servers without tzdata
	"unicode"
	"unicode/utf8"
)

const expoPushURL = "https://exp.host/--/api/v2/push/send"

type pushFile struct {
	Tokens []string `json:"tokens"`
	// Maintenance: no pushes until this unix time (s); events are still recorded.
	MuteUntil int64 `json:"muteUntil,omitempty"`
	// Quiet hours per phone token: only critical alerts make a sound.
	Quiet map[string]quietHours `json:"quiet,omitempty"`
	// Repeat a push every N minutes while the problem lasts; 0 = off.
	RepeatMin int `json:"repeatMin,omitempty"`
	// Daily / weekly digest per phone token.
	Digest map[string]digestCfg `json:"digest,omitempty"`
	// Push language per phone token: "ru" | "en" (absent = ru).
	Lang map[string]string `json:"lang,omitempty"`
	// What each phone calls this server.
	Phones map[string]phoneInfo `json:"phones,omitempty"`
	// Silent push every N minutes per phone token: the app refreshes its widgets.
	Wake map[string]int `json:"wake,omitempty"`
	// Phones with a Live Activity: the numbers go to the relay every minute.
	Live map[string]bool `json:"live,omitempty"`
}

// phoneInfo: this server's id and name in the app on a phone. A phone that sent it
// also has the Android channels "alerts" and "quiet".
type phoneInfo struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// serverName: the name the owner gave this server in the app, or its hostname.
func (f pushFile) serverName(host string) string {
	for _, t := range f.Tokens {
		if n := f.Phones[t].Name; n != "" {
			return n
		}
	}
	return host
}

// address puts the server's name (as that phone knows it) and an icon before the
// headline, and tells the app which server it is. subject: another server's name
// when the alert is about that one.
func (f pushFile) address(msgs []pushMessage, host, icon, subject string) {
	for i := range msgs {
		m := &msgs[i]
		p, known := f.Phones[m.To]
		name := subject
		if name == "" {
			name = p.Name
		}
		if name == "" {
			name = host
		}
		m.Title = icon + " " + name + ": " + m.Title
		if known {
			m.Data.ServerID = p.ID
			m.ChannelID = "alerts"
			if m.Sound == "" {
				m.ChannelID = "quiet"
			}
		}
		if m.Sound != "" {
			m.Priority = "high"
		}
	}
}

// lang is the push language of a phone token.
func (f pushFile) lang(tok string) lang {
	return parseLang(f.Lang[tok])
}

// quietHours: minutes since midnight in TZ (IANA name, or a fixed offset
// in minutes like "+180"); Start > End wraps past midnight (23:00–08:00).
type quietHours struct {
	Start int    `json:"start"`
	End   int    `json:"end"`
	TZ    string `json:"tz"`
}

func (q quietHours) location() *time.Location {
	if loc, err := time.LoadLocation(q.TZ); err == nil && q.TZ != "" {
		return loc
	}
	if off, err := strconv.Atoi(q.TZ); err == nil && off >= -14*60 && off <= 14*60 {
		return time.FixedZone("", off*60)
	}
	return time.UTC
}

func (q quietHours) active(now time.Time) bool {
	t := now.In(q.location())
	m := t.Hour()*60 + t.Minute()
	if q.Start == q.End {
		return false
	}
	if q.Start < q.End {
		return m >= q.Start && m < q.End
	}
	return m >= q.Start || m < q.End
}

// criticalMetrics still ring during quiet hours; a "critical only" channel gets just them.
var criticalMetrics = map[string]bool{
	"disk": true, "memory": true, "container_down": true, "service_down": true,
	"host_down": true, "site_down": true, "disk_health": true,
	"agent_changed": true, "agent_removed": true, "intrusion": true, "agent_silent": true, "agent_stopped": true,
}

type pushData struct {
	ServerHostname string `json:"serverHostname"`
	ServerID       string `json:"serverId,omitempty"` // the app's own id, when the phone told it
	RuleID         string `json:"ruleId"`
	State          string `json:"state,omitempty"`
	TS             int64  `json:"ts,omitempty"` // of the event, unix ms
	// For the action buttons: what the alert is about.
	Metric string `json:"metric,omitempty"`
	Target string `json:"target,omitempty"`
	// A silent push: nothing to show, the app only refreshes its widgets.
	Wake bool `json:"wake,omitempty"`
}

type pushMessage struct {
	To    string   `json:"to"`
	Title string   `json:"title,omitempty"`
	Body  string   `json:"body,omitempty"`
	Data  pushData `json:"data"`
	Sound string   `json:"sound,omitempty"` // omitted = silent
	// iOS: "passive" lands in the list without lighting the screen.
	InterruptionLevel string `json:"interruptionLevel,omitempty"`
	// Buttons registered by the app: alert | container | service.
	CategoryID string `json:"categoryId,omitempty"`
	// Android: the channel, and "high" to arrive while the phone sleeps.
	ChannelID string `json:"channelId,omitempty"`
	Priority  string `json:"priority,omitempty"`
	// iOS: wakes the app without showing anything.
	ContentAvailable bool `json:"contentAvailable,omitempty"`
	// Seconds to keep it for a phone that is off; 0 = the provider's default.
	TTL int `json:"ttl,omitempty"`
}

type pushTicket struct {
	Status  string `json:"status"`
	Message string `json:"message"`
	Details struct {
		Error string `json:"error"`
	} `json:"details"`
}

type pushResponse struct {
	Data   []pushTicket `json:"data"`
	Errors []struct {
		Message string `json:"message"`
	} `json:"errors"`
}

var httpClient = &http.Client{Timeout: 10 * time.Second}

// pushEndpoint is a variable so tests can point it at httptest.
var pushEndpoint = expoPushURL

func loadPush() (pushFile, error) {
	var f pushFile
	b, err := os.ReadFile(pushPath())
	if errors.Is(err, fs.ErrNotExist) {
		return pushFile{Tokens: []string{}}, nil
	}
	if err != nil {
		return f, err
	}
	if err := json.Unmarshal(b, &f); err != nil {
		return f, fmt.Errorf(T("повреждён %s: %v", "%s is corrupted: %v"), pushPath(), err)
	}
	if f.Tokens == nil {
		f.Tokens = []string{}
	}
	return f, nil
}

func savePush(f pushFile) error {
	if err := ensureConfigDir(); err != nil {
		return err
	}
	if f.Tokens == nil {
		f.Tokens = []string{}
	}
	// Quiet hours of tokens that are gone.
	for t := range f.Quiet {
		found := false
		for _, x := range f.Tokens {
			found = found || x == t
		}
		if !found {
			delete(f.Quiet, t)
		}
	}
	if len(f.Quiet) == 0 {
		f.Quiet = nil
	}
	for t := range f.Digest {
		found := false
		for _, x := range f.Tokens {
			found = found || x == t
		}
		if !found {
			delete(f.Digest, t)
		}
	}
	if len(f.Digest) == 0 {
		f.Digest = nil
	}
	for t := range f.Lang {
		found := false
		for _, x := range f.Tokens {
			found = found || x == t
		}
		if !found {
			delete(f.Lang, t)
		}
	}
	if len(f.Lang) == 0 {
		f.Lang = nil
	}
	for t := range f.Phones {
		if !slices.Contains(f.Tokens, t) {
			delete(f.Phones, t)
		}
	}
	if len(f.Phones) == 0 {
		f.Phones = nil
	}
	for t := range f.Wake {
		if !slices.Contains(f.Tokens, t) {
			delete(f.Wake, t)
		}
	}
	if len(f.Wake) == 0 {
		f.Wake = nil
	}
	for t := range f.Live {
		if !slices.Contains(f.Tokens, t) {
			delete(f.Live, t)
		}
	}
	if len(f.Live) == 0 {
		f.Live = nil
	}
	return writeJSONAtomic(pushPath(), f, 0o600)
}

func loadTokens() ([]string, error) {
	f, err := loadPush()
	if err != nil {
		return nil, err
	}
	return f.Tokens, nil
}

// saveTokens replaces the token list, keeping mute and quiet settings.
func saveTokens(tokens []string) error {
	f, err := loadPush()
	if err != nil {
		f = pushFile{}
	}
	f.Tokens = tokens
	pruneRelays(tokens)
	return savePush(f)
}

func addToken(tokens []string, t string) []string {
	for _, x := range tokens {
		if x == t {
			return tokens
		}
	}
	return append(tokens, t)
}

func removeTokens(tokens []string, drop map[string]bool) []string {
	res := []string{}
	for _, x := range tokens {
		if !drop[x] {
			res = append(res, x)
		}
	}
	return res
}

// sendPush posts messages to Expo in chunks of 100. Returns number of accepted
// messages and the set of tokens Expo reported as DeviceNotRegistered.
// sendPush delivers through Expo, or Firebase / the relay, by each token's kind.
func sendPush(msgs []pushMessage) (int, map[string]bool, error) {
	var expo, fcm []pushMessage
	for _, m := range msgs {
		if isFCMToken(m.To) || isAPNsToken(m.To) {
			fcm = append(fcm, m)
		} else {
			expo = append(expo, m)
		}
	}
	sent, dead, err := 0, map[string]bool{}, error(nil)
	if len(expo) > 0 {
		sent, dead, err = sendExpo(expo)
	}
	if len(fcm) > 0 {
		n, d, ferr := sendFCM(fcm)
		sent += n
		for t := range d {
			dead[t] = true
		}
		if ferr != nil {
			err = ferr
		}
	}
	return sent, dead, err
}

func sendExpo(msgs []pushMessage) (int, map[string]bool, error) {
	sent := 0
	dead := map[string]bool{}
	var lastErr error
	for start := 0; start < len(msgs); start += 100 {
		end := start + 100
		if end > len(msgs) {
			end = len(msgs)
		}
		chunk := msgs[start:end]
		body, _ := json.Marshal(chunk)
		req, err := http.NewRequest(http.MethodPost, pushEndpoint, bytes.NewReader(body))
		if err != nil {
			return sent, dead, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		resp, err := doRetry(req)
		if err != nil {
			lastErr = err
			continue
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		if resp.StatusCode/100 != 2 {
			lastErr = fmt.Errorf("Expo push: HTTP %d: %s", resp.StatusCode, truncate(string(raw), 300))
			continue
		}
		var pr pushResponse
		if err := json.Unmarshal(raw, &pr); err != nil {
			lastErr = fmt.Errorf(T("Expo push: некорректный ответ: %v", "Expo push: invalid response: %v"), err)
			continue
		}
		if len(pr.Errors) > 0 {
			lastErr = fmt.Errorf("Expo push: %s", pr.Errors[0].Message)
		}
		for i, t := range pr.Data {
			if t.Status == "ok" {
				sent++
			} else if t.Details.Error == "DeviceNotRegistered" && i < len(chunk) {
				dead[chunk[i].To] = true
			} else if t.Message != "" {
				lastErr = fmt.Errorf("Expo push: %s", t.Message)
			}
		}
	}
	return sent, dead, lastErr
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n] + "…"
	}
	return s
}

// pruneDeadTokens removes tokens Expo rejected as unregistered (re-reads file to minimise races).
func pruneDeadTokens(dead map[string]bool) {
	if len(dead) == 0 {
		return
	}
	_, _ = withStateLock(func() (struct{}, error) {
		tokens, err := loadTokens()
		if err != nil {
			return struct{}{}, nil
		}
		if err := saveTokens(removeTokens(tokens, dead)); err != nil {
			logf("не удалось обновить %s: %v", pushPath(), err)
		}
		return struct{}{}, nil
	})
}

func buildMessages(tokens []string, title, body, ruleID string) []pushMessage {
	return buildMessagesL(tokens, nil, func(lang) (string, string) { return title, body }, ruleID)
}

// pushText gives a push's title and body in a language.
type pushText func(lg lang) (title, body string)

// buildMessagesL: one message per token, in that token's language
// (langOf nil = Russian).
func buildMessagesL(tokens []string, langOf func(string) lang, text pushText, ruleID string) []pushMessage {
	host, _ := os.Hostname()
	msgs := make([]pushMessage, 0, len(tokens))
	for _, t := range tokens {
		lg := langRU
		if langOf != nil {
			lg = langOf(t)
		}
		title, body := text(lg)
		msgs = append(msgs, pushMessage{To: t, Title: title, Body: body, Data: pushData{ServerHostname: host, RuleID: ruleID}, Sound: "default"})
	}
	return msgs
}

// alertMessages: one message per phone, in the phone's language; during
// that phone's quiet hours a non-critical alert arrives silently (no
// sound, iOS "passive").
func alertMessages(f pushFile, now time.Time, text pushText, ruleID string, critical bool) []pushMessage {
	msgs := buildMessagesL(f.Tokens, f.lang, text, ruleID)
	if critical {
		return msgs
	}
	for i := range msgs {
		if q, ok := f.Quiet[msgs[i].To]; ok && q.active(now) {
			msgs[i].Sound = ""
			msgs[i].InterruptionLevel = "passive"
		}
	}
	return msgs
}

var rePhoneServerID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// cleanName: one line, at most 60 characters.
func cleanName(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || r == utf8.RuneError {
			return ' '
		}
		return r
	}, s)
	return cutRunes(strings.TrimSpace(s), 60)
}

var reHHMM = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$`)

type pushStatus struct {
	MuteUntil int64       `json:"muteUntil"`
	Quiet     *quietHours `json:"quiet,omitempty"`
	RepeatMin int         `json:"repeatMin"`
	Digest    *digestCfg  `json:"digest,omitempty"`
	Lang      string      `json:"lang,omitempty"`
	// Firebase delivery set up on this server (project id / relay host).
	FCMProject string `json:"fcmProject,omitempty"`
	Relay      string `json:"relay,omitempty"`
}

func cmdPush(sub string, args []string) (any, error) {
	if sub == "channel" {
		// Locks by itself, only around file changes: a test may wait for the network.
		return cmdChannel(args)
	}
	return withStateLock(func() (any, error) { return cmdPushLocked(sub, args) })
}

func cmdPushLocked(sub string, args []string) (any, error) {
	switch sub {
	case "add", "remove":
		if len(args) != 1 {
			return nil, badArgs("%s", usageText("smagent push "+sub+" <ExponentPushToken[...]>"))
		}
		tok := args[0]
		if sub == "add" && !rePushToken.MatchString(tok) {
			return nil, badArgs("%s", T("Некорректный push-токен: ожидается ExponentPushToken[...], fcm:<токен> или apns:<токен>", "Invalid push token: expected ExponentPushToken[...], fcm:<token> or apns:<token>"))
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		tokens, err := loadTokens()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if sub == "add" {
			tokens = addToken(tokens, tok)
		} else {
			tokens = removeTokens(tokens, map[string]bool{tok: true})
		}
		if err := saveTokens(tokens); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), pushPath(), err)
		}
		return empty{}, nil
	case "mute":
		// smagent push mute <seconds>: maintenance mode; 0 ends it.
		if len(args) != 1 {
			return nil, badArgs("%s", usageText(T("smagent push mute <секунды, 0 — выключить>", "smagent push mute <seconds, 0 = off>")))
		}
		sec, err := strconv.ParseInt(args[0], 10, 64)
		if err != nil || sec < 0 || sec > 30*86400 {
			return nil, badArgs("%s", T("Длительность — от 0 до 2592000 секунд", "Duration must be 0 to 2592000 seconds"))
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		f.MuteUntil = 0
		if sec > 0 {
			f.MuteUntil = time.Now().Unix() + sec
		}
		if err := savePush(f); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), pushPath(), err)
		}
		return pushStatus{MuteUntil: f.MuteUntil}, nil
	case "quiet":
		// smagent push quiet <token> <HH:MM-HH:MM|off> [tz]
		if len(args) < 2 || len(args) > 3 {
			return nil, badArgs("%s", usageText(T("smagent push quiet <token> <ЧЧ:ММ-ЧЧ:ММ|off> [часовой пояс]", "smagent push quiet <token> <HH:MM-HH:MM|off> [time zone]")))
		}
		tok := args[0]
		if !rePushToken.MatchString(tok) {
			return nil, badArgs("%s", T("Некорректный push-токен", "Invalid push token"))
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if args[1] == "off" {
			delete(f.Quiet, tok)
		} else {
			m := reHHMM.FindStringSubmatch(args[1])
			if m == nil {
				return nil, badArgs("%s", T("Время в виде 23:00-08:00", "Time as 23:00-08:00"))
			}
			atoi := func(s string) int { n, _ := strconv.Atoi(s); return n }
			q := quietHours{Start: atoi(m[1])*60 + atoi(m[2]), End: atoi(m[3])*60 + atoi(m[4])}
			if len(args) == 3 {
				q.TZ = args[2]
				if _, err := time.LoadLocation(q.TZ); err != nil {
					if off, err := strconv.Atoi(q.TZ); err != nil || off < -14*60 || off > 14*60 {
						return nil, badArgs(T("Неизвестный часовой пояс %q", "Unknown time zone %q"), q.TZ)
					}
				}
			}
			if f.Quiet == nil {
				f.Quiet = map[string]quietHours{}
			}
			f.Quiet[tok] = q
		}
		if err := savePush(f); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), pushPath(), err)
		}
		return empty{}, nil
	case "repeat":
		// smagent push repeat <minutes>: remind while a problem lasts; 0 = off.
		if len(args) != 1 {
			return nil, badArgs("%s", usageText(T("smagent push repeat <минуты, 0 — выключить>", "smagent push repeat <minutes, 0 = off>")))
		}
		n, err := strconv.Atoi(args[0])
		if err != nil || n < 0 || n > 1440 || (n > 0 && n < 5) {
			return nil, badArgs("%s", T("Интервал — 0 или от 5 до 1440 минут", "Interval must be 0 or 5 to 1440 minutes"))
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		f.RepeatMin = n
		if err := savePush(f); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), pushPath(), err)
		}
		return empty{}, nil
	case "digest":
		// smagent push digest <token> off | now | day HH:MM [tz] | week HH:MM <wd> [tz]
		if len(args) < 2 {
			return nil, badArgs("%s", usageText(T("smagent push digest <token> off | now | day ЧЧ:ММ [пояс] | week ЧЧ:ММ <mon..sun> [пояс]", "smagent push digest <token> off | now | day HH:MM [tz] | week HH:MM <mon..sun> [tz]")))
		}
		tok := args[0]
		if !rePushToken.MatchString(tok) {
			return nil, badArgs("%s", T("Некорректный push-токен", "Invalid push token"))
		}
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if args[1] == "now" {
			c, ok := f.Digest[tok]
			if !ok {
				c = digestCfg{Every: "day"}
			}
			cpu := -1.0
			if u, ok := freshCPU(60 * time.Second); ok {
				cpu = u
			}
			lg := cliLang
			if _, ok := f.Lang[tok]; ok {
				lg = f.lang(tok)
			}
			title, body := digestText(c, time.Now(), cpu, len(currentFiringOrEmpty()), lg)
			host, _ := os.Hostname()
			msgs := digestMessage(f, host, tok, title, body)
			sent, _, err := sendPush(msgs)
			title = msgs[0].Title
			if err != nil && sent == 0 {
				return nil, failed(T("Не удалось отправить сводку: %v", "Failed to send the digest: %v"), err)
			}
			return map[string]string{"title": title, "body": body}, nil
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if args[1] == "off" {
			if len(args) != 2 {
				return nil, badArgs("%s", T("Лишние аргументы", "Unexpected arguments"))
			}
			delete(f.Digest, tok)
		} else {
			c, err := parseDigestArgs(args[1:])
			if err != nil {
				return nil, err
			}
			if f.Digest == nil {
				f.Digest = map[string]digestCfg{}
			}
			f.Digest[tok] = c
		}
		if err := savePush(f); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), pushPath(), err)
		}
		return empty{}, nil
	case "lang":
		// smagent push lang <token> <ru|en>: language of this phone's pushes.
		if len(args) != 2 {
			return nil, badArgs("%s", usageText("smagent push lang <token> <ru|en>"))
		}
		tok := args[0]
		if !rePushToken.MatchString(tok) {
			return nil, badArgs("%s", T("Некорректный push-токен", "Invalid push token"))
		}
		if args[1] != "ru" && args[1] != "en" {
			return nil, badArgs("%s", T("Язык: ru или en", "Language: ru or en"))
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if f.Lang == nil {
			f.Lang = map[string]string{}
		}
		f.Lang[tok] = args[1]
		if err := savePush(f); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), pushPath(), err)
		}
		return empty{}, nil
	case "phone":
		// smagent push phone <token> <server id> <base64 name>: how this phone knows the server.
		if len(args) != 3 {
			return nil, badArgs("%s", usageText("smagent push phone <token> <server id> <base64 name>"))
		}
		tok := args[0]
		raw, derr := base64.StdEncoding.DecodeString(args[2])
		name := cleanName(string(raw))
		if !rePushToken.MatchString(tok) || !rePhoneServerID.MatchString(args[1]) || derr != nil || name == "" {
			return nil, badArgs("%s", T("Некорректный токен, id или имя сервера", "Invalid token, server id or name"))
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if f.Phones == nil {
			f.Phones = map[string]phoneInfo{}
		}
		f.Phones[tok] = phoneInfo{ID: args[1], Name: name}
		if err := savePush(f); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), pushPath(), err)
		}
		return empty{}, nil
	case "wake":
		// smagent push wake <token> <minutes|off>: silent pushes that refresh the app's widgets.
		if len(args) != 2 {
			return nil, badArgs("%s", usageText(T("smagent push wake <token> <минуты|off>", "smagent push wake <token> <minutes|off>")))
		}
		tok := args[0]
		if !rePushToken.MatchString(tok) {
			return nil, badArgs("%s", T("Некорректный push-токен", "Invalid push token"))
		}
		every := 0
		if args[1] != "off" {
			n, err := strconv.Atoi(args[1])
			// Apple lets through two or three of these an hour.
			if err != nil || n < 15 || n > 1440 {
				return nil, badArgs("%s", T("Интервал — от 15 до 1440 минут или off", "Interval must be 15 to 1440 minutes, or off"))
			}
			every = n
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if every == 0 {
			delete(f.Wake, tok)
		} else {
			if !slices.Contains(f.Tokens, tok) {
				return nil, failed("%s", T("Этот телефон не получает уведомления с сервера: сначала smagent push add", "This phone gets no notifications from the server: run smagent push add first"))
			}
			if f.Wake == nil {
				f.Wake = map[string]int{}
			}
			f.Wake[tok] = every
		}
		if err := savePush(f); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), pushPath(), err)
		}
		return empty{}, nil
	case "live":
		// smagent push live <token> <on|off>: the numbers for this phone's Live Activity.
		if len(args) != 2 || (args[1] != "on" && args[1] != "off") {
			return nil, badArgs("%s", usageText("smagent push live <token> <on|off>"))
		}
		tok := args[0]
		if !rePushToken.MatchString(tok) {
			return nil, badArgs("%s", T("Некорректный push-токен", "Invalid push token"))
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if args[1] == "off" {
			delete(f.Live, tok)
		} else {
			if !slices.Contains(f.Tokens, tok) || f.Phones[tok].ID == "" {
				return nil, failed("%s", T("Этот телефон не получает уведомления с сервера: сначала smagent push add и push phone", "This phone gets no notifications from the server: run smagent push add and push phone first"))
			}
			if f.Live == nil {
				f.Live = map[string]bool{}
			}
			f.Live[tok] = true
		}
		if err := savePush(f); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), pushPath(), err)
		}
		return empty{}, nil
	case "fcm", "relay":
		return cmdPushTransport(sub, args)
	case "status":
		// smagent push status [token]
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		st := pushStatus{MuteUntil: f.MuteUntil, RepeatMin: f.RepeatMin}
		token := ""
		if len(args) == 1 {
			token = args[0]
		}
		st.FCMProject, st.Relay = transportStatus(token)
		if st.MuteUntil <= time.Now().Unix() {
			st.MuteUntil = 0
		}
		if len(args) == 1 {
			if q, ok := f.Quiet[args[0]]; ok {
				st.Quiet = &q
			}
			if c, ok := f.Digest[args[0]]; ok {
				st.Digest = &c
			}
			st.Lang = f.Lang[args[0]]
		}
		return st, nil
	case "test":
		// smagent push test [token]: to every phone, or only to this one.
		if len(args) > 1 || (len(args) == 1 && !rePushToken.MatchString(args[0])) {
			return nil, badArgs("%s", usageText("smagent push test [token]"))
		}
		f, err := loadPush()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if len(args) == 1 {
			if !slices.Contains(f.Tokens, args[0]) {
				return map[string]int{"sent": 0}, nil
			}
			f.Tokens = args[:1]
		}
		if len(f.Tokens) == 0 {
			return map[string]int{"sent": 0}, nil
		}
		host, _ := os.Hostname()
		msgs := buildMessagesL(f.Tokens, f.lang, func(lg lang) (string, string) {
			return TL(lg, "проверка", "test"), TL(lg, "Уведомления с этого сервера приходят", "Notifications from this server arrive")
		}, "")
		f.address(msgs, host, "🔔", "")
		sent, dead, err := sendPush(msgs)
		if isRoot() {
			pruneDeadTokens(dead)
		}
		if err != nil && sent == 0 {
			return nil, failed(T("Не удалось отправить уведомление: %v", "Failed to send the notification: %v"), err)
		}
		return map[string]int{"sent": sent}, nil
	}
	return nil, badArgs(T("Неизвестная команда push %q", "Unknown push command %q"), sub)
}

// pushRetryWaits: a network blip must not lose an alert for good.
var pushRetryWaits = []time.Duration{0, 2 * time.Second, 5 * time.Second}

// doRetry sends a push request, retrying network errors, HTTP 429 and 5xx.
func doRetry(req *http.Request) (*http.Response, error) {
	var resp *http.Response
	var err error
	for i, w := range pushRetryWaits {
		if w > 0 {
			time.Sleep(w)
		}
		r := req
		if i > 0 && req.GetBody != nil {
			b, e := req.GetBody()
			if e != nil {
				return nil, e
			}
			r = req.Clone(req.Context())
			r.Body = b
		}
		resp, err = httpClient.Do(r)
		if err == nil && resp.StatusCode < 500 && resp.StatusCode != http.StatusTooManyRequests {
			return resp, nil
		}
		if err == nil && i < len(pushRetryWaits)-1 {
			resp.Body.Close()
		}
	}
	return resp, err
}
