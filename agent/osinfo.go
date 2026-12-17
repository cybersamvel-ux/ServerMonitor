package main

import (
	"os"
	"runtime"
	"strings"
	"sync"
)

// platformInfo tells the app what kind of system this is, so it can pick
// the right commands (package manager, service manager) and hide what
// doesn't exist here.
type platformInfo struct {
	Family  string   `json:"family"`            // linux, freebsd, windows, darwin
	Distro  string   `json:"distro"`            // os-release ID (ubuntu, alpine, …), freebsd, windows
	Version string   `json:"version"`           // VERSION_ID, FreeBSD release, Windows build
	Like    []string `json:"like,omitempty"`    // ID_LIKE
	Pretty  string   `json:"pretty"`            // "Ubuntu 24.04.1 LTS"
	Init    string   `json:"init"`              // systemd, openrc, runit, sysv, bsdrc, windows, unknown
	PM      string   `json:"pm,omitempty"`      // apt, dnf, yum, apk, pacman, zypper, pkg, winget
	Sudo    string   `json:"sudo,omitempty"`    // sudo, doas
	Busybox bool     `json:"busybox,omitempty"` // core tools are BusyBox (Alpine)
}

func osReleaseValues(content string) map[string]string {
	vals := map[string]string{}
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		i := strings.IndexByte(line, '=')
		if i <= 0 || strings.HasPrefix(line, "#") {
			continue
		}
		v := strings.Trim(strings.TrimSpace(line[i+1:]), `"'`)
		vals[line[:i]] = v
	}
	return vals
}

func dirExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.IsDir()
}

// initSystem: what starts services here.
func initSystem() string {
	switch runtime.GOOS {
	case "windows":
		return "windows"
	case "freebsd":
		return "bsdrc"
	case "darwin":
		return "launchd"
	}
	switch {
	case hasSystemd():
		return "systemd"
	case dirExists("/run/openrc") || hasCmd("openrc-run") && hasCmd("rc-service"):
		return "openrc"
	case dirExists("/run/runit") || dirExists("/etc/runit/runsvdir"):
		return "runit"
	case dirExists("/etc/init.d"):
		return "sysv"
	}
	return "unknown"
}

func packageManager() string {
	if runtime.GOOS == "windows" {
		if hasCmd("winget") {
			return "winget"
		}
		return ""
	}
	// Order matters: dnf before yum (yum is a dnf alias on new RHEL), apt last
	// among the Linux ones because some distros ship apt as a helper.
	for _, pm := range []string{"apk", "pacman", "zypper", "dnf", "yum", "apt-get", "pkg"} {
		if hasCmd(pm) {
			if pm == "apt-get" {
				return "apt"
			}
			return pm
		}
	}
	return ""
}

var (
	platformOnce sync.Once
	platformVal  platformInfo
)

func detectPlatform() platformInfo {
	platformOnce.Do(func() {
		p := platformInfo{Family: runtime.GOOS, Init: initSystem(), PM: packageManager()}
		switch runtime.GOOS {
		case "linux":
			for _, f := range []string{"/etc/os-release", "/usr/lib/os-release"} {
				if s, err := readFileString(f); err == nil {
					v := osReleaseValues(s)
					p.Distro, p.Version, p.Pretty = v["ID"], v["VERSION_ID"], parseOSRelease(s)
					if like := strings.Fields(v["ID_LIKE"]); len(like) > 0 {
						p.Like = like
					}
					break
				}
			}
			if fi, err := os.Readlink("/bin/sh"); err == nil && strings.Contains(fi, "busybox") {
				p.Busybox = true
			}
			if p.Pretty == "" {
				p.Pretty = "Linux"
			}
		case "freebsd":
			p.Distro, p.Version = "freebsd", kernelRelease()
			if out, _, err := runCmd("freebsd-version"); err == nil && strings.TrimSpace(out) != "" {
				p.Version = strings.TrimSpace(out)
			}
			p.Pretty = "FreeBSD " + p.Version
		case "windows":
			p.Distro, p.Version, p.Pretty = "windows", kernelRelease(), windowsName()
		default:
			p.Distro, p.Pretty = runtime.GOOS, runtime.GOOS
		}
		if runtime.GOOS != "windows" {
			if hasCmd("sudo") {
				p.Sudo = "sudo"
			} else if hasCmd("doas") {
				p.Sudo = "doas"
			}
		}
		platformVal = p
	})
	return platformVal
}
