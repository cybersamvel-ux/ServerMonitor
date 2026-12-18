package main

// Long metrics history (roadmap section 9): the daemon writes one point every
// 5 minutes to a file per day and keeps 31 days. `smagent history <hours>`
// returns points averaged down to at most ~300, plus a summary for reports:
// availability, downtime, peaks, averages, traffic.

import (
	"bufio"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	histEvery = 5 * time.Minute
	histKeep  = 31 // days
	// A gap between points longer than this is counted as downtime.
	histGap = 12 * time.Minute
)

// histPoint is stored as a JSON array: [ts, cpu, cpuMax, mem, disk, load, rx, tx]
// ts unix sec; cpu/mem/disk %; load = max load1; rx/tx bytes per second.
type histPoint [8]float64

func historyDir() string { return filepath.Join(stateDir, "history") }

// The mutex stays outside the data: resetting the data while it is held must not
// overwrite the lock (that made the deferred Unlock crash: "unlock of unlocked mutex").
type histAcc struct {
	sync.Mutex
	histData
}

type histData struct {
	start         time.Time
	n             int
	cpuSum, cpuMx float64
	memN          int
	memSum        float64
	loadMx        float64
	rx0, tx0      uint64
	hasNet        bool
}

var hist histAcc

func netTotals() (rx, tx uint64, ok bool) {
	dev, err := readNetDev()
	if err != nil {
		return 0, 0, false
	}
	for name, c := range dev {
		if reVirtualIface.MatchString(name) {
			continue
		}
		rx += c.Rx
		tx += c.Tx
	}
	return rx, tx, true
}

// historyTick is called by the daemon every 15 s with the CPU sample it took.
func historyTick(now time.Time, cpu float64) {
	hist.Lock()
	defer hist.Unlock()
	if hist.start.IsZero() {
		hist.start = now
		hist.rx0, hist.tx0, hist.hasNet = netTotals()
	}
	if cpu >= 0 {
		hist.n++
		hist.cpuSum += cpu
		hist.cpuMx = math.Max(hist.cpuMx, cpu)
	}
	if c, err := readFileString(procPath("meminfo")); err == nil {
		mem, _ := memFromMeminfo(parseMeminfo(c))
		hist.memSum += pct(mem.Used, mem.Total)
		hist.memN++
	}
	if c, err := readFileString(procPath("loadavg")); err == nil {
		if l, err := parseLoadavg(c); err == nil {
			hist.loadMx = math.Max(hist.loadMx, l[0])
		}
	}
	if now.Sub(hist.start) < histEvery {
		return
	}
	samples := math.Max(1, float64(hist.n))
	// Memory is averaged over its own samples: a tick without a CPU sample still reads it.
	p := histPoint{float64(now.Unix()), round1(hist.cpuSum / samples), round1(hist.cpuMx), round1(hist.memSum / math.Max(1, float64(hist.memN)))}
	if t, u, err := diskUsage("/"); err == nil {
		p[4] = round1(pct(u, t))
	}
	p[5] = math.Round(hist.loadMx*100) / 100
	if rx, tx, ok := netTotals(); ok && hist.hasNet && rx >= hist.rx0 && tx >= hist.tx0 {
		sec := now.Sub(hist.start).Seconds()
		p[6] = math.Round(float64(rx-hist.rx0) / sec)
		p[7] = math.Round(float64(tx-hist.tx0) / sec)
	}
	hist.histData = histData{}
	hist.start = now
	hist.rx0, hist.tx0, hist.hasNet = netTotals()
	if err := appendHistory(now, p); err != nil {
		logf("запись истории: %v", err)
	}
}

func appendHistory(now time.Time, p histPoint) error {
	if err := os.MkdirAll(historyDir(), 0o755); err != nil {
		return err
	}
	name := filepath.Join(historyDir(), now.UTC().Format("2006-01-02")+".jsonl")
	f, err := os.OpenFile(name, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	b, _ := json.Marshal(p)
	_, err = f.Write(append(b, '\n'))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	pruneHistory(now)
	return err
}

func pruneHistory(now time.Time) {
	cut := now.UTC().AddDate(0, 0, -histKeep).Format("2006-01-02")
	ents, _ := os.ReadDir(historyDir())
	for _, e := range ents {
		day := strings.TrimSuffix(e.Name(), ".jsonl")
		if day != e.Name() && day < cut {
			os.Remove(filepath.Join(historyDir(), e.Name()))
		}
	}
}

// readHistory returns points with ts >= from, oldest first.
func readHistory(from time.Time) []histPoint {
	var pts []histPoint
	first := from.UTC().Format("2006-01-02")
	ents, _ := os.ReadDir(historyDir())
	for _, e := range ents {
		day := strings.TrimSuffix(e.Name(), ".jsonl")
		if day == e.Name() || day < first {
			continue
		}
		f, err := os.Open(filepath.Join(historyDir(), e.Name()))
		if err != nil {
			continue
		}
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			var p histPoint
			if json.Unmarshal(sc.Bytes(), &p) == nil && int64(p[0]) >= from.Unix() {
				pts = append(pts, p)
			}
		}
		f.Close()
	}
	sort.Slice(pts, func(i, j int) bool { return pts[i][0] < pts[j][0] })
	return pts
}

type peak struct {
	V  float64 `json:"v"`
	TS int64   `json:"ts"`
}

type downtime struct {
	From int64 `json:"from"`
	To   int64 `json:"to"`
}

type histSummary struct {
	From      int64      `json:"from"` // first point, unix sec
	To        int64      `json:"to"`
	Covered   float64    `json:"covered"` // seconds with data
	UptimePct float64    `json:"uptimePct"`
	Downtimes []downtime `json:"downtimes"`
	CPUAvg    float64    `json:"cpuAvg"`
	CPUPeak   peak       `json:"cpuPeak"`
	MemAvg    float64    `json:"memAvg"`
	MemPeak   peak       `json:"memPeak"`
	LoadPeak  peak       `json:"loadPeak"`
	DiskFrom  float64    `json:"diskFrom"`
	DiskTo    float64    `json:"diskTo"`
	RxBytes   float64    `json:"rxBytes"`
	TxBytes   float64    `json:"txBytes"`
	Boots     []int64    `json:"boots,omitempty"` // reboots inside the period (unix sec)
}

// summarize: availability counts the time between the first point and now;
// a gap longer than histGap is downtime (server or agent was off).
func summarize(pts []histPoint, now time.Time) histSummary {
	s := histSummary{Downtimes: []downtime{}}
	if len(pts) == 0 {
		return s
	}
	s.From, s.To = int64(pts[0][0]), int64(pts[len(pts)-1][0])
	step := histEvery.Seconds()
	gap := histGap.Seconds()
	var cpu, mem float64
	prev := pts[0][0] - step
	for _, p := range pts {
		ts := p[0]
		if d := ts - prev; d > gap {
			s.Downtimes = append(s.Downtimes, downtime{From: int64(prev), To: int64(ts - step)})
			s.Covered += step
		} else {
			s.Covered += d
		}
		cpu += p[1]
		mem += p[3]
		if p[2] > s.CPUPeak.V {
			s.CPUPeak = peak{p[2], int64(ts)}
		}
		if p[3] > s.MemPeak.V {
			s.MemPeak = peak{p[3], int64(ts)}
		}
		if p[5] > s.LoadPeak.V {
			s.LoadPeak = peak{p[5], int64(ts)}
		}
		s.RxBytes += p[6] * math.Min(ts-prev, step)
		s.TxBytes += p[7] * math.Min(ts-prev, step)
		prev = ts
	}
	// Silence since the last point counts too (the daemon is down right now).
	if tail := float64(now.Unix()) - prev; tail > gap {
		s.Downtimes = append(s.Downtimes, downtime{From: int64(prev), To: now.Unix()})
	} else if tail > 0 {
		s.Covered += tail
	}
	n := float64(len(pts))
	s.CPUAvg, s.MemAvg = round1(cpu/n), round1(mem/n)
	s.DiskFrom, s.DiskTo = pts[0][4], pts[len(pts)-1][4]
	span := float64(now.Unix()) - (pts[0][0] - step)
	if span > 0 {
		s.UptimePct = math.Min(100, math.Round(s.Covered/span*10000)/100)
	}
	s.RxBytes, s.TxBytes = math.Round(s.RxBytes), math.Round(s.TxBytes)
	if bt := bootTime(); bt > s.From {
		s.Boots = []int64{bt}
	}
	return s
}

// downsample averages points into at most max buckets (peaks keep the max).
func downsample(pts []histPoint, max int) []histPoint {
	if len(pts) <= max {
		return pts
	}
	per := int(math.Ceil(float64(len(pts)) / float64(max)))
	out := make([]histPoint, 0, max)
	for i := 0; i < len(pts); i += per {
		end := min(i+per, len(pts))
		var b histPoint
		for _, p := range pts[i:end] {
			for k := 1; k < 8; k++ {
				switch k {
				case 2, 5:
					b[k] = math.Max(b[k], p[k])
				default:
					b[k] += p[k]
				}
			}
		}
		n := float64(end - i)
		for _, k := range []int{1, 3, 4, 6, 7} {
			b[k] = math.Round(b[k]/n*10) / 10
		}
		b[0] = pts[end-1][0]
		out = append(out, b)
	}
	return out
}

func cmdHistory(args []string) (any, error) {
	if len(args) < 1 || len(args) > 2 {
		return nil, badArgs("%s", usageText(T("smagent history <часы 1..744> [--summary]", "smagent history <hours 1..744> [--summary]")))
	}
	hours, err := strconv.Atoi(args[0])
	if err != nil || hours < 1 || hours > histKeep*24 {
		return nil, badArgs(T("Период — от 1 до %d часов", "Period must be 1 to %d hours"), histKeep*24)
	}
	onlySummary := len(args) == 2 && args[1] == "--summary"
	if len(args) == 2 && !onlySummary {
		return nil, badArgs(T("Неизвестный флаг %q", "Unknown flag %q"), args[1])
	}
	now := time.Now()
	pts := readHistory(now.Add(-time.Duration(hours) * time.Hour))
	res := struct {
		Now     int64       `json:"now"`
		Step    int         `json:"step"` // seconds between stored points
		Summary histSummary `json:"summary"`
		Points  []histPoint `json:"points,omitempty"`
	}{Now: now.Unix(), Step: int(histEvery.Seconds()), Summary: summarize(pts, now)}
	if !onlySummary {
		res.Points = downsample(pts, 300)
		if res.Points == nil {
			res.Points = []histPoint{}
		}
	}
	return res, nil
}
