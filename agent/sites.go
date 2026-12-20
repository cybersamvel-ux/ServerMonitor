package main

// Website checks: the daemon fetches each configured URL once a minute
// (in the background, so the alert loop isn't held up), keeps 24 h of
// results, and the "site_down" rule alerts when one stops answering.

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

type Site struct {
	ID      string `json:"id"`
	URL     string `json:"url"`
	Keyword string `json:"keyword,omitempty"`
}

type sitesFile struct {
	Sites []Site `json:"sites"`
}

type siteResult struct {
	OK        bool   `json:"ok"`
	Status    int    `json:"status,omitempty"`
	Ms        int    `json:"ms"`
	Error     string `json:"error,omitempty"`
	ErrorEn   string `json:"errorEn,omitempty"` // English Error (agent 0.3.2+)
	CheckedAt int64  `json:"checkedAt"`         // ms
	// Since when the site is in its current state (ms).
	Since int64 `json:"since"`
	// Response times of the last 24 h, one per check; -1 = failed.
	History []int `json:"history,omitempty"`
}

type sitesState struct {
	Results map[string]siteResult `json:"results"`
}

const (
	siteEvery      = 60 * time.Second
	siteTimeout    = 10 * time.Second
	siteHistoryMax = 1440
	maxSites       = 50
)

func sitesPath() string      { return filepath.Join(configDir, "sites.json") }
func sitesStatePath() string { return filepath.Join(stateDir, "sites.json") }

var reSiteID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func loadSites() ([]Site, error) {
	b, err := os.ReadFile(sitesPath())
	if errors.Is(err, fs.ErrNotExist) {
		return []Site{}, nil
	}
	if err != nil {
		return nil, err
	}
	var f sitesFile
	if err := json.Unmarshal(b, &f); err != nil {
		return nil, fmt.Errorf(T("повреждён %s: %v", "%s is corrupted: %v"), sitesPath(), err)
	}
	if f.Sites == nil {
		f.Sites = []Site{}
	}
	return f.Sites, nil
}

func loadSitesState() sitesState {
	st := sitesState{Results: map[string]siteResult{}}
	if b, err := os.ReadFile(sitesStatePath()); err == nil {
		_ = json.Unmarshal(b, &st)
	}
	if st.Results == nil {
		st.Results = map[string]siteResult{}
	}
	return st
}

func validateSites(sites []Site) error {
	if len(sites) > maxSites {
		return badArgs(T("Слишком много сайтов (максимум %d)", "Too many sites (maximum %d)"), maxSites)
	}
	ids := map[string]bool{}
	for i, s := range sites {
		where := fmt.Sprintf(T("Сайт #%d", "Site #%d"), i+1)
		if !reSiteID.MatchString(s.ID) || ids[s.ID] {
			return badArgs(T("%s: некорректный или повторяющийся id", "%s: invalid or duplicate id"), where)
		}
		ids[s.ID] = true
		if err := validSiteURL(s.URL); err != nil {
			return badArgs("%s: %v", where, err)
		}
		if len([]rune(s.Keyword)) > 200 {
			return badArgs(T("%s: слово для поиска длиннее 200 символов", "%s: search keyword is longer than 200 characters"), where)
		}
	}
	return nil
}

func validSiteURL(raw string) error {
	if len(raw) > 2048 {
		return errors.New(T("слишком длинный адрес", "address is too long"))
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New(T("адрес должен начинаться с http:// или https://", "address must start with http:// or https://"))
	}
	return nil
}

// siteName is what alerts call a site: host and path, without the scheme.
func siteName(s Site) string {
	u, err := url.Parse(s.URL)
	if err != nil {
		return s.URL
	}
	name := u.Host + strings.TrimSuffix(u.EscapedPath(), "/")
	if len(name) > 80 {
		name = name[:80]
	}
	return name
}

// ---------- checking ----------

// errTooManyRedirects is matched by describeFetchError.
const errTooManyRedirects = "too many redirects"

var siteClient = &http.Client{
	Timeout: siteTimeout,
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New(errTooManyRedirects)
		}
		return nil
	},
	Transport: &http.Transport{
		Proxy:               nil,
		DialContext:         (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		TLSHandshakeTimeout: 5 * time.Second,
		DisableKeepAlives:   true,
		TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
	},
}

// checkOnce fetches the URL; ok when the status is below 400 and the
// keyword (if any) is on the page.
func checkOnce(s Site) siteResult {
	start := time.Now()
	res := siteResult{CheckedAt: start.UnixMilli()}
	ctx, cancel := context.WithTimeout(context.Background(), siteTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL, nil)
	if err != nil {
		res.Error, res.ErrorEn = "некорректный адрес", "invalid address"
		return res
	}
	req.Header.Set("User-Agent", "smagent/"+version+" (servermetric site check)")
	resp, err := siteClient.Do(req)
	if err != nil {
		res.Ms = int(time.Since(start).Milliseconds())
		res.Error, res.ErrorEn = describeFetchError(err, langRU), describeFetchError(err, langEN)
		return res
	}
	defer resp.Body.Close()
	res.Status = resp.StatusCode
	var body []byte
	if s.Keyword != "" {
		body, _ = io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	} else {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 2<<20))
	}
	res.Ms = int(time.Since(start).Milliseconds())
	switch {
	case resp.StatusCode >= 400:
		res.Error = fmt.Sprintf("HTTP %d", resp.StatusCode)
		res.ErrorEn = res.Error
	case s.Keyword != "" && !strings.Contains(strings.ToLower(string(body)), strings.ToLower(s.Keyword)):
		res.Error = fmt.Sprintf("на странице нет «%s»", s.Keyword)
		res.ErrorEn = fmt.Sprintf("“%s” is not on the page", s.Keyword)
	default:
		res.OK = true
	}
	return res
}

func describeFetchError(err error, lg lang) string {
	t := func(ru, en string) string { return TL(lg, ru, en) }
	var dnsErr *net.DNSError
	var certErr *tls.CertificateVerificationError
	var unknownAuth x509.UnknownAuthorityError
	var hostErr x509.HostnameError
	var invalid x509.CertificateInvalidError
	var netErr net.Error
	low := strings.ToLower(err.Error())
	switch {
	case errors.As(err, &dnsErr):
		return t("домен не найден", "domain not found")
	case errors.As(err, &invalid) && invalid.Reason == x509.Expired:
		return t("сертификат истёк", "certificate expired")
	case errors.As(err, &hostErr):
		return t("сертификат выдан на другой домен", "certificate is for another domain")
	case errors.As(err, &unknownAuth), errors.As(err, &certErr), errors.As(err, &invalid):
		return t("ошибка сертификата", "certificate error")
	case errors.Is(err, syscall.ECONNREFUSED), strings.Contains(low, "connection refused"), strings.Contains(low, "actively refused"):
		return t("соединение отклонено", "connection refused")
	case strings.Contains(low, errTooManyRedirects):
		return t("слишком много перенаправлений", "too many redirects")
	case errors.As(err, &netErr) && netErr.Timeout():
		return fmt.Sprintf(t("нет ответа за %d с", "no response in %d s"), int(siteTimeout.Seconds()))
	case strings.Contains(low, "connection reset"):
		return t("соединение сброшено", "connection reset")
	case strings.Contains(low, "no route") || strings.Contains(low, "unreachable"):
		return t("сервер недоступен", "server unreachable")
	}
	return t("ошибка соединения", "connection error")
}

// checkSite retries a failure once after a pause, so a single dropped
// packet doesn't count as an outage.
func checkSite(s Site) siteResult {
	r := checkOnce(s)
	if !r.OK {
		time.Sleep(siteRetryDelay)
		r = checkOnce(s)
	}
	return r
}

var siteRetryDelay = 3 * time.Second

// mergeResult carries over history and the since-time.
func mergeResult(prev siteResult, had bool, r siteResult) siteResult {
	r.Since = r.CheckedAt
	if had && prev.OK == r.OK {
		r.Since = prev.Since
	}
	v := r.Ms
	if !r.OK {
		v = -1
	}
	r.History = append(prev.History, v)
	if len(r.History) > siteHistoryMax {
		r.History = r.History[len(r.History)-siteHistoryMax:]
	}
	return r
}

func checkAll(sites []Site) map[string]siteResult {
	out := make(map[string]siteResult, len(sites))
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)
	for _, s := range sites {
		wg.Add(1)
		go func(s Site) {
			defer wg.Done()
			defer guard("проверка сайта")
			sem <- struct{}{}
			r := checkSite(s)
			<-sem
			mu.Lock()
			out[s.ID] = r
			mu.Unlock()
		}(s)
	}
	wg.Wait()
	return out
}

// ---------- daemon side ----------

var siteRunner struct {
	sync.Mutex
	running   bool
	last      time.Time
	configMod time.Time
}

// sitesTick starts a background round of checks when one is due (every
// minute, or right away after the site list changed).
func sitesTick(now time.Time) {
	var mod time.Time
	if st, err := os.Stat(sitesPath()); err == nil {
		mod = st.ModTime()
	} else {
		return // no sites configured
	}
	siteRunner.Lock()
	due := !siteRunner.running && (now.Sub(siteRunner.last) >= siteEvery || !mod.Equal(siteRunner.configMod))
	if due {
		siteRunner.running = true
		siteRunner.last = now
		siteRunner.configMod = mod
	}
	siteRunner.Unlock()
	if !due {
		return
	}
	go func() {
		defer guard("проверка сайтов")
		defer func() {
			siteRunner.Lock()
			siteRunner.running = false
			siteRunner.Unlock()
		}()
		runSiteRound()
	}()
}

func runSiteRound() {
	sites, err := loadSites()
	if err != nil {
		logf("чтение сайтов: %v", err)
		return
	}
	results := checkAll(sites)
	st := loadSitesState()
	next := sitesState{Results: map[string]siteResult{}}
	for _, s := range sites { // drops results of removed sites
		prev, had := st.Results[s.ID]
		if r, ok := results[s.ID]; ok {
			next.Results[s.ID] = mergeResult(prev, had, r)
		}
	}
	if err := ensureStateDir(); err == nil {
		if err := writeJSONAtomic(sitesStatePath(), next, 0o644); err != nil {
			logf("запись %s: %v", sitesStatePath(), err)
		}
	}
}

// sitesSnapshot: the latest result per site name, for the site_down rule, and the
// names of all sites still in the list. Results older than 5 minutes (daemon stopped
// checking) don't count. Both nil: the list can't be read.
func sitesSnapshot(now time.Time) (map[string]siteResult, map[string]bool) {
	sites, err := loadSites()
	if err != nil {
		return nil, nil
	}
	st := loadSitesState()
	out := map[string]siteResult{}
	watched := map[string]bool{}
	for _, s := range sites {
		watched[siteName(s)] = true
		r, ok := st.Results[s.ID]
		if !ok || now.UnixMilli()-r.CheckedAt > 5*60*1000 {
			continue
		}
		out[siteName(s)] = r
	}
	return out, watched
}

// ---------- commands ----------

type siteView struct {
	Site
	Name   string      `json:"name"`
	Result *siteResult `json:"result,omitempty"`
}

func cmdSites(sub string, args []string) (any, error) {
	switch sub {
	case "list":
		sites, err := loadSites()
		if err != nil {
			return nil, permErr(err, sitesPath())
		}
		st := loadSitesState()
		out := make([]siteView, 0, len(sites))
		for _, s := range sites {
			v := siteView{Site: s, Name: siteName(s)}
			if r, ok := st.Results[s.ID]; ok {
				r = r.localized()
				v.Result = &r
			}
			out = append(out, v)
		}
		return struct {
			Sites []siteView `json:"sites"`
		}{out}, nil
	case "set":
		if len(args) != 1 {
			return nil, badArgs("%s", usageText("smagent sites set <base64(JSON)>"))
		}
		var f sitesFile
		if err := decodeB64JSON(args[0], &f); err != nil {
			return nil, err
		}
		if f.Sites == nil {
			return nil, badArgs("%s", T("В JSON нет поля sites", "The JSON has no sites field"))
		}
		if err := validateSites(f.Sites); err != nil {
			return nil, err
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if err := ensureConfigDir(); err != nil {
			return nil, failed(T("Не удалось создать %s: %v", "Failed to create %s: %v"), configDir, err)
		}
		if err := writeJSONAtomic(sitesPath(), f, 0o600); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), sitesPath(), err)
		}
		return empty{}, nil
	case "check":
		// smagent sites check <base64({url, keyword})>: one check now, nothing saved.
		if len(args) != 1 {
			return nil, badArgs("%s", usageText("smagent sites check <base64(JSON)>"))
		}
		var s Site
		if err := decodeB64JSON(args[0], &s); err != nil {
			return nil, err
		}
		if err := validSiteURL(s.URL); err != nil {
			return nil, badArgs("%v", err)
		}
		r := checkOnce(s)
		return r.localized(), nil
	}
	return nil, badArgs(T("Неизвестная команда sites %q", "Unknown sites command %q"), sub)
}

// localized puts the English error into Error for an English CLI.
func (r siteResult) localized() siteResult {
	if cliLang == langEN && r.ErrorEn != "" {
		r.Error = r.ErrorEn
	}
	return r
}

func decodeB64JSON(arg string, v any) error {
	arg = strings.TrimSpace(arg)
	var raw []byte
	var err error
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if raw, err = enc.DecodeString(arg); err == nil {
			break
		}
	}
	if err != nil {
		return badArgs("%s", T("Аргумент должен быть base64(JSON)", "The argument must be base64(JSON)"))
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return badArgs(T("Некорректный JSON: %v", "Invalid JSON: %v"), err)
	}
	return nil
}
