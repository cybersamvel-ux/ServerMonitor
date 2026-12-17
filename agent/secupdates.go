package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// Security updates left uninstalled: the daemon looks at the package
// manager's pending list every few hours (it never refreshes the lists or
// installs anything itself), remembers when each security update was first
// seen, and fires "security_updates" when the oldest is older than N days.

const (
	secUpdatesEvery = 6 * time.Hour
	secDayMs        = int64(86400 * 1000)
)

type secUpdatesState struct {
	// Package → first time it was seen pending (unix sec).
	FirstSeen map[string]int64 `json:"firstSeen"`
	Firing    bool             `json:"firing"`
	Checked   int64            `json:"checked"`
}

func secUpdatesStatePath() string { return filepath.Join(stateDir, "security-updates.json") }

var secRunner struct{ last time.Time }

// pendingSecurity lists packages with a pending security update; ok=false
// when there's no supported package manager.
var pendingSecurity = func() (pkgs []string, ok bool, err error) {
	if _, e := exec.LookPath("apt"); e == nil {
		out, _, err := runCmdTimeout(2*time.Minute, "apt", "list", "--upgradable")
		if err != nil && out == "" {
			return nil, true, err
		}
		return parseAptSecurity(out), true, nil
	}
	if _, e := exec.LookPath("dnf"); e == nil {
		out, _, err := runCmdTimeout(3*time.Minute, "dnf", "-q", "-C", "updateinfo", "list", "--security")
		if err != nil && out == "" {
			return nil, true, err
		}
		return parseDnfSecurity(out), true, nil
	}
	if _, e := exec.LookPath("yum"); e == nil {
		out, _, err := runCmdTimeout(3*time.Minute, "yum", "-q", "-C", "updateinfo", "list", "security")
		if err != nil && out == "" {
			return nil, true, err
		}
		return parseDnfSecurity(out), true, nil
	}
	if _, e := exec.LookPath("zypper"); e == nil {
		out, _, err := runCmdTimeout(3*time.Minute, "zypper", "--non-interactive", "--no-refresh", "list-patches", "--category", "security")
		if err != nil && out == "" {
			return nil, true, err
		}
		return parseZypperPatches(out), true, nil
	}
	switch hostOS {
	case "freebsd":
		// Vulnerable installed packages, by the local VuXML database (periodic refreshes it).
		out, _, _ := runCmdTimeout(2*time.Minute, "pkg", "audit", "-q")
		return parseLines(out), true, nil
	case "windows":
		out, _, err := runPowerShell(10*time.Minute,
			`$s=(New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher(); `+
				`$s.Search("IsInstalled=0 and IsHidden=0 and Type='Software'").Updates | `+
				`Where-Object { $_.Categories | Where-Object { $_.Name -eq 'Security Updates' } } | ForEach-Object { $_.Title }`)
		if err != nil && out == "" {
			return nil, true, err
		}
		return parseLines(out), true, nil
	}
	return nil, false, nil
}

// zypper list-patches: "Repository | Name | Category | Severity | Interactive | Status | Summary".
func parseZypperPatches(out string) []string {
	var pkgs []string
	for _, line := range strings.Split(out, "\n") {
		f := strings.Split(line, "|")
		if len(f) < 6 {
			continue
		}
		name, status := strings.TrimSpace(f[1]), strings.TrimSpace(f[5])
		if name == "" || name == "Name" || status != "needed" {
			continue
		}
		pkgs = append(pkgs, name)
	}
	return pkgs
}

// parseLines: non-empty trimmed lines (pkg audit -q, Windows update titles).
func parseLines(out string) []string {
	var res []string
	for _, l := range strings.Split(out, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			res = append(res, l)
		}
	}
	return res
}

// "openssl/jammy-updates,jammy-security 3.0.2-0ubuntu1.18 amd64 [upgradable from: …]"
func parseAptSecurity(out string) []string {
	var pkgs []string
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		name, suites, found := strings.Cut(f[0], "/")
		if !found || !strings.Contains(suites, "-security") {
			continue
		}
		pkgs = append(pkgs, name)
	}
	return uniqSorted(pkgs)
}

// "ALSA-2024:1234 Important/Sec. openssl-1:3.0.7-27.el9.x86_64"
func parseDnfSecurity(out string) []string {
	var pkgs []string
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 3 || !strings.Contains(f[1], "Sec") {
			continue
		}
		pkgs = append(pkgs, nevraName(f[2]))
	}
	return uniqSorted(pkgs)
}

// nevraName: "openssl-libs-1:3.0.7-27.el9.x86_64" → "openssl-libs".
func nevraName(nevra string) string {
	parts := strings.Split(nevra, "-")
	if len(parts) < 3 {
		return nevra
	}
	return strings.Join(parts[:len(parts)-2], "-")
}

func uniqSorted(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}

func secUpdatesRule(rules []Rule) (Rule, bool) {
	for _, r := range rules {
		if r.Enabled && r.Metric == "security_updates" {
			return r, true
		}
	}
	return Rule{}, false
}

func loadSecState() secUpdatesState {
	var st secUpdatesState
	if b, err := os.ReadFile(secUpdatesStatePath()); err == nil {
		_ = json.Unmarshal(b, &st)
	}
	if st.FirstSeen == nil {
		st.FirstSeen = map[string]int64{}
	}
	return st
}

// secUpdatesTick checks every few hours; returns firing/resolved events.
func secUpdatesTick(rules []Rule, now time.Time) []Event {
	r, ok := secUpdatesRule(rules)
	if !ok || (!secRunner.last.IsZero() && now.Sub(secRunner.last) < secUpdatesEvery) {
		return nil
	}
	secRunner.last = now
	pkgs, supported, err := pendingSecurity()
	if err != nil {
		logf("проверка обновлений безопасности: %v", err)
		return nil
	}
	if !supported {
		return nil
	}
	st := loadSecState()
	events := stepSecUpdates(&st, r, pkgs, now)
	if err := ensureStateDir(); err == nil {
		if err := writeJSONAtomic(secUpdatesStatePath(), st, 0o600); err != nil {
			logf("запись %s: %v", secUpdatesStatePath(), err)
		}
	}
	return events
}

func stepSecUpdates(st *secUpdatesState, r Rule, pkgs []string, now time.Time) []Event {
	sec := now.Unix()
	pending := map[string]bool{}
	for _, p := range pkgs {
		pending[p] = true
		if _, ok := st.FirstSeen[p]; !ok {
			st.FirstSeen[p] = sec
		}
	}
	for p := range st.FirstSeen {
		if !pending[p] {
			delete(st.FirstSeen, p)
		}
	}
	st.Checked = sec

	oldest := sec
	var old []string
	limit := int64(r.Threshold * 86400)
	for p, t := range st.FirstSeen {
		if t < oldest {
			oldest = t
		}
		if sec-t >= limit {
			old = append(old, p)
		}
	}
	sort.Strings(old)
	days := float64(sec-oldest) / 86400
	ms := now.UnixMilli()

	if len(old) > 0 && !st.Firing {
		st.Firing = true
		return []Event{{
			ID:        newEventID(ms),
			RuleID:    r.ID,
			RuleName:  r.Name,
			State:     "firing",
			Value:     float64(int(days)),
			TS:        ms,
			Message:   secUpdatesMessage(old, len(pkgs), int(days), langRU),
			MessageEn: secUpdatesMessage(old, len(pkgs), int(days), langEN),
		}}
	}
	if len(old) == 0 && st.Firing {
		st.Firing = false
		msg, msgEn := "Обновления безопасности установлены", "Security updates are installed"
		if len(pkgs) > 0 {
			msg = fmt.Sprintf("Давних обновлений безопасности не осталось (новых: %d)", len(pkgs))
			msgEn = fmt.Sprintf("No old security updates left (new ones: %d)", len(pkgs))
		}
		return []Event{{
			ID:        newEventID(ms),
			RuleID:    r.ID,
			RuleName:  r.Name,
			State:     "resolved",
			Value:     0,
			TS:        ms,
			Message:   msg,
			MessageEn: msgEn,
		}}
	}
	return nil
}

func secUpdatesMessage(old []string, total, days int, lg lang) string {
	names := old
	more := ""
	if len(names) > 5 {
		more = fmt.Sprintf(TL(lg, " и ещё %d", " and %d more"), len(names)-5)
		names = names[:5]
	}
	if lg == langEN {
		unit := "days"
		if days == 1 {
			unit = "day"
		}
		return fmt.Sprintf("Security updates not installed for %d %s: %s%s (pending in total: %d)",
			days, unit, strings.Join(names, ", "), more, total)
	}
	return fmt.Sprintf("Обновления безопасности не установлены %d %s: %s%s (всего ждут: %d)",
		days, plural(days, "день", "дня", "дней"), strings.Join(names, ", "), more, total)
}

func plural(n int, one, few, many string) string {
	n = n % 100
	if n >= 11 && n <= 14 {
		return many
	}
	switch n % 10 {
	case 1:
		return one
	case 2, 3, 4:
		return few
	}
	return many
}

// cmdSecUpdates: `smagent secupdates status` - what the alert sees.
func cmdSecUpdates(sub string) (any, error) {
	if sub != "status" {
		return nil, badArgs("%s", usageText("smagent secupdates status"))
	}
	st := loadSecState()
	type pkg struct {
		Name      string `json:"name"`
		FirstSeen int64  `json:"firstSeen"`
	}
	list := []pkg{}
	for n, t := range st.FirstSeen {
		list = append(list, pkg{n, t})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].FirstSeen < list[j].FirstSeen })
	return map[string]any{"checked": st.Checked, "firing": st.Firing, "packages": list}, nil
}
