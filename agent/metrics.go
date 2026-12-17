package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type cpuInfo struct {
	Usage float64 `json:"usage"`
	Cores int     `json:"cores"`
	Model string  `json:"model"`
}

type usagePair struct {
	Total uint64 `json:"total"`
	Used  uint64 `json:"used"`
}

type metricsData struct {
	Hostname  string     `json:"hostname"`
	Platform  string     `json:"platform"`
	Uptime    float64    `json:"uptime"`
	CPU       cpuInfo    `json:"cpu"`
	Load      [3]float64 `json:"load"`
	Memory    usagePair  `json:"memory"`
	Swap      usagePair  `json:"swap"`
	Disk      usagePair  `json:"disk"`
	Timestamp int64      `json:"timestamp"`
}

// cpuSample is one reading of the aggregate "cpu" line of /proc/stat.
type cpuSample struct {
	Idle  uint64
	Total uint64
}

// parseProcStatCPU parses the aggregate cpu line and counts per-core lines.
func parseProcStatCPU(content string) (cpuSample, int, error) {
	var s cpuSample
	found := false
	cores := 0
	for _, line := range strings.Split(content, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 || !strings.HasPrefix(fields[0], "cpu") {
			continue
		}
		if fields[0] != "cpu" {
			cores++
			continue
		}
		if len(fields) < 5 {
			return s, 0, errors.New(T("короткая строка cpu в /proc/stat", "short cpu line in /proc/stat"))
		}
		// user nice system idle iowait irq softirq steal guest guest_nice
		var vals []uint64
		for _, f := range fields[1:] {
			v, err := strconv.ParseUint(f, 10, 64)
			if err != nil {
				return s, 0, err
			}
			vals = append(vals, v)
		}
		// guest and guest_nice are already included in user/nice.
		n := len(vals)
		if n > 8 {
			n = 8
		}
		for _, v := range vals[:n] {
			s.Total += v
		}
		s.Idle = vals[3]
		if len(vals) > 4 {
			s.Idle += vals[4] // iowait counts as idle
		}
		found = true
	}
	if !found {
		return s, 0, errors.New(T("нет строки cpu в /proc/stat", "no cpu line in /proc/stat"))
	}
	return s, cores, nil
}

// cpuUsagePercent returns busy % between two samples, clamped to 0..100.
func cpuUsagePercent(a, b cpuSample) float64 {
	if b.Total <= a.Total {
		return 0
	}
	dt := float64(b.Total - a.Total)
	var di float64
	if b.Idle > a.Idle {
		di = float64(b.Idle - a.Idle)
	}
	u := (dt - di) / dt * 100
	if u < 0 {
		u = 0
	}
	if u > 100 {
		u = 100
	}
	return round1(u)
}

func round1(f float64) float64 { return float64(int64(f*10+0.5)) / 10 }

// parseMeminfo returns values in bytes keyed by field name.
func parseMeminfo(content string) map[string]uint64 {
	m := map[string]uint64{}
	sc := bufio.NewScanner(strings.NewReader(content))
	for sc.Scan() {
		line := sc.Text()
		i := strings.IndexByte(line, ':')
		if i <= 0 {
			continue
		}
		fields := strings.Fields(line[i+1:])
		if len(fields) == 0 {
			continue
		}
		v, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			continue
		}
		if len(fields) > 1 && fields[1] == "kB" {
			v *= 1024
		}
		m[line[:i]] = v
	}
	return m
}

// memFromMeminfo computes memory and swap usage. memory.used = MemTotal - MemAvailable.
func memFromMeminfo(m map[string]uint64) (mem usagePair, swap usagePair) {
	mem.Total = m["MemTotal"]
	avail, ok := m["MemAvailable"]
	if !ok {
		avail = m["MemFree"] + m["Buffers"] + m["Cached"]
	}
	if avail <= mem.Total {
		mem.Used = mem.Total - avail
	}
	swap.Total = m["SwapTotal"]
	if m["SwapFree"] <= swap.Total {
		swap.Used = swap.Total - m["SwapFree"]
	}
	return
}

func parseLoadavg(content string) ([3]float64, error) {
	var l [3]float64
	f := strings.Fields(content)
	if len(f) < 3 {
		return l, errors.New(T("некорректный /proc/loadavg", "invalid /proc/loadavg"))
	}
	for i := 0; i < 3; i++ {
		v, err := strconv.ParseFloat(f[i], 64)
		if err != nil {
			return l, err
		}
		l[i] = v
	}
	return l, nil
}

func parseUptime(content string) float64 {
	f := strings.Fields(content)
	if len(f) == 0 {
		return 0
	}
	v, _ := strconv.ParseFloat(f[0], 64)
	return v
}

// parseCPUModel extracts the CPU model from /proc/cpuinfo (x86 and ARM variants).
func parseCPUModel(content string) string {
	keys := []string{"model name", "Model", "Hardware", "cpu model", "Processor"}
	vals := map[string]string{}
	for _, line := range strings.Split(content, "\n") {
		i := strings.IndexByte(line, ':')
		if i <= 0 {
			continue
		}
		k := strings.TrimSpace(line[:i])
		if _, seen := vals[k]; !seen {
			vals[k] = strings.TrimSpace(line[i+1:])
		}
	}
	for _, k := range keys {
		if v := vals[k]; v != "" {
			return v
		}
	}
	return ""
}

func procPath(name string) string { return filepath.Join(procRoot, name) }

func readCPUSample() (cpuSample, int, error) {
	c, err := readFileString(procPath("stat"))
	if err != nil {
		return cpuSample{}, 0, err
	}
	return parseProcStatCPU(c)
}

// measureCPU takes two samples 300ms apart.
func measureCPU() (float64, int, error) {
	a, cores, err := readCPUSample()
	if err != nil {
		return 0, 0, err
	}
	time.Sleep(300 * time.Millisecond)
	b, _, err := readCPUSample()
	if err != nil {
		return 0, 0, err
	}
	return cpuUsagePercent(a, b), cores, nil
}

// cpuFile is the daemon's /var/lib/smagent/cpu.json.
type cpuFile struct {
	Usage float64 `json:"usage"`
	TS    int64   `json:"ts"`
}

func readCPUFile() (cpuFile, bool) {
	b, err := os.ReadFile(cpuPath())
	if err != nil {
		return cpuFile{}, false
	}
	var c cpuFile
	if json.Unmarshal(b, &c) != nil {
		return cpuFile{}, false
	}
	return c, true
}

// freshCPU returns daemon-measured CPU usage if younger than maxAge.
func freshCPU(maxAge time.Duration) (float64, bool) {
	c, ok := readCPUFile()
	if !ok {
		return 0, false
	}
	age := nowMs() - c.TS
	if age < 0 || age > maxAge.Milliseconds() {
		return 0, false
	}
	return c.Usage, true
}

func kernelRelease() string {
	s, _ := readFileString(procPath("sys/kernel/osrelease"))
	return strings.TrimSpace(s)
}

// platformString turns "6.8.0-45-generic" into "Linux 6.8.0".
func platformString(release string) string {
	r := release
	if i := strings.IndexAny(r, "-+"); i > 0 {
		r = r[:i]
	}
	if r == "" {
		return "Linux"
	}
	return "Linux " + r
}

func collectMetrics() (*metricsData, error) {
	if runtime.GOOS != "linux" {
		return nil, newErr(codeNotSupported, T("Агент работает только на Linux", "The agent only runs on Linux"))
	}
	m := &metricsData{}
	m.Hostname, _ = os.Hostname()
	m.Platform = platformString(kernelRelease())
	if s, err := readFileString(procPath("uptime")); err == nil {
		m.Uptime = parseUptime(s)
	}
	if s, err := readFileString(procPath("cpuinfo")); err == nil {
		m.CPU.Model = parseCPUModel(s)
	}
	if usage, ok := freshCPU(30 * time.Second); ok {
		m.CPU.Usage = usage
		if _, cores, err := readCPUSample(); err == nil {
			m.CPU.Cores = cores
		}
	} else {
		usage, cores, err := measureCPU()
		if err != nil {
			return nil, failed(T("Не удалось прочитать /proc/stat: %v", "Failed to read /proc/stat: %v"), err)
		}
		m.CPU.Usage, m.CPU.Cores = usage, cores
	}
	if m.CPU.Cores == 0 {
		m.CPU.Cores = runtime.NumCPU()
	}
	if s, err := readFileString(procPath("loadavg")); err == nil {
		m.Load, _ = parseLoadavg(s)
	}
	s, err := readFileString(procPath("meminfo"))
	if err != nil {
		return nil, failed(T("Не удалось прочитать /proc/meminfo: %v", "Failed to read /proc/meminfo: %v"), err)
	}
	m.Memory, m.Swap = memFromMeminfo(parseMeminfo(s))
	if total, used, err := diskUsage("/"); err == nil {
		m.Disk = usagePair{Total: total, Used: used}
	}
	m.Timestamp = nowMs()
	return m, nil
}

func cmdMetrics() (any, error) { return collectMetrics() }

// ---------- info ----------

type infoData struct {
	Hostname      string `json:"hostname"`
	OS            string `json:"os"`
	Kernel        string `json:"kernel"`
	Arch          string `json:"arch"`
	IsRoot        bool   `json:"isRoot"`
	Docker        bool   `json:"docker"`
	Firewall      string `json:"firewall"`
	Systemd       bool   `json:"systemd"`
	DaemonRunning bool   `json:"daemonRunning"`
	AgentVersion  string `json:"agentVersion"`
}

// parseOSRelease returns PRETTY_NAME (or NAME VERSION) from /etc/os-release.
func parseOSRelease(content string) string {
	vals := map[string]string{}
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		i := strings.IndexByte(line, '=')
		if i <= 0 || strings.HasPrefix(line, "#") {
			continue
		}
		v := strings.TrimSpace(line[i+1:])
		if uq, err := strconv.Unquote(v); err == nil {
			v = uq
		} else {
			v = strings.Trim(v, `"'`)
		}
		vals[line[:i]] = v
	}
	if v := vals["PRETTY_NAME"]; v != "" {
		return v
	}
	return strings.TrimSpace(vals["NAME"] + " " + vals["VERSION"])
}

func hasSystemd() bool {
	fi, err := os.Stat("/run/systemd/system")
	return err == nil && fi.IsDir() && hasCmd("systemctl")
}

// daemonRunning: cpu.json refreshed recently, or systemd reports the unit active.
func daemonRunning() bool {
	if _, ok := freshCPU(45 * time.Second); ok {
		return true
	}
	if hasSystemd() {
		out, _, _ := runCmdTimeout(5*time.Second, "systemctl", "is-active", "smagent")
		return strings.TrimSpace(out) == "active"
	}
	return false
}

func cmdInfo() (any, error) {
	d := infoData{Arch: runtime.GOARCH, IsRoot: isRoot(), AgentVersion: version, Firewall: "none"}
	d.Hostname, _ = os.Hostname()
	for _, p := range []string{"/etc/os-release", "/usr/lib/os-release"} {
		if s, err := readFileString(p); err == nil {
			d.OS = parseOSRelease(s)
			break
		}
	}
	if d.OS == "" {
		d.OS = "Linux"
	}
	d.Kernel = kernelRelease()
	d.Docker = hasCmd("docker")
	if hasCmd("ufw") {
		d.Firewall = "ufw"
	}
	d.Systemd = hasSystemd()
	d.DaemonRunning = daemonRunning()
	return d, nil
}
