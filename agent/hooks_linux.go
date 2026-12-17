//go:build linux

package main

import (
	"strings"
)

// Linux reads everything from /proc (procRoot is redirected in tests).

func readCPUSample() (cpuSample, int, error) {
	c, err := readFileString(procPath("stat"))
	if err != nil {
		return cpuSample{}, 0, err
	}
	return parseProcStatCPU(c)
}

func readMemory() (mem, swap usagePair, err error) {
	s, err := readFileString(procPath("meminfo"))
	if err != nil {
		return mem, swap, err
	}
	mem, swap = memFromMeminfo(parseMeminfo(s))
	return mem, swap, nil
}

func readLoad() [3]float64 {
	s, err := readFileString(procPath("loadavg"))
	if err != nil {
		return [3]float64{}
	}
	l, _ := parseLoadavg(s)
	return l
}

func readUptime() float64 {
	s, err := readFileString(procPath("uptime"))
	if err != nil {
		return 0
	}
	return parseUptime(s)
}

func cpuModel() string {
	s, _ := readFileString(procPath("cpuinfo"))
	return parseCPUModel(s)
}

func kernelRelease() string {
	s, _ := readFileString(procPath("sys/kernel/osrelease"))
	return strings.TrimSpace(s)
}

func platformName() string { return platformString(kernelRelease()) }

func rootPath() string { return "/" }
