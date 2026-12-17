package main

import (
	"errors"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	swapFilePath    = "/swapfile"
	swapLongTimeout = 30 * time.Minute
)

type swapDevice struct {
	Path string `json:"path"`
	Type string `json:"type"`
	Size uint64 `json:"size"`
	Used uint64 `json:"used"`
}

type swapStatus struct {
	Total      uint64       `json:"total"`
	Used       uint64       `json:"used"`
	Swappiness int          `json:"swappiness"`
	Devices    []swapDevice `json:"devices"`
}

// unescapeRaw decodes \xNN escapes used by util-linux --raw output.
func unescapeRaw(s string) string {
	if !strings.Contains(s, `\x`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) && s[i+1] == 'x' {
			if v, err := strconv.ParseUint(s[i+2:i+4], 16, 8); err == nil {
				b.WriteByte(byte(v))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// parseSwapon parses `swapon --show --bytes --noheadings --raw` (NAME TYPE SIZE USED PRIO).
func parseSwapon(out string) []swapDevice {
	devs := []swapDevice{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 4 {
			continue
		}
		size, err1 := strconv.ParseUint(f[2], 10, 64)
		used, err2 := strconv.ParseUint(f[3], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		devs = append(devs, swapDevice{Path: unescapeRaw(f[0]), Type: f[1], Size: size, Used: used})
	}
	return devs
}

// parseProcSwaps parses /proc/swaps (sizes in KiB).
func parseProcSwaps(content string) []swapDevice {
	devs := []swapDevice{}
	for i, line := range strings.Split(content, "\n") {
		if i == 0 {
			continue
		}
		f := strings.Fields(line)
		if len(f) < 4 {
			continue
		}
		size, err1 := strconv.ParseUint(f[2], 10, 64)
		used, err2 := strconv.ParseUint(f[3], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		devs = append(devs, swapDevice{Path: strings.ReplaceAll(f[0], `\040`, " "), Type: f[1], Size: size * 1024, Used: used * 1024})
	}
	return devs
}

func readSwappiness() int {
	s, err := readFileString(procPath("sys/vm/swappiness"))
	if err != nil {
		return 0
	}
	n, _ := strconv.Atoi(strings.TrimSpace(s))
	return n
}

func swapDevices() []swapDevice {
	if hasCmd("swapon") {
		out, _, err := runCmd("swapon", "--show=NAME,TYPE,SIZE,USED,PRIO", "--bytes", "--noheadings", "--raw")
		if err == nil {
			return parseSwapon(out)
		}
	}
	if c, err := readFileString(procPath("swaps")); err == nil {
		return parseProcSwaps(c)
	}
	return []swapDevice{}
}

func getSwapStatus() (*swapStatus, error) {
	st := &swapStatus{Devices: swapDevices(), Swappiness: readSwappiness()}
	if c, err := readFileString(procPath("meminfo")); err == nil {
		_, sw := memFromMeminfo(parseMeminfo(c))
		st.Total, st.Used = sw.Total, sw.Used
	} else {
		for _, d := range st.Devices {
			st.Total += d.Size
			st.Used += d.Used
		}
	}
	return st, nil
}

// fstabHasEntry reports whether fstab has a line whose first field is path.
func fstabHasEntry(content, path string) bool {
	for _, line := range strings.Split(content, "\n") {
		f := strings.Fields(line)
		if len(f) > 0 && !strings.HasPrefix(f[0], "#") && f[0] == path {
			return true
		}
	}
	return false
}

// fstabAddSwap appends a swap entry for path if missing.
func fstabAddSwap(content, path string) string {
	if fstabHasEntry(content, path) {
		return content
	}
	if content != "" && !strings.HasSuffix(content, "\n") {
		content += "\n"
	}
	return content + path + " none swap sw 0 0\n"
}

// fstabRemove removes non-comment lines whose first field is path.
func fstabRemove(content, path string) string {
	lines := strings.SplitAfter(content, "\n")
	var b strings.Builder
	for _, line := range lines {
		f := strings.Fields(line)
		if len(f) > 0 && f[0] == path {
			continue
		}
		b.WriteString(line)
	}
	return b.String()
}

func updateFstab(fn func(string) string) error {
	const p = "/etc/fstab"
	c, err := readFileString(p)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	perm := os.FileMode(0o644)
	if fi, err := os.Stat(p); err == nil {
		perm = fi.Mode().Perm()
	}
	n := fn(c)
	if n == c {
		return nil
	}
	return writeFileAtomic(p, []byte(n), perm)
}

func swapIsActive(path string) bool {
	for _, d := range swapDevices() {
		if d.Path == path {
			return true
		}
	}
	return false
}

func createSwapFile(sizeMB int) error {
	tryFallocate := hasCmd("fallocate")
	for attempt := 0; attempt < 2; attempt++ {
		useDD := !tryFallocate || attempt == 1
		os.Remove(swapFilePath)
		if useDD {
			_, stderr, err := runCmdTimeout(swapLongTimeout, "dd", "if=/dev/zero", "of="+swapFilePath, "bs=1M", "count="+strconv.Itoa(sizeMB), "status=none")
			if err != nil {
				os.Remove(swapFilePath)
				return cmdFailed("dd", stderr, err)
			}
		} else {
			if _, _, err := runCmd("fallocate", "-l", strconv.Itoa(sizeMB)+"M", swapFilePath); err != nil {
				continue // fall back to dd
			}
		}
		if err := os.Chmod(swapFilePath, 0o600); err != nil {
			os.Remove(swapFilePath)
			return failed("chmod %s: %v", swapFilePath, err)
		}
		if _, stderr, err := runCmd("mkswap", swapFilePath); err != nil {
			os.Remove(swapFilePath)
			return cmdFailed("mkswap", stderr, err)
		}
		_, stderr, err := runCmd("swapon", swapFilePath)
		if err == nil {
			return nil
		}
		if useDD {
			os.Remove(swapFilePath)
			return cmdFailed("swapon", stderr, err)
		}
		// fallocate-created files are rejected by some filesystems ("has holes") — retry with dd.
	}
	os.Remove(swapFilePath)
	return failed("Не удалось создать swap-файл")
}

func cmdSwap(sub string, args []string) (any, error) {
	switch sub {
	case "status":
		if len(args) != 0 {
			return nil, badArgs("Лишние аргументы")
		}
		return getSwapStatus()
	case "create":
		if len(args) != 1 {
			return nil, badArgs("Использование: smagent swap create <sizeMB>")
		}
		size, err := strconv.Atoi(args[0])
		if err != nil || size < 64 || size > 65536 {
			return nil, badArgs("Размер swap должен быть от 64 до 65536 МБ")
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if _, err := os.Lstat(swapFilePath); err == nil {
			return nil, failed("Файл %s уже существует", swapFilePath)
		}
		if avail, err := diskAvailable("/"); err == nil {
			need := uint64(size)*1024*1024 + 256*1024*1024
			if avail < need {
				return nil, failed("Недостаточно места на диске: нужно %d МБ (+256 МБ запас), свободно %d МБ", size, avail/1024/1024)
			}
		}
		if !hasCmd("mkswap") || !hasCmd("swapon") {
			return nil, newErr(codeNotSupported, "Не найдены mkswap/swapon")
		}
		if err := createSwapFile(size); err != nil {
			return nil, err
		}
		if err := updateFstab(func(c string) string { return fstabAddSwap(c, swapFilePath) }); err != nil {
			return nil, failed("Swap включён, но не удалось записать /etc/fstab: %v", err)
		}
		return empty{}, nil
	case "remove":
		if len(args) != 0 {
			return nil, badArgs("Лишние аргументы")
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if _, err := os.Lstat(swapFilePath); err != nil {
			return nil, newErr(codeNotFound, "Файл %s не найден", swapFilePath)
		}
		if swapIsActive(swapFilePath) {
			if _, stderr, err := runCmdTimeout(swapLongTimeout, "swapoff", swapFilePath); err != nil {
				return nil, cmdFailed("swapoff (возможно, не хватает RAM)", stderr, err)
			}
		}
		if err := os.Remove(swapFilePath); err != nil {
			return nil, failed("Не удалось удалить %s: %v", swapFilePath, err)
		}
		if err := updateFstab(func(c string) string { return fstabRemove(c, swapFilePath) }); err != nil {
			return nil, failed("Не удалось обновить /etc/fstab: %v", err)
		}
		return empty{}, nil
	case "swappiness":
		if len(args) != 1 {
			return nil, badArgs("Использование: smagent swap swappiness <0-100>")
		}
		n, err := strconv.Atoi(args[0])
		if err != nil || n < 0 || n > 100 {
			return nil, badArgs("swappiness должен быть от 0 до 100")
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		v := strconv.Itoa(n)
		if hasCmd("sysctl") {
			if _, stderr, err := runCmd("sysctl", "-w", "vm.swappiness="+v); err != nil {
				return nil, cmdFailed("sysctl", stderr, err)
			}
		} else if err := os.WriteFile(procPath("sys/vm/swappiness"), []byte(v), 0o644); err != nil {
			return nil, failed("Не удалось установить swappiness: %v", err)
		}
		if err := os.MkdirAll("/etc/sysctl.d", 0o755); err != nil {
			return nil, failed("Не удалось создать /etc/sysctl.d: %v", err)
		}
		content := "# Managed by smagent (ServerMonitor)\nvm.swappiness = " + v + "\n"
		if err := writeFileAtomic("/etc/sysctl.d/99-smagent.conf", []byte(content), 0o644); err != nil {
			return nil, failed("Не удалось записать /etc/sysctl.d/99-smagent.conf: %v", err)
		}
		return empty{}, nil
	}
	return nil, badArgs("Неизвестная команда swap %q", sub)
}
