package main

import (
	"encoding/json"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

type container struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Image     string `json:"image"`
	State     string `json:"state"`
	Status    string `json:"status"`
	Ports     string `json:"ports"`
	CreatedAt string `json:"createdAt"`
	// healthy | unhealthy | starting | "" (no healthcheck)
	Health string `json:"health,omitempty"`
	// Exit code of a stopped container, -1 if unknown / running.
	ExitCode int `json:"exitCode"`
}

var (
	reHealth   = regexp.MustCompile(`\((healthy|unhealthy|health: starting)\)`)
	reExitCode = regexp.MustCompile(`^(?:Exited|Restarting) \((-?\d+)\)`)
)

// healthFromStatus: "Up 3 hours (unhealthy)" -> "unhealthy".
func healthFromStatus(status string) string {
	m := reHealth.FindStringSubmatch(status)
	if m == nil {
		return ""
	}
	if m[1] == "health: starting" {
		return "starting"
	}
	return m[1]
}

// exitCodeFromStatus: "Exited (137) 2 hours ago" -> 137, otherwise -1.
func exitCodeFromStatus(status string) int {
	m := reExitCode.FindStringSubmatch(strings.TrimSpace(status))
	if m == nil {
		return -1
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return -1
	}
	return n
}

// crashed reports a container that stopped because something went wrong:
// it keeps restarting, is dead, or exited with an error code. A clean stop
// (0, SIGTERM 143, SIGINT 130) is not a crash.
func (c container) crashed() bool {
	switch c.State {
	case "restarting", "dead":
		return true
	case "exited":
		return c.ExitCode != -1 && c.ExitCode != 0 && c.ExitCode != 143 && c.ExitCode != 130
	}
	return false
}

// dockerPsLine mirrors `docker ps --format '{{json .}}'`.
type dockerPsLine struct {
	ID        string `json:"ID"`
	Names     string `json:"Names"`
	Image     string `json:"Image"`
	State     string `json:"State"`
	Status    string `json:"Status"`
	Ports     string `json:"Ports"`
	CreatedAt string `json:"CreatedAt"`
}

// stateFromStatus derives a state for old Docker versions that lack .State.
func stateFromStatus(status string) string {
	s := strings.ToLower(status)
	switch {
	case strings.Contains(s, "(paused)"):
		return "paused"
	case strings.HasPrefix(s, "up"):
		return "running"
	case strings.HasPrefix(s, "restarting"):
		return "restarting"
	case strings.HasPrefix(s, "exited"):
		return "exited"
	case strings.HasPrefix(s, "created"):
		return "created"
	case strings.HasPrefix(s, "removal"):
		return "removing"
	case strings.HasPrefix(s, "dead"):
		return "dead"
	}
	return "unknown"
}

// parseDockerPs parses newline-separated JSON objects from docker ps.
func parseDockerPs(out string) ([]container, error) {
	res := []container{}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var l dockerPsLine
		if err := json.Unmarshal([]byte(line), &l); err != nil {
			return nil, err
		}
		c := container{
			ID: l.ID, Name: l.Names, Image: l.Image, State: strings.ToLower(l.State),
			Status: l.Status, Ports: l.Ports, CreatedAt: l.CreatedAt,
		}
		if len(c.ID) > 12 {
			c.ID = c.ID[:12]
		}
		if c.State == "" {
			c.State = stateFromStatus(l.Status)
		}
		c.Health = healthFromStatus(l.Status)
		c.ExitCode = exitCodeFromStatus(l.Status)
		res = append(res, c)
	}
	return res, nil
}

func requireDocker() error {
	if !hasCmd("docker") {
		return newErr(codeNotSupported, "Docker не установлен на сервере")
	}
	return nil
}

func dockerError(what, stderr string, err error) error {
	low := strings.ToLower(stderr)
	switch {
	case strings.Contains(low, "permission denied"):
		return newErr(codeNotRoot, "Нет доступа к Docker: нужны права root или группа docker")
	case strings.Contains(low, "cannot connect to the docker daemon"), strings.Contains(low, "is the docker daemon running"):
		return failed("Docker-демон не запущен")
	case strings.Contains(low, "no such container"):
		return newErr(codeNotFound, "Контейнер не найден")
	}
	return cmdFailed(what, stderr, err)
}

func listContainers() ([]container, error) {
	if err := requireDocker(); err != nil {
		return nil, err
	}
	out, stderr, err := runCmd("docker", "ps", "-a", "--no-trunc", "--format", "{{json .}}")
	if err != nil {
		return nil, dockerError("docker ps", stderr, err)
	}
	cs, err := parseDockerPs(out)
	if err != nil {
		return nil, failed("Не удалось разобрать вывод docker ps: %v", err)
	}
	return cs, nil
}

func cmdDockerPs() (any, error) { return listContainers() }

var dockerActions = map[string]bool{"start": true, "stop": true, "restart": true, "pause": true, "unpause": true, "rm": true}

func cmdDockerAction(args []string) (any, error) {
	if len(args) != 2 {
		return nil, badArgs("Использование: smagent docker action <start|stop|restart|pause|unpause|rm> <id>")
	}
	action, id := args[0], args[1]
	if !dockerActions[action] {
		return nil, badArgs("Неизвестное действие %q", action)
	}
	if !validContainer(id) {
		return nil, badArgs("Некорректный id/имя контейнера: %q", id)
	}
	if err := requireRoot(); err != nil {
		return nil, err
	}
	if err := requireDocker(); err != nil {
		return nil, err
	}
	cmdArgs := []string{action, id}
	if action == "rm" {
		cmdArgs = []string{"rm", "-f", id}
	}
	_, stderr, err := runCmd("docker", cmdArgs...)
	if err != nil {
		return nil, dockerError("docker "+action, stderr, err)
	}
	return empty{}, nil
}

var reLogSince = regexp.MustCompile(`^(\d{1,6}[smhd]|\d{9,11})$`)

func cmdDockerLogs(args []string) (any, error) {
	timestamps := false
	var plain []string
	for _, a := range args {
		if a == "--timestamps" {
			timestamps = true
		} else {
			plain = append(plain, a)
		}
	}
	rest, tailStr, found, err := takeFlag(plain, "--tail")
	if err != nil {
		return nil, err
	}
	rest, since, hasSince, err := takeFlag(rest, "--since")
	if err != nil {
		return nil, err
	}
	if hasSince && !reLogSince.MatchString(since) {
		return nil, badArgs("--since: длительность вида 15m, 2h, 1d или unix-время в секундах")
	}
	if len(rest) != 1 {
		return nil, badArgs("Использование: smagent docker logs <id> [--tail N] [--since 1h] [--timestamps]")
	}
	id := rest[0]
	if !validContainer(id) {
		return nil, badArgs("Некорректный id/имя контейнера: %q", id)
	}
	tail := 200
	if found {
		n, err := strconv.Atoi(tailStr)
		if err != nil || n < 1 || n > 10000 {
			return nil, badArgs("--tail должен быть числом от 1 до 10000")
		}
		tail = n
	}
	if err := requireDocker(); err != nil {
		return nil, err
	}
	cmd := []string{"logs", "--tail", strconv.Itoa(tail)}
	if timestamps {
		cmd = append(cmd, "--timestamps")
	}
	if hasSince {
		// docker understands 15m / 2h but not days.
		if strings.HasSuffix(since, "d") {
			n, _ := strconv.Atoi(strings.TrimSuffix(since, "d"))
			since = strconv.Itoa(n*24) + "h"
		}
		cmd = append(cmd, "--since", since)
	}
	out, err := runCombined("docker", append(cmd, id)...)
	if err != nil {
		return nil, dockerError("docker logs", out, err)
	}
	return map[string]string{"logs": out}, nil
}

// ---------- docker stats ----------

// containerUsage is the load of one running container, as a share of the
// whole server: CPU 100% = all cores busy; memory against the container's
// limit, or the server's RAM when there is no limit.
type containerUsage struct {
	CPU    float64
	Memory float64
}

type dockerStatsLine struct {
	Name     string `json:"Name"`
	CPUPerc  string `json:"CPUPerc"`
	MemUsage string `json:"MemUsage"`
}

var sizeUnits = map[string]float64{
	"b": 1, "kb": 1e3, "mb": 1e6, "gb": 1e9, "tb": 1e12,
	"kib": 1 << 10, "mib": 1 << 20, "gib": 1 << 30, "tib": 1 << 40,
}

var reSize = regexp.MustCompile(`^([\d.]+)\s*([a-zA-Z]+)$`)

// parseSize: "51.2MiB" -> bytes; unknown -> 0.
func parseSize(s string) float64 {
	m := reSize.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return 0
	}
	v, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 0
	}
	return v * sizeUnits[strings.ToLower(m[2])]
}

// parseDockerStats parses `docker stats --format '{{json .}}'`. hostMem is the
// server's RAM in bytes (0 = unknown), cores its CPU count.
func parseDockerStats(out string, hostMem float64, cores int) map[string]containerUsage {
	res := map[string]containerUsage{}
	if cores < 1 {
		cores = 1
	}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "{") {
			continue
		}
		var l dockerStatsLine
		if json.Unmarshal([]byte(line), &l) != nil || l.Name == "" {
			continue
		}
		cpu, _ := strconv.ParseFloat(strings.TrimSuffix(strings.TrimSpace(l.CPUPerc), "%"), 64)
		parts := strings.SplitN(l.MemUsage, "/", 2)
		used := parseSize(parts[0])
		limit := 0.0
		if len(parts) == 2 {
			limit = parseSize(parts[1])
		}
		base := limit
		if hostMem > 0 && (limit <= 0 || limit >= hostMem*0.95) {
			base = hostMem
		}
		mem := 0.0
		if base > 0 {
			mem = used / base * 100
		}
		res[l.Name] = containerUsage{CPU: cpu / float64(cores), Memory: mem}
	}
	return res
}

func containerStats() (map[string]containerUsage, error) {
	if err := requireDocker(); err != nil {
		return nil, err
	}
	out, stderr, err := runCmd("docker", "stats", "--no-stream", "--format", "{{json .}}")
	if err != nil {
		return nil, dockerError("docker stats", stderr, err)
	}
	var hostMem float64
	if c, err := readFileString(procPath("meminfo")); err == nil {
		mem, _ := memFromMeminfo(parseMeminfo(c))
		hostMem = float64(mem.Total)
	}
	return parseDockerStats(out, hostMem, runtime.NumCPU()), nil
}
