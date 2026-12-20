package main

// Firebase Cloud Messaging for phones that registered an "fcm:<token>"
// instead of an Expo push token. Two ways to deliver:
//
//   - relay: the user's own backend (`smagent push relay <url> <secret>`)
//     takes the messages and talks to Firebase itself; the agent never holds
//     Firebase credentials;
//   - direct: a Firebase service-account key on this server
//     (`smagent push fcm <base64 key>`), FCM HTTP v1.
//
// The relay wins when both are set. Raw iPhone tokens ("apns:<token>") go only
// through the relay: it holds the Apple key, Firebase can't take them.

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const fcmPrefix = "fcm:"

func isFCMToken(t string) bool { return strings.HasPrefix(t, fcmPrefix) }

const apnsPrefix = "apns:"

func isAPNsToken(t string) bool { return strings.HasPrefix(t, apnsPrefix) }

type serviceAccount struct {
	Type        string `json:"type"`
	ProjectID   string `json:"project_id"`
	ClientEmail string `json:"client_email"`
	PrivateKey  string `json:"private_key"`
	TokenURI    string `json:"token_uri"`
}

type relayCfg struct {
	URL    string `json:"url"`
	Secret string `json:"secret"`
}

type transportFile struct {
	FCM   *serviceAccount `json:"fcm,omitempty"`
	Relay *relayCfg       `json:"relay,omitempty"`
	// Phones with a relay of their own (token → relay): one server can be in the
	// apps of people with different accounts, and each relay serves one account.
	Phones map[string]relayCfg `json:"phones,omitempty"`
}

// relayFor: the relay that reaches this phone, nil = none.
func (t transportFile) relayFor(token string) *relayCfg {
	if r, ok := t.Phones[token]; ok {
		return &r
	}
	return t.Relay
}

// pruneRelays forgets the relays of phones that are no longer here.
func pruneRelays(tokens []string) {
	t, err := loadTransport()
	if err != nil || len(t.Phones) == 0 {
		return
	}
	n := len(t.Phones)
	for tok := range t.Phones {
		if !slices.Contains(tokens, tok) {
			delete(t.Phones, tok)
		}
	}
	if len(t.Phones) != n {
		if err := saveTransport(t); err != nil {
			logf("запись %s: %v", transportPath(), err)
		}
	}
}

// byRoute splits messages by the service that delivers them: one that is down
// or refuses doesn't hold up the others.
func byRoute(msgs []pushMessage) [][]pushMessage {
	t, _ := loadTransport()
	var out [][]pushMessage
	index := map[relayCfg]int{}
	for _, m := range msgs {
		key := relayCfg{URL: "expo"}
		if isFCMToken(m.To) || isAPNsToken(m.To) {
			key = relayCfg{URL: "fcm"}
			if r := t.relayFor(m.To); r != nil {
				key = *r
			}
		}
		i, ok := index[key]
		if !ok {
			i = len(out)
			index[key] = i
			out = append(out, nil)
		}
		out[i] = append(out[i], m)
	}
	return out
}

// sendEach sends by route; failed = the messages to try again later.
func sendEach(msgs []pushMessage) (failed []pushMessage, dead map[string]bool) {
	dead = map[string]bool{}
	for _, group := range byRoute(msgs) {
		sent, d, err := sendPush(group)
		for t := range d {
			dead[t] = true
		}
		if err != nil {
			logf("отправка push: %v", err)
			if sent == 0 {
				failed = append(failed, group...)
			}
		}
	}
	return failed, dead
}

func transportPath() string { return filepath.Join(configDir, "push-transport.json") }

func loadTransport() (transportFile, error) {
	var t transportFile
	b, err := os.ReadFile(transportPath())
	if errors.Is(err, fs.ErrNotExist) {
		return t, nil
	}
	if err != nil {
		return t, err
	}
	if err := json.Unmarshal(b, &t); err != nil {
		return t, fmt.Errorf(T("повреждён %s: %v", "%s is corrupted: %v"), transportPath(), err)
	}
	return t, nil
}

func saveTransport(t transportFile) error {
	if err := ensureConfigDir(); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(t, "", "  ")
	tmp := transportPath() + ".tmp"
	// Holds a private key or a secret: owner-only.
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, transportPath())
}

// fcmTokenURL / fcmSendURL are variables so tests can point them at httptest.
var (
	fcmTokenURL = "https://oauth2.googleapis.com/token"
	fcmSendURL  = "https://fcm.googleapis.com/v1/projects/%s/messages:send"
)

func parseServiceAccount(raw []byte) (*serviceAccount, error) {
	var sa serviceAccount
	if err := json.Unmarshal(raw, &sa); err != nil {
		return nil, badArgs(T("Ключ Firebase: не JSON (%v)", "Firebase key: not JSON (%v)"), err)
	}
	if sa.Type != "service_account" || sa.ProjectID == "" || sa.ClientEmail == "" {
		return nil, badArgs("%s", T(
			"Нужен ключ сервисного аккаунта Firebase (JSON из «Настройки проекта → Сервисные аккаунты»)",
			"A Firebase service-account key is required (JSON from Project settings → Service accounts)"))
	}
	if _, err := parseRSAKey(sa.PrivateKey); err != nil {
		return nil, badArgs(T("Ключ Firebase: %v", "Firebase key: %v"), err)
	}
	// The key is only ever sent to Google's own token endpoint.
	sa.TokenURI = ""
	return &sa, nil
}

func parseRSAKey(p string) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(p))
	if block == nil {
		return nil, errors.New(T("нет закрытого ключа PEM", "no PEM private key"))
	}
	if k, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		if rk, ok := k.(*rsa.PrivateKey); ok {
			return rk, nil
		}
		return nil, errors.New(T("ключ не RSA", "not an RSA key"))
	}
	return x509.ParsePKCS1PrivateKey(block.Bytes)
}

func b64url(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// signJWT builds the service account's assertion for the OAuth token exchange.
func signJWT(sa *serviceAccount, now time.Time) (string, error) {
	key, err := parseRSAKey(sa.PrivateKey)
	if err != nil {
		return "", err
	}
	head, _ := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT"})
	claims, _ := json.Marshal(map[string]any{
		"iss":   sa.ClientEmail,
		"scope": "https://www.googleapis.com/auth/firebase.messaging",
		"aud":   fcmTokenURL,
		"iat":   now.Unix(),
		"exp":   now.Add(time.Hour).Unix(),
	})
	unsigned := b64url(head) + "." + b64url(claims)
	sum := sha256.Sum256([]byte(unsigned))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		return "", err
	}
	return unsigned + "." + b64url(sig), nil
}

var fcmAuth struct {
	sync.Mutex
	email  string
	token  string
	expiry time.Time
}

func fcmAccessToken(sa *serviceAccount) (string, error) {
	fcmAuth.Lock()
	defer fcmAuth.Unlock()
	if fcmAuth.email == sa.ClientEmail && time.Until(fcmAuth.expiry) > 2*time.Minute {
		return fcmAuth.token, nil
	}
	jwt, err := signJWT(sa, time.Now())
	if err != nil {
		return "", err
	}
	form := url.Values{
		"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"},
		"assertion":  {jwt},
	}
	resp, err := httpClient.PostForm(fcmTokenURL, form)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return "", fmt.Errorf("Firebase auth: HTTP %d: %s", resp.StatusCode, truncate(string(raw), 300))
	}
	var tr struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.Unmarshal(raw, &tr); err != nil || tr.AccessToken == "" {
		return "", fmt.Errorf("Firebase auth: %s", truncate(string(raw), 300))
	}
	fcmAuth.email, fcmAuth.token = sa.ClientEmail, tr.AccessToken
	fcmAuth.expiry = time.Now().Add(time.Duration(tr.ExpiresIn) * time.Second)
	return tr.AccessToken, nil
}

// fcmMessage maps our push onto FCM HTTP v1: a visible notification on both
// platforms, the same data the app reads from Expo pushes, the iOS category
// for action buttons, and sound only when the push should make one.
func fcmMessage(m pushMessage) map[string]any {
	if m.Data.Wake {
		// Data only: the app wakes, nothing is shown.
		return map[string]any{"message": map[string]any{
			"token":   strings.TrimPrefix(m.To, fcmPrefix),
			"data":    map[string]string{"wake": "1", "serverId": m.Data.ServerID},
			"android": map[string]any{"priority": "NORMAL", "ttl": fmt.Sprintf("%ds", m.TTL)},
			"apns": map[string]any{
				"headers": map[string]string{
					"apns-push-type":  "background",
					"apns-priority":   "5",
					"apns-expiration": strconv.FormatInt(time.Now().Unix()+int64(m.TTL), 10),
				},
				"payload": map[string]any{"aps": map[string]any{"content-available": 1}},
			},
		}}
	}
	data := map[string]string{"serverHostname": m.Data.ServerHostname, "ruleId": m.Data.RuleID}
	if m.Data.Metric != "" {
		data["metric"] = m.Data.Metric
	}
	if m.Data.Target != "" {
		data["target"] = m.Data.Target
	}
	if m.Data.ServerID != "" {
		data["serverId"] = m.Data.ServerID
	}
	if m.Data.State != "" {
		data["state"], data["ts"] = m.Data.State, strconv.FormatInt(m.Data.TS, 10)
	}
	aps := map[string]any{}
	if m.Sound != "" {
		aps["sound"] = m.Sound
	}
	if m.CategoryID != "" {
		aps["category"] = m.CategoryID
	}
	if m.InterruptionLevel != "" {
		aps["interruption-level"] = m.InterruptionLevel
	}
	channel := m.ChannelID
	if channel == "" {
		channel = "alerts"
	}
	androidNote := map[string]any{"channel_id": channel}
	if m.Sound != "" {
		androidNote["sound"] = "default"
	}
	prio := "10"
	if m.InterruptionLevel == "passive" {
		prio = "5"
	}
	return map[string]any{"message": map[string]any{
		"token":        strings.TrimPrefix(m.To, fcmPrefix),
		"notification": map[string]string{"title": m.Title, "body": m.Body},
		"data":         data,
		"android":      map[string]any{"priority": "HIGH", "notification": androidNote},
		"apns": map[string]any{
			"headers": map[string]string{"apns-priority": prio},
			"payload": map[string]any{"aps": aps},
		},
	}}
}

func sendFCMDirect(sa *serviceAccount, msgs []pushMessage) (int, map[string]bool, error) {
	dead := map[string]bool{}
	token, err := fcmAccessToken(sa)
	if err != nil {
		return 0, dead, err
	}
	sent := 0
	var lastErr error
	for _, m := range msgs {
		body, _ := json.Marshal(fcmMessage(m))
		req, err := http.NewRequest(http.MethodPost, fmt.Sprintf(fcmSendURL, url.PathEscape(sa.ProjectID)), bytes.NewReader(body))
		if err != nil {
			return sent, dead, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := doRetry(req)
		if err != nil {
			lastErr = err
			continue
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		if resp.StatusCode/100 == 2 {
			sent++
			continue
		}
		// UNREGISTERED (404) and a malformed token (400 INVALID_ARGUMENT on the token) are permanent.
		if resp.StatusCode == http.StatusNotFound || strings.Contains(string(raw), "UNREGISTERED") {
			dead[m.To] = true
			continue
		}
		lastErr = fmt.Errorf("FCM: HTTP %d: %s", resp.StatusCode, truncate(string(raw), 300))
	}
	return sent, dead, lastErr
}

// sendRelay posts the messages to the user's own backend:
//
//	POST <url>  Authorization: Bearer <secret>
//	{"messages":[{to:"fcm:…", title, body, data, sound, interruptionLevel, categoryId}]}
//	→ 2xx {"sent": n, "dead": ["fcm:…"]}
func sendRelay(r *relayCfg, msgs []pushMessage) (int, map[string]bool, error) {
	dead := map[string]bool{}
	body, _ := json.Marshal(map[string]any{"messages": msgs})
	req, err := http.NewRequest(http.MethodPost, r.URL, bytes.NewReader(body))
	if err != nil {
		return 0, dead, err
	}
	req.Header.Set("Authorization", "Bearer "+r.Secret)
	req.Header.Set("Content-Type", "application/json")
	resp, err := doRetry(req)
	if err != nil {
		return 0, dead, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode/100 != 2 {
		return 0, dead, fmt.Errorf("push relay: HTTP %d: %s", resp.StatusCode, truncate(string(raw), 300))
	}
	var out struct {
		Sent int      `json:"sent"`
		Dead []string `json:"dead"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return 0, dead, fmt.Errorf(T("push relay: некорректный ответ: %v", "push relay: invalid response: %v"), err)
	}
	// Only phones this relay was sent to: one relay can't drop another's phones.
	sent := map[string]bool{}
	for _, m := range msgs {
		sent[m.To] = true
	}
	for _, t := range out.Dead {
		if sent[t] {
			dead[t] = true
		}
	}
	return out.Sent, dead, nil
}

// sendFCM delivers "fcm:" and "apns:" tokens: all of them through the relay,
// or only the Firebase ones with a key on this server.
func sendFCM(msgs []pushMessage) (int, map[string]bool, error) {
	t, err := loadTransport()
	if err != nil {
		return 0, map[string]bool{}, err
	}
	// Phones with their own relay first, each relay gets only its phones.
	own := map[relayCfg][]pushMessage{}
	var rest []pushMessage
	for _, m := range msgs {
		if r, ok := t.Phones[m.To]; ok {
			own[r] = append(own[r], m)
		} else {
			rest = append(rest, m)
		}
	}
	if len(own) == 0 {
		return sendShared(t, msgs)
	}
	sent, dead := 0, map[string]bool{}
	var lastErr error
	add := func(n int, d map[string]bool, err error) {
		sent += n
		for tok := range d {
			dead[tok] = true
		}
		if err != nil {
			lastErr = err
		}
	}
	for r, list := range own {
		add(sendRelay(&r, list))
	}
	if len(rest) > 0 {
		add(sendShared(t, rest))
	}
	return sent, dead, lastErr
}

// sendShared: phones without a relay of their own.
func sendShared(t transportFile, msgs []pushMessage) (int, map[string]bool, error) {
	switch {
	case t.Relay != nil:
		return sendRelay(t.Relay, msgs)
	case t.FCM != nil:
		var fcm []pushMessage
		for _, m := range msgs {
			if isFCMToken(m.To) {
				fcm = append(fcm, m)
			}
		}
		sent, dead := 0, map[string]bool{}
		var err error
		if len(fcm) > 0 {
			sent, dead, err = sendFCMDirect(t.FCM, fcm)
		}
		if err == nil && len(fcm) < len(msgs) {
			err = errors.New(T(
				"Для push на iPhone нужен relay: smagent push relay <url> <секрет>",
				"iPhone pushes need a relay: smagent push relay <url> <secret>"))
		}
		return sent, dead, err
	}
	return 0, map[string]bool{}, errors.New(T(
		"Firebase не настроен на сервере: smagent push fcm <ключ> или push relay <url> <секрет>",
		"Firebase isn't set up on the server: smagent push fcm <key> or push relay <url> <secret>"))
}

// cmdPushTransport: `push fcm <base64 key>|off`, `push relay <https url> <secret> [token]`,
// `push relay off [token]`. With a token it is the relay of that phone only.
func cmdPushTransport(sub string, args []string) (any, error) {
	phone := ""
	if n := len(args); sub == "relay" && n > 1 && (n == 3 || args[0] == "off") {
		phone, args = args[n-1], args[:n-1]
		if !rePushToken.MatchString(phone) {
			return nil, badArgs("%s", T("Некорректный push-токен", "Invalid push token"))
		}
	}
	off := len(args) == 1 && args[0] == "off"
	if sub == "fcm" && !off && len(args) != 1 {
		return nil, badArgs("%s", usageText("smagent push fcm <base64(service-account.json)>|off"))
	}
	if sub == "relay" && !off && len(args) != 2 {
		return nil, badArgs("%s", usageText("smagent push relay <https://…> <secret> [token] | off [token]"))
	}
	// "-": the key or the secret is on stdin. In arguments it would stay in the sudo
	// log and show in ps to every user of the server.
	if !off {
		if i := map[string]int{"fcm": 0, "relay": 1}[sub]; args[i] == "-" {
			v, err := stdinLine(os.Stdin)
			if err != nil {
				return nil, err
			}
			args = slices.Clone(args)
			args[i] = v
		}
	}
	var sa *serviceAccount
	var rc *relayCfg
	if !off && sub == "fcm" {
		raw, err := base64.StdEncoding.DecodeString(args[0])
		if err != nil {
			return nil, badArgs("%s", T("Ключ Firebase: ожидается base64", "Firebase key: base64 expected"))
		}
		if sa, err = parseServiceAccount(raw); err != nil {
			return nil, err
		}
	}
	if !off && sub == "relay" {
		u, err := url.Parse(args[0])
		if err != nil || u.Scheme != "https" || u.Host == "" {
			return nil, badArgs("%s", T("Адрес relay: нужен https://…", "Relay address: https://… required"))
		}
		if len(args[1]) < 16 {
			return nil, badArgs("%s", T("Секрет relay — не короче 16 символов", "Relay secret: at least 16 characters"))
		}
		rc = &relayCfg{URL: u.String(), Secret: args[1]}
	}
	if err := requireRoot(); err != nil {
		return nil, err
	}
	t, err := loadTransport()
	if err != nil {
		return nil, permErr(err, transportPath())
	}
	switch {
	case sub == "fcm":
		t.FCM = sa
	case phone == "":
		t.Relay = rc
	case off:
		delete(t.Phones, phone)
	default:
		tokens, err := loadTokens()
		if err != nil {
			return nil, permErr(err, pushPath())
		}
		if !slices.Contains(tokens, phone) {
			return nil, failed("%s", T("Сначала добавьте телефон: smagent push add", "Add the phone first: smagent push add"))
		}
		if t.Phones == nil {
			t.Phones = map[string]relayCfg{}
		}
		t.Phones[phone] = *rc
	}
	if err := saveTransport(t); err != nil {
		return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), transportPath(), err)
	}
	return empty{}, nil
}

// transportStatus: what `push status` reports (never the key or the secret).
func transportStatus(token string) (fcmProject, relayHost string) {
	t, err := loadTransport()
	if err != nil {
		return "", ""
	}
	if t.FCM != nil {
		fcmProject = t.FCM.ProjectID
	}
	if r := t.relayFor(token); r != nil {
		if u, err := url.Parse(r.URL); err == nil {
			relayHost = u.Host
		}
	}
	return
}
