package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Disk and maintenance watchers (0.2.9):
//   - disk history for "/" every hour (30 days) and a forecast of when it fills;
//   - disk health: mdadm RAID, ZFS pools and SMART verdicts, every 30 min;
//   - backups: age of a backup by a file/folder's newest mtime or a systemd
//     unit's last successful run.

// ---------- disk history and forecast ----------

const (
	diskHistEvery = time.Hour
	diskHistKeep  = 30 * 24
)

type diskPoint struct {
	TS    int64  `json:"ts"` // unix sec
	Used  uint64 `json:"used"`
	Total uint64 `json:"total"`
}

func diskHistoryPath() string { return filepath.Join(stateDir, "disk-history.json") }

var diskHist struct {
	sync.Mutex
	last time.Time
}

func loadDiskHistory() []diskPoint {
	var pts []diskPoint
	if b, err := os.ReadFile(diskHistoryPath()); err == nil {
		_ = json.Unmarshal(b, &pts)
	}
	return pts
}

// diskHistoryTick records "/" once an hour (also with no rules: the app reads it).
func diskHistoryTick(now time.Time) {
	diskHist.Lock()
	defer diskHist.Unlock()
	if !diskHist.last.IsZero() && now.Sub(diskHist.last) < diskHistEvery {
		return
	}
	pts := loadDiskHistory()
	if n := len(pts); n > 0 && now.Unix()-pts[n-1].TS < int64(diskHistEvery.Seconds())-60 {
		diskHist.last = time.Unix(pts[n-1].TS, 0)
		return
	}
	total, used, err := diskUsage("/")
	if err != nil {
		return
	}
	diskHist.last = now
	pts = append(pts, diskPoint{TS: now.Unix(), Used: used, Total: total})
	if len(pts) > diskHistKeep {
		pts = pts[len(pts)-diskHistKeep:]
	}
	if err := ensureStateDir(); err == nil {
		if err := writeJSONAtomic(diskHistoryPath(), pts, 0o644); err != nil {
			logf("запись %s: %v", diskHistoryPath(), err)
		}
	}
}

// diskDaysLeft fits a line to the last 7 days; -1 when it can't tell
// (under a day of data, or the disk isn't growing).
func diskDaysLeft(pts []diskPoint) float64 {
	if len(pts) < 2 {
		return -1
	}
	last := pts[len(pts)-1]
	from := last.TS - 7*86400
	var xs, ys []float64
	for _, p := range pts {
		if p.TS >= from && p.Total == last.Total {
			xs = append(xs, float64(p.TS-last.TS)/86400)
			ys = append(ys, float64(p.Used))
		}
	}
	if len(xs) < 2 || -xs[0] < 1 {
		return -1
	}
	var sx, sy, sxx, sxy float64
	n := float64(len(xs))
	for i := range xs {
		sx += xs[i]
		sy += ys[i]
		sxx += xs[i] * xs[i]
		sxy += xs[i] * ys[i]
	}
	den := n*sxx - sx*sx
	if den == 0 {
		return -1
	}
	slope := (n*sxy - sx*sy) / den // bytes per day
	// Under 50 MB a day is noise (logs rotating and so on).
	if slope < 50*1024*1024 {
		return -1
	}
	free := float64(last.Total) - float64(last.Used)
	return math.Max(0, free/slope)
}

// ---------- inodes ----------

func inodePercent(path string) (float64, bool) {
	total, used, err := inodeUsage(path)
	if err != nil || total == 0 {
		return 0, false // some filesystems (btrfs) report no inode limit
	}
	return pct(used, total), true
}

// ---------- disk health ----------

type healthSnap struct {
	Problems []string `json:"problems"`
	// English Problems, same order (agent 0.3.2+).
	ProblemsEn []string `json:"problemsEn,omitempty"`
	Checked    []string `json:"checked"`
}

var diskHealth struct {
	sync.Mutex
	at      time.Time
	snap    *healthSnap
	running bool
}

const diskHealthEvery = 30 * time.Minute

var reMdDev = regexp.MustCompile(`^(md\d+)\s*:`)
var reMdState = regexp.MustCompile(`\[([U_]+)\]`)

// parseMdstat: arrays with a missing member ("[U_]") are degraded.
func parseMdstat(s string) (arrays []string, degraded []string) {
	cur := ""
	for _, line := range strings.Split(s, "\n") {
		if m := reMdDev.FindStringSubmatch(line); m != nil {
			cur = m[1]
			arrays = append(arrays, cur)
			continue
		}
		if cur == "" {
			continue
		}
		if m := reMdState.FindStringSubmatch(line); m != nil {
			if strings.Contains(m[1], "_") {
				degraded = append(degraded, cur)
			}
			cur = ""
		}
	}
	return
}

var runOut = func(timeout time.Duration, name string, args ...string) string {
	out, _, _ := runCmdTimeout(timeout, name, args...)
	return out
}

func checkDiskHealth() *healthSnap {
	h := &healthSnap{Problems: []string{}, ProblemsEn: []string{}, Checked: []string{}}
	problem := func(ru, en string) {
		h.Problems = append(h.Problems, ru)
		h.ProblemsEn = append(h.ProblemsEn, en)
	}
	if c, err := readFileString(procPath("mdstat")); err == nil {
		arrays, degraded := parseMdstat(c)
		if len(arrays) > 0 {
			h.Checked = append(h.Checked, "RAID: "+strings.Join(arrays, ", "))
		}
		for _, d := range degraded {
			problem("RAID "+d+" деградировал — один из дисков выпал", "RAID "+d+" is degraded — one of the disks dropped out")
		}
	}
	if _, err := exec.LookPath("zpool"); err == nil {
		out := strings.TrimSpace(runOut(30*time.Second, "zpool", "status", "-x"))
		h.Checked = append(h.Checked, "ZFS")
		if out != "" && !strings.Contains(out, "all pools are healthy") && !strings.Contains(out, "no pools available") {
			first := strings.SplitN(out, "\n", 3)
			zfs := "ZFS: " + strings.TrimSpace(strings.Join(first[:min(2, len(first))], " "))
			problem(zfs, zfs)
		}
	}
	if _, err := exec.LookPath("smartctl"); err == nil {
		for _, dev := range smartDevices(runOut(30*time.Second, "smartctl", "--scan")) {
			out := runOut(60*time.Second, "smartctl", "-H", dev)
			v := smartVerdict(out)
			if v == "" {
				continue
			}
			h.Checked = append(h.Checked, "SMART "+dev)
			if v == "bad" {
				problem("SMART: диск "+dev+" не прошёл самопроверку — скоро может отказать", "SMART: disk "+dev+" failed its self-test — it may fail soon")
			}
		}
	}
	return h
}

// "/dev/sda -d scsi # /dev/sda, SCSI device" → /dev/sda
func smartDevices(scan string) []string {
	var out []string
	for _, line := range strings.Split(scan, "\n") {
		f := strings.Fields(line)
		if len(f) > 0 && strings.HasPrefix(f[0], "/dev/") {
			out = append(out, f[0])
		}
	}
	return out
}

// smartVerdict: "ok", "bad" or "" when the drive gives none (virtual disks).
func smartVerdict(out string) string {
	switch {
	case strings.Contains(out, "PASSED"), strings.Contains(out, "SMART Health Status: OK"):
		return "ok"
	case strings.Contains(out, "FAILED"), strings.Contains(out, "FAILING_NOW"):
		return "bad"
	}
	return ""
}

func freshDiskHealth(now time.Time) *healthSnap {
	diskHealth.Lock()
	defer diskHealth.Unlock()
	due := diskHealth.snap == nil || now.Sub(diskHealth.at) >= diskHealthEvery
	if !due {
		return diskHealth.snap
	}
	if !daemonMode {
		diskHealth.snap = checkDiskHealth()
		diskHealth.at = now
		return diskHealth.snap
	}
	// smartctl takes up to a minute per disk: in the daemon it runs aside and the
	// result is used from the next tick on.
	if !diskHealth.running {
		diskHealth.running = true
		go func() {
			defer guard("проверка дисков")
			snap := checkDiskHealth()
			diskHealth.Lock()
			diskHealth.snap, diskHealth.at, diskHealth.running = snap, time.Now(), false
			diskHealth.Unlock()
		}()
	}
	return diskHealth.snap
}

// ---------- backups ----------

type backupState struct {
	// Last good backup, unix sec; 0 = none found.
	Last     int64  `json:"last"`
	Detail   string `json:"detail,omitempty"`
	DetailEn string `json:"detailEn,omitempty"`
}

func backupStatePath() string { return filepath.Join(stateDir, "backups.json") }

var backupMu sync.Mutex

func validBackupTarget(t string) bool {
	if p, ok := strings.CutPrefix(t, "file:"); ok {
		return strings.HasPrefix(p, "/") && len(p) < 400 && !strings.ContainsAny(p, "\n\r")
	}
	if u, ok := strings.CutPrefix(t, "unit:"); ok {
		return validService(u)
	}
	return false
}

// How deep and how far a backup folder is looked through.
const (
	backupDepth   = 3
	backupEntries = 20000
)

// newestMtime: the file's mtime, or the newest non-empty file in a folder (its
// subfolders included). A folder's own mtime says nothing: deleting an old copy
// moves it too. An empty file is a backup that failed. Copies made of folders alone
// (rsnapshot's daily.0/host/...) keep the dates of the original files, so there the
// folder's date is the copy's. 0 = no copies there.
func newestMtime(p string) (int64, error) {
	st, err := os.Stat(p)
	if err != nil {
		return 0, err
	}
	if !st.IsDir() {
		return st.ModTime().Unix(), nil
	}
	var best int64
	seen := 0
	level := []string{p}
	for depth := 0; depth < backupDepth && len(level) > 0; depth++ {
		var next []string
		for _, dir := range level {
			entries, err := os.ReadDir(dir)
			if err != nil {
				continue
			}
			if depth == 1 && len(entries) > 0 && onlyFolders(entries) {
				if info, err := os.Stat(dir); err == nil && info.ModTime().Unix() > best {
					best = info.ModTime().Unix()
				}
			}
			for _, e := range entries {
				if seen++; depth > 0 && seen > backupEntries {
					return best, nil
				}
				if e.IsDir() {
					next = append(next, filepath.Join(dir, e.Name()))
					continue
				}
				if info, err := e.Info(); err == nil && info.Mode().IsRegular() && info.Size() > 0 && info.ModTime().Unix() > best {
					best = info.ModTime().Unix()
				}
			}
		}
		level = next
	}
	return best, nil
}

func onlyFolders(entries []os.DirEntry) bool {
	for _, e := range entries {
		if !e.IsDir() {
			return false
		}
	}
	return true
}

// bootTime from /proc/stat ("btime N"), for systemd monotonic timestamps.
func bootTime() int64 {
	c, err := readFileString(procPath("stat"))
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(c, "\n") {
		if v, ok := strings.CutPrefix(line, "btime "); ok {
			n, _ := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			return n
		}
	}
	return 0
}

// unitLastSuccess: when the unit last exited successfully (this boot), from systemctl.
var unitLastSuccess = func(unit string) (last int64, detail, detailEn string) {
	out := runOut(10*time.Second, "systemctl", "show", unit, "-p", "Result", "-p", "ExecMainExitTimestampMonotonic", "-p", "ExecMainStatus", "-p", "LoadState")
	props := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(line), "="); ok {
			props[k] = v
		}
	}
	if props["LoadState"] == "not-found" {
		return 0, "сервис не найден", "service not found"
	}
	mono, _ := strconv.ParseInt(props["ExecMainExitTimestampMonotonic"], 10, 64)
	if mono == 0 {
		return 0, "", ""
	}
	if props["Result"] != "success" {
		code := props["ExecMainStatus"]
		return 0, "последний запуск с ошибкой (код " + code + ")", "last run failed (code " + code + ")"
	}
	bt := bootTime()
	if bt == 0 {
		return 0, "", ""
	}
	return bt + mono/1_000_000, "", ""
}

// backupsSnapshot checks every backup_age rule; unit results are remembered
// across reboots (systemd forgets them).
func backupsSnapshot(rules []Rule) map[string]backupState {
	backupMu.Lock()
	defer backupMu.Unlock()
	saved := map[string]backupState{}
	if b, err := os.ReadFile(backupStatePath()); err == nil {
		_ = json.Unmarshal(b, &saved)
	}
	out := map[string]backupState{}
	changed := false
	for _, r := range rules {
		if r.Metric != "backup_age" {
			continue
		}
		prev := saved[r.ID]
		st := backupState{Last: prev.Last}
		if p, ok := strings.CutPrefix(r.Target, "file:"); ok {
			t, err := newestMtime(p)
			if err != nil {
				st.Detail = "не найдено: " + p
				st.DetailEn = "not found: " + p
			} else {
				st.Last = t
				if t == 0 {
					st.Detail, st.DetailEn = "в папке нет ни одной копии", "there are no copies in the folder"
				}
			}
		} else if u, ok := strings.CutPrefix(r.Target, "unit:"); ok {
			t, detail, detailEn := unitLastSuccess(u)
			if t > st.Last {
				st.Last = t
			}
			st.Detail, st.DetailEn = detail, detailEn
		}
		out[r.ID] = st
		if st != prev {
			changed = true
		}
	}
	if changed {
		if err := ensureStateDir(); err == nil {
			_ = writeJSONAtomic(backupStatePath(), out, 0o644)
		}
	}
	return out
}

func ageText(sec int64, lg lang) string {
	h := sec / 3600
	if h < 72 {
		return fmt.Sprintf(TL(lg, "%d ч", "%d h"), h)
	}
	return days(int(h/24), lg)
}

// ---------- commands ----------

// cmdDisk: `smagent disk history` | `smagent disk health`.
func cmdDisk(sub string) (any, error) {
	switch sub {
	case "history":
		pts := loadDiskHistory()
		if pts == nil {
			pts = []diskPoint{}
		}
		return map[string]any{"points": pts, "daysLeft": diskDaysLeft(pts)}, nil
	case "health":
		h := freshDiskHealth(time.Now())
		if cliLang == langEN && len(h.ProblemsEn) == len(h.Problems) {
			c := *h
			c.Problems = h.ProblemsEn
			return &c, nil
		}
		return h, nil
	}
	return nil, badArgs("%s", usageText("smagent disk <history|health>"))
}

// cmdBackups: `smagent backups status` - every backup rule with its last backup.
func cmdBackups(sub string) (any, error) {
	if sub != "status" {
		return nil, badArgs("%s", usageText("smagent backups status"))
	}
	rules, err := loadRules()
	if err != nil {
		return nil, err
	}
	snap := backupsSnapshot(rules)
	type item struct {
		ID      string  `json:"id"`
		Name    string  `json:"name"`
		Target  string  `json:"target"`
		Enabled bool    `json:"enabled"`
		Hours   float64 `json:"hours"`
		Last    int64   `json:"last"`
		Detail  string  `json:"detail,omitempty"`
	}
	list := []item{}
	for _, r := range rules {
		if r.Metric != "backup_age" {
			continue
		}
		st := snap[r.ID]
		detail := st.Detail
		if cliLang == langEN && st.DetailEn != "" {
			detail = st.DetailEn
		}
		list = append(list, item{r.ID, r.Name, r.Target, r.Enabled, r.Threshold, st.Last, detail})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
	return map[string]any{"now": time.Now().Unix(), "backups": list}, nil
}
