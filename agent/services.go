package main

import (
	"strings"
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

func requireSystemd() error {
	if !hasSystemd() {
		return newErr(codeNotSupported, T("systemd не обнаружен на сервере", "systemd was not found on the server"))
	}
	return nil
}

func cmdServices() (any, error) {
	if err := requireSystemd(); err != nil {
		return nil, err
	}
	out, stderr, err := runCmd("systemctl", "list-units", "--type=service", "--no-legend", "--plain", "--no-pager")
	if err != nil {
		return nil, cmdFailed("systemctl list-units", stderr, err)
	}
	return parseSystemctlUnits(out), nil
}

// normalizeService appends ".service" when no unit suffix is given.
func normalizeService(name string) string {
	if strings.Contains(name, ".") {
		return name
	}
	return name + ".service"
}

// serviceActiveState returns `systemctl is-active` output (active, inactive, failed, ...).
func serviceActiveState(name string) (string, error) {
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
	if err := requireSystemd(); err != nil {
		return nil, err
	}
	_, stderr, err := runCmd("systemctl", action, normalizeService(name))
	if err != nil {
		if strings.Contains(stderr, "not found") || strings.Contains(stderr, "not loaded") {
			return nil, newErr(codeNotFound, T("Сервис %s не найден", "Service %s not found"), name)
		}
		return nil, cmdFailed("systemctl "+action, stderr, err)
	}
	return empty{}, nil
}
