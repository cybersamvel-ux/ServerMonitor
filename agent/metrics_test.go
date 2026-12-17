package main

import (
	"math"
	"testing"
)

const procStat1 = `cpu  1000 0 500 8000 500 0 0 0 0 0
cpu0 500 0 250 4000 250 0 0 0 0 0
cpu1 500 0 250 4000 250 0 0 0 0 0
intr 12345
ctxt 6789
`

const procStat2 = `cpu  1600 0 800 8400 600 0 0 0 0 0
cpu0 800 0 400 4200 300 0 0 0 0 0
cpu1 800 0 400 4200 300 0 0 0 0 0
`

func TestParseProcStatCPU(t *testing.T) {
	a, cores, err := parseProcStatCPU(procStat1)
	if err != nil {
		t.Fatal(err)
	}
	if cores != 2 {
		t.Fatalf("cores = %d", cores)
	}
	if a.Total != 10000 || a.Idle != 8500 {
		t.Fatalf("sample = %+v", a)
	}
	b, _, err := parseProcStatCPU(procStat2)
	if err != nil {
		t.Fatal(err)
	}
	// total delta 1400, idle delta 500 -> busy 900/1400 = 64.28..
	if u := cpuUsagePercent(a, b); u != 64.3 {
		t.Fatalf("usage = %v", u)
	}
	if u := cpuUsagePercent(b, a); u != 0 {
		t.Fatalf("reverse usage = %v", u)
	}
	if _, _, err := parseProcStatCPU("intr 1\n"); err == nil {
		t.Fatal("expected error")
	}
}

const meminfo = `MemTotal:        8000000 kB
MemFree:          500000 kB
MemAvailable:    6000000 kB
Buffers:          100000 kB
Cached:          1000000 kB
SwapTotal:       2097152 kB
SwapFree:        1048576 kB
HugePages_Total:       0
`

func TestParseMeminfo(t *testing.T) {
	m := parseMeminfo(meminfo)
	if m["MemTotal"] != 8000000*1024 || m["HugePages_Total"] != 0 {
		t.Fatalf("parse: %v", m)
	}
	mem, sw := memFromMeminfo(m)
	if mem.Total != 8000000*1024 || mem.Used != 2000000*1024 {
		t.Fatalf("mem = %+v", mem)
	}
	if sw.Total != 2097152*1024 || sw.Used != 1048576*1024 {
		t.Fatalf("swap = %+v", sw)
	}
	// Without MemAvailable (old kernels): Free+Buffers+Cached.
	delete(m, "MemAvailable")
	mem, _ = memFromMeminfo(m)
	if mem.Used != (8000000-1600000)*1024 {
		t.Fatalf("fallback mem = %+v", mem)
	}
}

func TestParseLoadUptimeModel(t *testing.T) {
	l, err := parseLoadavg("0.10 0.20 0.30 1/234 5678\n")
	if err != nil || l != [3]float64{0.1, 0.2, 0.3} {
		t.Fatalf("load = %v %v", l, err)
	}
	if u := parseUptime("123456.70 99999.00\n"); math.Abs(u-123456.7) > 1e-9 {
		t.Fatalf("uptime = %v", u)
	}
	if m := parseCPUModel("processor\t: 0\nmodel name\t: AMD EPYC 7B13\n"); m != "AMD EPYC 7B13" {
		t.Fatalf("model = %q", m)
	}
	if m := parseCPUModel("processor\t: 0\nBogoMIPS\t: 50.00\nHardware\t: BCM2835\n"); m != "BCM2835" {
		t.Fatalf("arm model = %q", m)
	}
	if p := platformString("6.8.0-45-generic"); p != "Linux 6.8.0" {
		t.Fatalf("platform = %q", p)
	}
	if os := parseOSRelease("NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\n"); os != "Ubuntu 24.04.1 LTS" {
		t.Fatalf("os = %q", os)
	}
}
