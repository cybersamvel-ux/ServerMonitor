package main

// WordPress security updates (metric wp_updates, target = site folder).
// Every 6 hours, in the background, WP-CLI (as the owner of the site files,
// without loading plugins) lists core, plugin and theme updates. A core minor
// release (x.y.Z) counts as a security update; a plugin or theme counts when
// wpvulnerability.net lists a vulnerability for the installed version.

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const wpCheckEvery = 6 * time.Hour

type wpState struct {
	At       int64
	OK       bool // the check ran
	Issues   []string
	IssuesEn []string
}

var (
	wpMu      sync.Mutex
	wpResults = map[string]wpState{}
	wpRunning = map[string]bool{}
)

var reWpPath = regexp.MustCompile(`^/[A-Za-z0-9._\-/@+ ]{0,250}$`)

func validWpPath(p string) bool {
	return reWpPath.MatchString(p) && !strings.Contains(p, "/../") && !strings.HasSuffix(p, "/..")
}

// wpSnapshot returns the latest results for the rules' sites and starts
// background checks for stale ones.
func wpSnapshot(rules []Rule) map[string]wpState {
	wpMu.Lock()
	defer wpMu.Unlock()
	out := map[string]wpState{}
	now := time.Now().Unix()
	for _, r := range rules {
		if !r.Enabled || r.Metric != "wp_updates" || !validWpPath(r.Target) {
			continue
		}
		st, ok := wpResults[r.Target]
		if ok {
			out[r.Target] = st
		}
		if (!ok || now-st.At > int64(wpCheckEvery/time.Second)) && !wpRunning[r.Target] {
			wpRunning[r.Target] = true
			go func(path string) {
				defer guard("проверка WordPress")
				defer func() {
					wpMu.Lock()
					delete(wpRunning, path)
					wpMu.Unlock()
				}()
				res := checkWordPress(path)
				wpMu.Lock()
				wpResults[path] = res
				wpMu.Unlock()
			}(r.Target)
		}
	}
	return out
}

func wpCLI(path string, args ...string) (string, error) {
	wpb := kubeLookPath("wp")
	if wpb == "" {
		wpb = "/usr/local/bin/wp"
	}
	php := kubeLookPath("php")
	if php == "" || !fileExists(wpb) {
		return "", os.ErrNotExist
	}
	owner := "root"
	cfg := filepath.Join(path, "wp-config.php")
	if !fileExists(cfg) {
		cfg = filepath.Join(filepath.Dir(path), "wp-config.php")
	}
	if out, _, err := runCmd("stat", "-c", "%U", cfg); err == nil && strings.TrimSpace(out) != "" {
		owner = strings.TrimSpace(out)
	}
	base := append([]string{wpb, "--path=" + path, "--skip-plugins", "--skip-themes"}, args...)
	var out string
	var err error
	if owner == "root" || owner == "UNKNOWN" {
		out, _, err = runCmdTimeout(90*time.Second, php, append(base, "--allow-root")...)
	} else {
		out, _, err = runCmdTimeout(90*time.Second, "runuser", append([]string{"-u", owner, "--", "env", "HOME=/tmp", "WP_CLI_CACHE_DIR=/tmp/wp-cli-" + owner, php}, base...)...)
	}
	return out, err
}

type wpUpdate struct {
	Name          string `json:"name"`
	Version       string `json:"version"`
	UpdateVersion string `json:"update_version"`
}

func checkWordPress(path string) wpState {
	st := wpState{At: time.Now().Unix()}
	if !fileExists(filepath.Join(path, "wp-includes", "version.php")) {
		return st
	}
	core, err := wpCLI(path, "core", "check-update", "--format=json")
	if err != nil {
		return st
	}
	cur, _ := wpCLI(path, "core", "version")
	var coreUpd []struct {
		Version string `json:"version"`
		Type    string `json:"update_type"`
	}
	_ = json.Unmarshal([]byte(jsonPart(core, '[')), &coreUpd)
	for _, u := range coreUpd {
		if u.Type == "minor" {
			st.Issues = append(st.Issues, "ядро "+strings.TrimSpace(cur)+" → "+u.Version)
			st.IssuesEn = append(st.IssuesEn, "core "+strings.TrimSpace(cur)+" → "+u.Version)
			break
		}
	}
	for _, kind := range []string{"plugin", "theme"} {
		out, err := wpCLI(path, kind, "list", "--update=available", "--format=json", "--fields=name,version,update_version")
		if err != nil {
			continue
		}
		var list []wpUpdate
		if json.Unmarshal([]byte(jsonPart(out, '[')), &list) != nil {
			continue
		}
		for _, p := range list {
			if vulnerable(kind, p.Name, p.Version) {
				st.Issues = append(st.Issues, p.Name+" "+p.Version+" → "+p.UpdateVersion)
				st.IssuesEn = append(st.IssuesEn, p.Name+" "+p.Version+" → "+p.UpdateVersion)
			}
		}
	}
	st.OK = true
	return st
}

func jsonPart(s string, open byte) string {
	if i := strings.IndexByte(s, open); i >= 0 {
		return s[i:]
	}
	return ""
}

var reWpSlug = regexp.MustCompile(`^[A-Za-z0-9._-]{1,200}$`)

type wpVuln struct {
	Operator *struct {
		MinVersion  *string `json:"min_version"`
		MinOperator *string `json:"min_operator"`
		MaxVersion  *string `json:"max_version"`
		MaxOperator *string `json:"max_operator"`
	} `json:"operator"`
}

// vulnerable asks wpvulnerability.net whether this version has a known hole.
func vulnerable(kind, slug, ver string) bool {
	if !reWpSlug.MatchString(slug) {
		return false
	}
	b, err := httpGet("https://www.wpvulnerability.net/"+kind+"/"+url.PathEscape(slug)+"/", 4<<20)
	if err != nil {
		return false
	}
	var resp struct {
		Data struct {
			Vulnerability []wpVuln `json:"vulnerability"`
		} `json:"data"`
	}
	if json.Unmarshal(b, &resp) != nil {
		return false
	}
	return affects(ver, resp.Data.Vulnerability)
}

func affects(ver string, list []wpVuln) bool {
	for _, v := range list {
		o := v.Operator
		if o == nil {
			continue
		}
		if opOK(ver, o.MinOperator, o.MinVersion) && opOK(ver, o.MaxOperator, o.MaxVersion) {
			return true
		}
	}
	return false
}

func opOK(ver string, op, bound *string) bool {
	if op == nil || bound == nil || *op == "" || *bound == "" {
		return true
	}
	c := compareVersions(ver, *bound)
	switch *op {
	case "lt":
		return c < 0
	case "le":
		return c <= 0
	case "gt":
		return c > 0
	case "ge":
		return c >= 0
	case "eq":
		return c == 0
	}
	return true
}

func compareVersions(a, b string) int {
	split := func(s string) []int {
		var out []int
		for _, p := range strings.FieldsFunc(s, func(r rune) bool { return r == '.' || r == '-' }) {
			n, _ := strconv.Atoi(strings.TrimLeftFunc(p, func(r rune) bool { return r < '0' || r > '9' }))
			out = append(out, n)
		}
		return out
	}
	pa, pb := split(a), split(b)
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var x, y int
		if i < len(pa) {
			x = pa[i]
		}
		if i < len(pb) {
			y = pb[i]
		}
		if x != y {
			if x < y {
				return -1
			}
			return 1
		}
	}
	return 0
}

func wpResult(r Rule, s Snapshot) evalResult {
	st, ok := s.WordPress[r.Target]
	if !ok || !st.OK {
		return evalResult{}
	}
	bad := len(st.Issues) > 0
	return evalResult{Known: true, Cond: bad, Value: float64(len(st.Issues)),
		Detail: strings.Join(st.Issues, ", "), DetailEn: strings.Join(st.IssuesEn, ", ")}
}

func wpMessage(r Rule, state string, res evalResult, lg lang) string {
	site := r.Name
	if site == "" {
		site = r.Target
	}
	if state == "firing" {
		return TL(lg, "WordPress «", "WordPress “") + site + TL(lg, "»: обновления безопасности — ", "”: security updates — ") + res.detail(lg)
	}
	return TL(lg, "WordPress «", "WordPress “") + site + TL(lg, "»: обновления безопасности установлены", "”: security updates installed")
}
