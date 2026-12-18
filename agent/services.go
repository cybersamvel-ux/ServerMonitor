package main

import (
	"encoding/json"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

type serviceUnit struct {
	Name        string `json:"name"`
	Active      string `json:"active"`
	Sub         string `json:"sub"`
	Description string `json:"description"`
}

// parseSystemctlUnits parses `systemctl list-units --type=service --no-legend --plain`.
// Columns: UNIT LOAD ACTIVE SUB DESCRIPTION...
func parseSystemctlUnits(out string) []serviceUnit {
	res := []serviceUnit{}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		line = strings.TrimPrefix(line, "●")
		line = strings.TrimPrefix(line, "*")
		f := strings.Fields(line)
		if len(f) < 4 || !strings.HasSuffix(f[0], ".service") {
			continue
		}
		res = append(res, serviceUnit{Name: f[0], Active: f[2], Sub: f[3], Description: strings.Join(f[4:], " ")})
	}
	return res
}

// serviceInit: the service manager the services commands talk to, or an error.
func serviceInit() (string, error) {
	switch in := detectPlatform().Init; in {
	case "systemd", "openrc", "bsdrc", "windows":
		return in, nil
	}
	return "", newErr(codeNotSupported, "%s", T(
		"Управление сервисами поддерживается для systemd, OpenRC, FreeBSD и Windows",
		"Service management supports systemd, OpenRC, FreeBSD and Windows"))
}

// reRCStatus: " sshd      [  started  ]" from `rc-status -a`.
var reRCStatus = regexp.MustCompile(`^\s*(\S+)\s+\[\s*([a-z ]+?)\s*\]`)

// parseRCStatus maps OpenRC states onto systemd's active/sub pairs.
func parseRCStatus(out string) []serviceUnit {
	seen := map[string]bool{}
	res := []serviceUnit{}
	for _, line := range strings.Split(out, "\n") {
		m := reRCStatus.FindStringSubmatch(line)
		if m == nil || seen[m[1]] {
			continue
		}
		seen[m[1]] = true
		res = append(res, rcUnit(m[1], m[2]))
	}
	return res
}

func rcUnit(name, state string) serviceUnit {
	u := serviceUnit{Name: name, Active: "inactive", Sub: "dead"}
	switch state {
	case "started":
		u.Active, u.Sub = "active", "running"
	case "starting":
		u.Active, u.Sub = "activating", "start"
	case "crashed":
		u.Active, u.Sub = "failed", "failed"
	}
	return u
}

type winService struct {
	Name        string `json:"Name"`
	DisplayName string `json:"DisplayName"`
	State       string `json:"State"`
	StartMode   string `json:"StartMode"`
}

// parseWinServices: Win32_Service as JSON (one object or an array).
func parseWinServices(out string) []serviceUnit {
	var list []winService
	out = strings.TrimSpace(out)
	if strings.HasPrefix(out, "{") {
		var one winService
		if json.Unmarshal([]byte(out), &one) == nil {
			list = []winService{one}
		}
	} else {
		_ = json.Unmarshal([]byte(out), &list)
	}
	res := []serviceUnit{}
	for _, w := range list {
		// Skip disabled and stopped on-demand services: hundreds of them, never interesting.
		if w.State != "Running" && w.StartMode != "Auto" {
			continue
		}
		u := serviceUnit{Name: w.Name, Description: w.DisplayName, Active: "inactive", Sub: "dead"}
		switch w.State {
		case "Running":
			u.Active, u.Sub = "active", "running"
		case "Start Pending":
			u.Active, u.Sub = "activating", "start"
		case "Stop Pending":
			u.Active, u.Sub = "deactivating", "stop"
		case "Paused":
			u.Active, u.Sub = "active", "paused"
		}
		res = append(res, u)
	}
	return res
}

// serviceBaseName: "nginx.service" → "nginx" for managers without unit suffixes.
func serviceBaseName(name string) string { return strings.TrimSuffix(name, ".service") }

func bsdServiceRunning(name string) bool {
	_, _, err := runCmdTimeout(10*time.Second, "service", name, "status")
	return err == nil
}

func cmdServices() (any, error) {
	in, err := serviceInit()
	if err != nil {
		return nil, err
	}
	switch in {
	case "openrc":
		out, stderr, err := runCmd("rc-status", "-a", "-C")
		if err != nil && out == "" {
			return nil, cmdFailed("rc-status", stderr, err)
		}
		return parseRCStatus(out), nil
	case "bsdrc":
		out, stderr, err := runCmd("service", "-e")
		if err != nil {
			return nil, cmdFailed("service -e", stderr, err)
		}
		var names []string
		for _, l := range strings.Fields(out) {
			names = append(names, filepath.Base(l))
		}
		res := make([]serviceUnit, len(names))
		var wg sync.WaitGroup
		sem := make(chan struct{}, 8)
		for i, n := range names {
			wg.Add(1)
			go func(i int, n string) {
				defer wg.Done()
				defer guard("статус службы")
				sem <- struct{}{}
				defer func() { <-sem }()
				st := "stopped"
				if bsdServiceRunning(n) {
					st = "started"
				}
				res[i] = rcUnit(n, st)
			}(i, n)
		}
		wg.Wait()
		return res, nil
	case "windows":
		out, stderr, err := runPowerShell(30*time.Second,
			"Get-CimInstance Win32_Service | Select-Object Name,DisplayName,State,StartMode | ConvertTo-Json -Compress")
		if err != nil {
			return nil, cmdFailed("Get-CimInstance Win32_Service", stderr, err)
		}
		return parseWinServices(out), nil
	}
	out, stderr, err := runCmd("systemctl", "list-units", "--type=service", "--no-legend", "--plain", "--no-pager")
	if err != nil {
		return nil, cmdFailed("systemctl list-units", stderr, err)
	}
	return parseSystemctlUnits(out), nil
}

// normalizeService appends ".service" when no unit suffix is given (the key
// alerts use for services on every system).
func normalizeService(name string) string {
	if strings.Contains(name, ".") {
		return name
	}
	return name + ".service"
}

// serviceActiveState: active, inactive, failed, … in systemd's words on every system.
func serviceActiveState(name string) (string, error) {
	in, err := serviceInit()
	if err != nil {
		return "", err
	}
	base := serviceBaseName(name)
	switch in {
	case "openrc":
		out, _, _ := runCmdTimeout(10*time.Second, "rc-service", base, "status")
		switch {
		case strings.Contains(out, "started"):
			return "active", nil
		case strings.Contains(out, "crashed"):
			return "failed", nil
		case strings.Contains(out, "does not exist"):
			return "unknown", nil
		}
		return "inactive", nil
	case "bsdrc":
		if bsdServiceRunning(base) {
			return "active", nil
		}
		return "inactive", nil
	case "windows":
		out, _, _ := runCmdTimeout(10*time.Second, "sc.exe", "query", base)
		switch {
		case strings.Contains(out, "RUNNING"):
			return "active", nil
		case strings.Contains(out, "STOPPED"):
			return "inactive", nil
		}
		return "unknown", nil
	}
	out, stderr, err := runCmdTimeout(10*time.Second, "systemctl", "is-active", normalizeService(name))
	st := strings.TrimSpace(out)
	if st == "" {
		if err != nil {
			return "", cmdFailed("systemctl is-active", stderr, err)
		}
		return "unknown", nil
	}
	return st, nil // non-zero exit is normal for inactive units
}

var serviceActions = map[string]bool{"start": true, "stop": true, "restart": true}

var psVerb = map[string]string{"start": "Start-Service", "stop": "Stop-Service -Force", "restart": "Restart-Service -Force"}

func cmdServiceAction(args []string) (any, error) {
	if len(args) != 2 {
		return nil, badArgs("%s", usageText("smagent service action <start|stop|restart> <name>"))
	}
	action, name := args[0], args[1]
	if !serviceActions[action] {
		return nil, badArgs(T("Неизвестное действие %q", "Unknown action %q"), action)
	}
	if !validService(name) {
		return nil, badArgs(T("Некорректное имя сервиса: %q", "Invalid service name: %q"), name)
	}
	if err := requireRoot(); err != nil {
		return nil, err
	}
	in, err := serviceInit()
	if err != nil {
		return nil, err
	}
	notFound := func() error {
		return newErr(codeNotFound, T("Сервис %s не найден", "Service %s not found"), name)
	}
	base := serviceBaseName(name)
	switch in {
	case "openrc":
		out, stderr, err := runCmd("rc-service", base, action)
		if err != nil {
			if strings.Contains(out+stderr, "does not exist") {
				return nil, notFound()
			}
			return nil, cmdFailed("rc-service "+action, out+stderr, err)
		}
	case "bsdrc":
		out, stderr, err := runCmd("service", base, action)
		// Not enabled in rc.conf: the "one" variant runs it anyway.
		if err != nil && strings.Contains(out+stderr, "_enable") {
			out, stderr, err = runCmd("service", base, "one"+action)
		}
		if err != nil {
			if strings.Contains(out+stderr, "does not exist") {
				return nil, notFound()
			}
			return nil, cmdFailed("service "+action, out+stderr, err)
		}
	case "windows":
		// The name passed validService: no quotes or spaces.
		_, stderr, err := runPowerShell(2*time.Minute, psVerb[action]+" -Name '"+base+"' -ErrorAction Stop")
		if err != nil {
			if strings.Contains(stderr, "Cannot find any service") {
				return nil, notFound()
			}
			return nil, cmdFailed(psVerb[action], stderr, err)
		}
	default:
		_, stderr, err := runCmd("systemctl", action, normalizeService(name))
		if err != nil {
			if strings.Contains(stderr, "not found") || strings.Contains(stderr, "not loaded") {
				return nil, notFound()
			}
			return nil, cmdFailed("systemctl "+action, stderr, err)
		}
	}
	return empty{}, nil
}
