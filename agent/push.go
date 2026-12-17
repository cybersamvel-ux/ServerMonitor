package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"time"
)

const expoPushURL = "https://exp.host/--/api/v2/push/send"

type pushFile struct {
	Tokens []string `json:"tokens"`
}

type pushData struct {
	ServerHostname string `json:"serverHostname"`
	RuleID         string `json:"ruleId"`
}

type pushMessage struct {
	To    string   `json:"to"`
	Title string   `json:"title"`
	Body  string   `json:"body"`
	Data  pushData `json:"data"`
	Sound string   `json:"sound"`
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

func loadTokens() ([]string, error) {
	b, err := os.ReadFile(pushPath())
	if errors.Is(err, fs.ErrNotExist) {
		return []string{}, nil
	}
	if err != nil {
		return nil, err
	}
	var f pushFile
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, fmt.Errorf("повреждён %s: %v", pushPath(), err)
	}
	if f.Tokens == nil {
		f.Tokens = []string{}
	}
	return f.Tokens, nil
}

func saveTokens(tokens []string) error {
	if err := ensureConfigDir(); err != nil {
		return err
	}
	if tokens == nil {
		tokens = []string{}
	}
	return writeJSONAtomic(pushPath(), pushFile{Tokens: tokens}, 0o600)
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
func sendPush(msgs []pushMessage) (int, map[string]bool, error) {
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
		resp, err := httpClient.Do(req)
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
			lastErr = fmt.Errorf("Expo push: некорректный ответ: %v", err)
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
	tokens, err := loadTokens()
	if err != nil {
		return
	}
	if err := saveTokens(removeTokens(tokens, dead)); err != nil {
		logf("не удалось обновить %s: %v", pushPath(), err)
	}
}

func buildMessages(tokens []string, title, body, ruleID string) []pushMessage {
	host, _ := os.Hostname()
	msgs := make([]pushMessage, 0, len(tokens))
	for _, t := range tokens {
		msgs = append(msgs, pushMessage{To: t, Title: title, Body: body, Data: pushData{ServerHostname: host, RuleID: ruleID}, Sound: "default"})
	}
	return msgs
}

func cmdPush(sub string, args []string) (any, error) {
	switch sub {
	case "add", "remove":
		if len(args) != 1 {
			return nil, badArgs("Использование: smagent push %s <ExponentPushToken[...]>", sub)
		}
		tok := args[0]
		if sub == "add" && !rePushToken.MatchString(tok) {
			return nil, badArgs("Некорректный push-токен: ожидается ExponentPushToken[...]")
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
			return nil, failed("Не удалось записать %s: %v", pushPath(), err)
		}
		return empty{}, nil
	case "test":
		if len(args) != 0 {
			return nil, badArgs("Лишние аргументы")
		}
		tokens, err := loadTokens()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if len(tokens) == 0 {
			return map[string]int{"sent": 0}, nil
		}
		host, _ := os.Hostname()
		sent, dead, err := sendPush(buildMessages(tokens, "ServerMonitor", "Тестовое уведомление с сервера "+host, ""))
		if isRoot() {
			pruneDeadTokens(dead)
		}
		if err != nil && sent == 0 {
			return nil, failed("Не удалось отправить уведомление: %v", err)
		}
		return map[string]int{"sent": sent}, nil
	}
	return nil, badArgs("Неизвестная команда push %q", sub)
}
