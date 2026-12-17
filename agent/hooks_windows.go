//go:build windows

package main

import (
	"errors"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	kernel32                 = windows.NewLazySystemDLL("kernel32.dll")
	procGetSystemTimes       = kernel32.NewProc("GetSystemTimes")
	procGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")
)

func ft(f windows.Filetime) uint64 { return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime) }

func readCPUSample() (cpuSample, int, error) {
	var idle, kernel, user windows.Filetime
	r, _, err := procGetSystemTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user)))
	if r == 0 {
		return cpuSample{}, 0, err
	}
	// Kernel time includes idle time.
	return cpuSample{Idle: ft(idle), Total: ft(kernel) + ft(user)}, runtime.NumCPU(), nil
}

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

func readMemory() (mem, swap usagePair, err error) {
	m := memoryStatusEx{Length: uint32(unsafe.Sizeof(memoryStatusEx{}))}
	if r, _, e := procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&m))); r == 0 {
		return mem, swap, e
	}
	mem = usagePair{Total: m.TotalPhys, Used: m.TotalPhys - m.AvailPhys}
	// The commit limit is RAM + page files: what's above RAM is the page file.
	if m.TotalPageFile > m.TotalPhys {
		swap.Total = m.TotalPageFile - m.TotalPhys
		usedCommit := m.TotalPageFile - m.AvailPageFile
		if usedCommit > mem.Used {
			swap.Used = min(usedCommit-mem.Used, swap.Total)
		}
	}
	return mem, swap, nil
}

// Windows has no load average.
func readLoad() [3]float64 { return [3]float64{} }

func readUptime() float64 { return windows.DurationSinceBoot().Seconds() }

func regString(path, name string) string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, path, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	s, _, _ := k.GetStringValue(name)
	return strings.TrimSpace(s)
}

func cpuModel() string {
	return regString(`HARDWARE\DESCRIPTION\System\CentralProcessor\0`, "ProcessorNameString")
}

func kernelRelease() string {
	v := windows.RtlGetVersion()
	return strconv.Itoa(int(v.MajorVersion)) + "." + strconv.Itoa(int(v.MinorVersion)) + "." + strconv.Itoa(int(v.BuildNumber))
}

// windowsName: "Windows Server 2022 Datacenter" (build 22000+ client is Windows 11,
// though the registry still says 10).
func windowsName() string {
	name := regString(`SOFTWARE\Microsoft\Windows NT\CurrentVersion`, "ProductName")
	if name == "" {
		name = "Windows"
	}
	if v := windows.RtlGetVersion(); v.BuildNumber >= 22000 && strings.HasPrefix(name, "Windows 10") {
		name = "Windows 11" + strings.TrimPrefix(name, "Windows 10")
	}
	return name
}

func platformName() string { return windowsName() + " " + kernelRelease() }

func rootPath() string {
	d := os.Getenv("SystemDrive")
	if d == "" {
		d = "C:"
	}
	return d + `\`
}

func diskUsage(path string) (total, used uint64, err error) {
	var free, tot, totFree uint64
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return 0, 0, err
	}
	if err := windows.GetDiskFreeSpaceEx(p, &free, &tot, &totFree); err != nil {
		return 0, 0, err
	}
	return tot, tot - totFree, nil
}

func diskAvailable(path string) (uint64, error) {
	var free, tot, totFree uint64
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	if err := windows.GetDiskFreeSpaceEx(p, &free, &tot, &totFree); err != nil {
		return 0, err
	}
	return free, nil
}

func inodeUsage(string) (uint64, uint64, error) {
	return 0, 0, errors.New("no inodes on Windows")
}
