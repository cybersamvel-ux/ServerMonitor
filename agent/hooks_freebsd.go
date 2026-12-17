//go:build freebsd

package main

import (
	"encoding/binary"
	"errors"
	"runtime"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// FreeBSD: sysctl instead of /proc.

func readCPUSample() (cpuSample, int, error) {
	raw, err := unix.SysctlRaw("kern.cp_time")
	if err != nil {
		return cpuSample{}, 0, err
	}
	// user nice sys intr idle, as C longs.
	size := 8
	if len(raw) == 20 {
		size = 4
	}
	if len(raw) < 5*size {
		return cpuSample{}, 0, errors.New("kern.cp_time: short read")
	}
	var v [5]uint64
	for i := range v {
		if size == 8 {
			v[i] = binary.LittleEndian.Uint64(raw[i*8:])
		} else {
			v[i] = uint64(binary.LittleEndian.Uint32(raw[i*4:]))
		}
	}
	s := cpuSample{Idle: v[4]}
	for _, x := range v {
		s.Total += x
	}
	return s, runtime.NumCPU(), nil
}

func sysctlU64(name string) uint64 {
	raw, err := unix.SysctlRaw(name)
	if err != nil {
		return 0
	}
	switch len(raw) {
	case 8:
		return binary.LittleEndian.Uint64(raw)
	case 4:
		return uint64(binary.LittleEndian.Uint32(raw))
	}
	return 0
}

func readMemory() (mem, swap usagePair, err error) {
	mem.Total = sysctlU64("hw.physmem")
	if mem.Total == 0 {
		return mem, swap, errors.New("hw.physmem")
	}
	page := sysctlU64("vm.stats.vm.v_page_size")
	free := sysctlU64("vm.stats.vm.v_free_count") + sysctlU64("vm.stats.vm.v_inactive_count") +
		sysctlU64("vm.stats.vm.v_cache_count") + sysctlU64("vm.stats.vm.v_laundry_count")
	if avail := free * page; avail <= mem.Total {
		mem.Used = mem.Total - avail
	}
	// swapinfo -k: "Device 1K-blocks Used Avail Capacity", last line Total when several.
	if out, _, err := runCmdTimeout(5*time.Second, "swapinfo", "-k"); err == nil {
		for _, line := range strings.Split(out, "\n")[1:] {
			f := strings.Fields(line)
			if len(f) < 3 || f[0] == "Total" {
				continue
			}
			t, _ := strconv.ParseUint(f[1], 10, 64)
			u, _ := strconv.ParseUint(f[2], 10, 64)
			swap.Total += t * 1024
			swap.Used += u * 1024
		}
	}
	return mem, swap, nil
}

func readLoad() [3]float64 {
	var l [3]float64
	raw, err := unix.SysctlRaw("vm.loadavg")
	if err != nil || len(raw) < 24 {
		return l
	}
	scale := float64(binary.LittleEndian.Uint64(raw[16:]))
	if scale == 0 {
		return l
	}
	for i := 0; i < 3; i++ {
		l[i] = round1(float64(binary.LittleEndian.Uint32(raw[i*4:]))/scale*100) / 100
	}
	return l
}

func readUptime() float64 {
	tv, err := unix.SysctlTimeval("kern.boottime")
	if err != nil {
		return 0
	}
	return time.Since(time.Unix(tv.Sec, int64(tv.Usec)*1000)).Seconds()
}

func cpuModel() string { s, _ := unix.Sysctl("hw.model"); return strings.TrimSpace(s) }

func kernelRelease() string { s, _ := unix.Sysctl("kern.osrelease"); return strings.TrimSpace(s) }

func platformName() string { return "FreeBSD " + kernelRelease() }

func rootPath() string { return "/" }
