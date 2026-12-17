package main

// Traffic accounting for hosting plans with a monthly transfer limit.
// The daemon adds the interface counters from /proc/net/dev to totals kept on
// disk, so a reboot (which zeroes the kernel counters) loses nothing. It also
// keeps the current speed for the bandwidth alerts.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type trafficConfig struct {
	// Interface to count; empty = the one with the default route.
	Iface string `json:"iface"`
	// Monthly limit in GB (10^9 bytes, as hosters count); 0 = no limit.
	QuotaGB float64 `json:"quotaGB"`
	// What the hoster counts: both | out | in.
	Count string `json:"count"`
	// Day of month the counter resets (1–28).
	ResetDay int `json:"resetDay"`
	// Port speed in Mbit/s for the "channel is full" alert; 0 = unknown.
	CapacityMbit float64 `json:"capacityMbit"`
}

type dayTotal struct {
	Date string `json:"date"` // YYYY-MM-DD, server local time
	Rx   uint64 `json:"rx"`
	Tx   uint64 `json:"tx"`
}

type trafficState struct {
	Iface       string     `json:"iface"`
	LastRx      uint64     `json:"lastRx"`
	LastTx      uint64     `json:"lastTx"`
	LastTS      int64      `json:"lastTs"` // ms
	PeriodStart string     `json:"periodStart"`
	Rx          uint64     `json:"rx"`
	Tx          uint64     `json:"tx"`
	PrevStart   string     `json:"prevStart,omitempty"`
	PrevRx      uint64     `json:"prevRx"`
	PrevTx      uint64     `json:"prevTx"`
	Days        []dayTotal `json:"days"`
	RateRx      float64    `json:"rateRx"` // bytes/s over the last interval
	RateTx      float64    `json:"rateTx"`
	Since       int64      `json:"since"` // ms, when counting started
}

const maxDays = 62

func trafficConfigPath() string { return filepath.Join(configDir, "traffic.json") }
func trafficStatePath() string  { return filepath.Join(stateDir, "traffic.json") }

func defaultTrafficConfig() trafficConfig {
	return trafficConfig{Count: "both", ResetDay: 1}
}

func loadTrafficConfig() (trafficConfig, error) {
	c := defaultTrafficConfig()
	b, err := os.ReadFile(trafficConfigPath())
	if errors.Is(err, fs.ErrNotExist) {
		return c, nil
	}
	if err != nil {
		return c, err
	}
	if err := json.Unmarshal(b, &c); err != nil {
		return defaultTrafficConfig(), nil
	}
	if c.ResetDay < 1 || c.ResetDay > 28 {
		c.ResetDay = 1
	}
	if c.Count != "in" && c.Count != "out" {
		c.Count = "both"
	}
	return c, nil
}

func loadTrafficState() trafficState {
	var s trafficState
	if b, err := os.ReadFile(trafficStatePath()); err == nil {
		_ = json.Unmarshal(b, &s)
	}
	return s
}

// periodStart: the latest reset day not after now.
func periodStart(now time.Time, resetDay int) time.Time {
	y, m, d := now.Date()
	if d < resetDay {
		m--
	}
	return time.Date(y, m, resetDay, 0, 0, 0, 0, now.Location())
}

// defaultRouteIface reads /proc/net/route; "" if there is none.
func defaultRouteIface() string {
	if hostOS != "linux" {
		return defaultRouteIfaceNative()
	}
	c, err := readFileString(procPath("net/route"))
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(c, "\n")[1:] {
		f := strings.Fields(line)
		if len(f) > 2 && f[1] == "00000000" {
			return f[0]
		}
	}
	return ""
}

type ifaceCounters struct{ Rx, Tx uint64 }

// readNetDev parses /proc/net/dev: interface -> received / sent bytes.
func readNetDev() (map[string]ifaceCounters, error) {
	if hostOS != "linux" {
		return netCountersNative()
	}
	c, err := readFileString(procPath("net/dev"))
	if err != nil {
		return nil, err
	}
	return parseNetDev(c), nil
}

func parseNetDev(c string) map[string]ifaceCounters {
	res := map[string]ifaceCounters{}
	for _, line := range strings.Split(c, "\n") {
		name, rest, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		f := strings.Fields(rest)
		if len(f) < 9 {
			continue
		}
		rx, err1 := strconv.ParseUint(f[0], 10, 64)
		tx, err2 := strconv.ParseUint(f[8], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		res[strings.TrimSpace(name)] = ifaceCounters{rx, tx}
	}
	return res
}

var reVirtualIface = regexp.MustCompile(`^(lo|veth|docker|br-|virbr|cni|flannel|cali|tun|tap|wg|tailscale)`)

// pickIface: configured, else default route, else the busiest real one.
func pickIface(cfg trafficConfig, dev map[string]ifaceCounters) string {
	if _, ok := dev[cfg.Iface]; cfg.Iface != "" && ok {
		return cfg.Iface
	}
	if r := defaultRouteIface(); r != "" {
		if _, ok := dev[r]; ok {
			return r
		}
	}
	best, max := "", uint64(0)
	for n, c := range dev {
		if reVirtualIface.MatchString(n) {
			continue
		}
		if c.Rx+c.Tx >= max {
			best, max = n, c.Rx+c.Tx
		}
	}
	return best
}

// advance adds the counters seen at `now` to the totals.
func (s *trafficState) advance(iface string, cur ifaceCounters, now time.Time, resetDay int) {
	ms := now.UnixMilli()
	start := periodStart(now, resetDay).Format("2006-01-02")
	if s.PeriodStart == "" {
		s.PeriodStart = start
		s.Since = ms
	}
	if s.PeriodStart != start {
		s.PrevStart, s.PrevRx, s.PrevTx = s.PeriodStart, s.Rx, s.Tx
		s.PeriodStart, s.Rx, s.Tx = start, 0, 0
	}
	if s.Iface != iface || s.LastTS == 0 {
		// New interface or first look: only remember where the counters are.
		s.Iface, s.LastRx, s.LastTx, s.LastTS = iface, cur.Rx, cur.Tx, ms
		s.RateRx, s.RateTx = 0, 0
		return
	}
	delta := func(now, last uint64) uint64 {
		if now >= last {
			return now - last
		}
		return now // counters were reset (reboot): everything since boot is new
	}
	dRx, dTx := delta(cur.Rx, s.LastRx), delta(cur.Tx, s.LastTx)
	if dt := float64(ms-s.LastTS) / 1000; dt > 0 {
		s.RateRx, s.RateTx = float64(dRx)/dt, float64(dTx)/dt
	}
	s.LastRx, s.LastTx, s.LastTS = cur.Rx, cur.Tx, ms
	s.Rx += dRx
	s.Tx += dTx
	day := now.Format("2006-01-02")
	if n := len(s.Days); n == 0 || s.Days[n-1].Date != day {
		s.Days = append(s.Days, dayTotal{Date: day})
		if len(s.Days) > maxDays {
			s.Days = s.Days[len(s.Days)-maxDays:]
		}
	}
	s.Days[len(s.Days)-1].Rx += dRx
	s.Days[len(s.Days)-1].Tx += dTx
}

// trafficTick is called by the daemon every interval.
func trafficTick(now time.Time) {
	cfg, err := loadTrafficConfig()
	if err != nil {
		return
	}
	dev, err := readNetDev()
	if err != nil {
		return
	}
	iface := pickIface(cfg, dev)
	if iface == "" {
		return
	}
	s := loadTrafficState()
	s.advance(iface, dev[iface], now, cfg.ResetDay)
	if err := writeJSONAtomic(trafficStatePath(), s, 0o644); err != nil {
		logf("запись %s: %v", trafficStatePath(), err)
	}
}

func counted(cfg trafficConfig, rx, tx uint64) uint64 {
	switch cfg.Count {
	case "in":
		return rx
	case "out":
		return tx
	}
	return rx + tx
}

// netSnap is what the bandwidth alerts look at; nil in the snapshot = unknown.
type netSnap struct {
	InMbit, OutMbit float64
	UsagePct        float64 // of the port speed; -1 unknown
	QuotaPct        float64 // of the monthly limit; -1 unknown
	Detail          string
	DetailEn        string
}

// freshNet reads the daemon's numbers if they are recent.
func freshNet(now time.Time) *netSnap {
	cfg, err := loadTrafficConfig()
	if err != nil {
		return nil
	}
	s := loadTrafficState()
	if s.LastTS == 0 || now.UnixMilli()-s.LastTS > 90_000 {
		return nil
	}
	n := &netSnap{
		InMbit:   round1(s.RateRx * 8 / 1e6),
		OutMbit:  round1(s.RateTx * 8 / 1e6),
		UsagePct: -1,
		QuotaPct: -1,
	}
	if cfg.CapacityMbit > 0 {
		n.UsagePct = round1(math.Max(n.InMbit, n.OutMbit) / cfg.CapacityMbit * 100)
	}
	if cfg.QuotaGB > 0 {
		used := counted(cfg, s.Rx, s.Tx)
		n.QuotaPct = round1(float64(used) / (cfg.QuotaGB * 1e9) * 100)
		n.Detail = fmt.Sprintf("%s из %s", formatGB(float64(used), langRU), formatGB(cfg.QuotaGB*1e9, langRU))
		n.DetailEn = fmt.Sprintf("%s of %s", formatGB(float64(used), langEN), formatGB(cfg.QuotaGB*1e9, langEN))
	}
	return n
}

func formatGB(bytes float64, lg lang) string {
	if bytes >= 1e12 {
		return strconv.FormatFloat(math.Round(bytes/1e10)/100, 'f', -1, 64) + TL(lg, " ТБ", " TB")
	}
	return strconv.FormatFloat(math.Round(bytes/1e8)/10, 'f', -1, 64) + TL(lg, " ГБ", " GB")
}

type trafficStatus struct {
	Config      trafficConfig `json:"config"`
	Iface       string        `json:"iface"`
	Ifaces      []string      `json:"ifaces"`
	Counting    bool          `json:"counting"` // the daemon is updating the totals
	PeriodStart string        `json:"periodStart"`
	PeriodEnd   string        `json:"periodEnd"` // next reset
	Rx          uint64        `json:"rx"`
	Tx          uint64        `json:"tx"`
	Used        uint64        `json:"used"`
	QuotaBytes  uint64        `json:"quotaBytes"`
	PrevStart   string        `json:"prevStart,omitempty"`
	PrevUsed    uint64        `json:"prevUsed"`
	Days        []dayTotal    `json:"days"`
	RateRx      float64       `json:"rateRx"`
	RateTx      float64       `json:"rateTx"`
	Since       int64         `json:"since"`
}

func cmdTraffic(sub string, args []string) (any, error) {
	switch sub {
	case "status":
		if len(args) != 0 {
			return nil, badArgs("%s", T("Лишние аргументы", "Unexpected arguments"))
		}
		return trafficStatusNow(time.Now())
	case "set":
		return trafficSet(args)
	case "reset":
		if err := requireRoot(); err != nil {
			return nil, err
		}
		s := loadTrafficState()
		s.Rx, s.Tx, s.Days, s.Since = 0, 0, nil, nowMs()
		if err := ensureStateDir(); err != nil {
			return nil, failed(T("Не удалось создать %s: %v", "Failed to create %s: %v"), stateDir, err)
		}
		if err := writeJSONAtomic(trafficStatePath(), s, 0o644); err != nil {
			return nil, failed(T("Не удалось сохранить: %v", "Failed to save: %v"), err)
		}
		return trafficStatusNow(time.Now())
	}
	return nil, badArgs("%s", usageText("smagent traffic <status|set|reset> ..."))
}

func trafficStatusNow(now time.Time) (*trafficStatus, error) {
	cfg, err := loadTrafficConfig()
	if err != nil {
		return nil, permErr(err, trafficConfigPath())
	}
	s := loadTrafficState()
	dev, _ := readNetDev()
	st := &trafficStatus{Config: cfg, Iface: s.Iface, Ifaces: []string{}, Days: s.Days}
	for n := range dev {
		if !reVirtualIface.MatchString(n) {
			st.Ifaces = append(st.Ifaces, n)
		}
	}
	sortStrings(st.Ifaces)
	if st.Iface == "" {
		st.Iface = pickIface(cfg, dev)
	}
	if st.Days == nil {
		st.Days = []dayTotal{}
	}
	start := periodStart(now, cfg.ResetDay)
	st.PeriodStart = start.Format("2006-01-02")
	st.PeriodEnd = start.AddDate(0, 1, 0).Format("2006-01-02")
	st.Counting = s.LastTS > 0 && now.UnixMilli()-s.LastTS < 90_000
	if s.PeriodStart == st.PeriodStart {
		st.Rx, st.Tx = s.Rx, s.Tx
		st.PrevStart = s.PrevStart
		st.PrevUsed = counted(cfg, s.PrevRx, s.PrevTx)
	} else if s.PeriodStart != "" {
		// The daemon hasn't rolled over yet: what we have is last period.
		st.PrevStart = s.PeriodStart
		st.PrevUsed = counted(cfg, s.Rx, s.Tx)
	}
	st.Used = counted(cfg, st.Rx, st.Tx)
	st.QuotaBytes = uint64(cfg.QuotaGB * 1e9)
	if st.Counting {
		st.RateRx, st.RateTx = s.RateRx, s.RateTx
	}
	st.Since = s.Since
	return st, nil
}

var reIfaceName = regexp.MustCompile(`^[A-Za-z0-9_.:@ ()-]{1,64}$`)

// trafficSet takes key=value pairs: quota=GB resetDay=N count=both|in|out iface=NAME capacity=Mbit.
func trafficSet(args []string) (any, error) {
	if len(args) == 0 {
		return nil, badArgs("%s", usageText(T("smagent traffic set quota=<ГБ> resetDay=<1-28> count=<both|in|out> iface=<имя|auto> capacity=<Мбит/с>", "smagent traffic set quota=<GB> resetDay=<1-28> count=<both|in|out> iface=<name|auto> capacity=<Mbit/s>")))
	}
	cfg, err := loadTrafficConfig()
	if err != nil {
		return nil, permErr(err, trafficConfigPath())
	}
	for _, a := range args {
		k, v, ok := strings.Cut(a, "=")
		if !ok {
			return nil, badArgs(T("Ожидается ключ=значение: %q", "Expected key=value: %q"), a)
		}
		num := func(max float64) (float64, error) {
			f, err := strconv.ParseFloat(v, 64)
			if err != nil || math.IsNaN(f) || f < 0 || f > max {
				return 0, badArgs(T("Некорректное значение %s: %q", "Invalid value of %s: %q"), k, v)
			}
			return f, nil
		}
		switch k {
		case "quota":
			if cfg.QuotaGB, err = num(1e7); err != nil {
				return nil, err
			}
		case "capacity":
			if cfg.CapacityMbit, err = num(1e6); err != nil {
				return nil, err
			}
		case "resetDay":
			d, err := strconv.Atoi(v)
			if err != nil || d < 1 || d > 28 {
				return nil, badArgs("%s", T("resetDay должен быть от 1 до 28", "resetDay must be 1 to 28"))
			}
			cfg.ResetDay = d
		case "count":
			if v != "both" && v != "in" && v != "out" {
				return nil, badArgs("%s", T("count: both, in или out", "count: both, in or out"))
			}
			cfg.Count = v
		case "iface":
			if v == "auto" || v == "" {
				cfg.Iface = ""
			} else if !reIfaceName.MatchString(v) {
				return nil, badArgs("%s", T("Некорректное имя интерфейса", "Invalid interface name"))
			} else {
				cfg.Iface = v
			}
		default:
			return nil, badArgs(T("Неизвестный параметр %q", "Unknown parameter %q"), k)
		}
	}
	if err := requireRoot(); err != nil {
		return nil, err
	}
	if err := ensureConfigDir(); err != nil {
		return nil, failed(T("Не удалось создать %s: %v", "Failed to create %s: %v"), configDir, err)
	}
	if err := writeJSONAtomic(trafficConfigPath(), cfg, 0o600); err != nil {
		return nil, failed(T("Не удалось сохранить: %v", "Failed to save: %v"), err)
	}
	return trafficStatusNow(time.Now())
}

func sortStrings(a []string) {
	for i := 1; i < len(a); i++ {
		for j := i; j > 0 && a[j] < a[j-1]; j-- {
			a[j], a[j-1] = a[j-1], a[j]
		}
	}
}
