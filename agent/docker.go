package main

import (
	"encoding/json"
	"fmt"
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

	// From docker inspect (filled for alerts; zero values when unknown).
	RestartPolicy string `json:"restartPolicy,omitempty"` // no | always | unless-stopped | on-failure
	RestartCount  int    `json:"restartCount,omitempty"`
	OOMKilled     bool   `json:"oomKilled,omitempty"`
	// Labelled monitor.oneshot=true (or smagent.oneshot): a job that is
	// expected to stop; never reported as crashed.
	OneShot bool `json:"oneShot,omitempty"`
	// Docker couldn't start it (a taken port, a missing file).
	StartError bool `json:"-"`
	// What crashed() says, for the app.
	Crashed bool `json:"crashed"`
	// Restarts seen within restartWindow while running (set by the daemon).
	RecentRestarts int `json:"-"`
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

// cleanExit: the process ended on its own without an error, or was stopped: SIGTERM
// 143, SIGINT 130, and SIGKILL 137, which is how `docker stop` ends a program that
// ignores SIGTERM (a kill for lack of memory is told apart by OOMKilled).
func cleanExit(code int) bool { return code == 0 || code == 143 || code == 130 || code == 137 }

// restartLoopMin restarts within restartWindow count as a crash loop.
const restartLoopMin = 3

// crashed reports a container that stopped because something went wrong: it keeps
// failing and restarting, is dead, was OOM-killed, couldn't start, or exited with an
// error code. Not a crash: a job that finished (exit 0) even if it is started again and
// again, a manual stop, or anything labelled monitor.oneshot=true.
func (c container) crashed() bool {
	if c.OneShot {
		return false
	}
	switch c.State {
	case "restarting":
		return c.ExitCode != 0
	case "dead":
		return true
	case "exited":
		if c.OOMKilled || c.StartError {
			return true
		}
		// Docker itself restarts these whenever they end: one that stays down was
		// stopped by hand, whatever code it left with.
		if c.RestartPolicy == "always" || c.RestartPolicy == "unless-stopped" {
			return false
		}
		return c.ExitCode != -1 && !cleanExit(c.ExitCode)
	case "running":
		return c.RecentRestarts >= restartLoopMin
	}
	return false
}

// failedExits counts error codes in the output of `docker events` for "die".
func failedExits(out string) (n int) {
	for _, line := range strings.Fields(out) {
		if code, err := strconv.Atoi(line); err == nil && !cleanExit(code) {
			n++
		}
	}
	return n
}

// dropCleanRestarts: a worker that finishes its work and is started again also has a
// growing restart count; only those that ended with an error are crashes.
func dropCleanRestarts(cs []container) {
	for i := range cs {
		c := &cs[i]
		if c.State != "running" || c.RecentRestarts < restartLoopMin {
			continue
		}
		out, _, err := runCmd("docker", "events", "--since", fmt.Sprintf("%ds", restartWindow), "--until", "0s",
			"--filter", "event=die", "--filter", "container="+c.ID, "--format", "{{.Actor.Attributes.exitCode}}")
		// Docker keeps only the latest events: without any there is nothing to go by.
		if err == nil && strings.TrimSpace(out) != "" {
			c.RecentRestarts = min(c.RecentRestarts, failedExits(out))
		}
	}
}

// inspectFormat: id|exit code|oom|restart count|restart policy|labels|couldn't start
const inspectFormat = `{{.Id}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.RestartCount}}|{{.HostConfig.RestartPolicy.Name}}|{{index .Config.Labels "monitor.oneshot"}}{{index .Config.Labels "smagent.oneshot"}}|{{if .State.Error}}true{{end}}`

// parseInspect merges `docker inspect -f inspectFormat` output into cs.
func parseInspect(cs []container, out string) {
	byID := map[string]int{}
	for i, c := range cs {
		byID[c.ID] = i
	}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Split(strings.TrimSpace(line), "|")
		if len(f) < 6 || len(f[0]) < 12 {
			continue
		}
		i, ok := byID[f[0][:12]]
		if !ok {
			continue
		}
		c := &cs[i]
		if c.State == "exited" {
			if n, err := strconv.Atoi(f[1]); err == nil {
				c.ExitCode = n
			}
		}
		c.OOMKilled = f[2] == "true"
		c.StartError = len(f) > 6 && f[6] == "true"
		c.RestartCount, _ = strconv.Atoi(f[3])
		c.RestartPolicy = f[4]
		label := strings.ToLower(strings.ReplaceAll(f[5], "<no value>", ""))
		c.OneShot = strings.Contains(label, "true") || strings.Contains(label, "1") || strings.Contains(label, "yes")
	}
}

// inspectContainers adds restart policy, OOM, restart count and the
// one-shot label. Errors leave the containers as they are.
func inspectContainers(cs []container) {
	if len(cs) == 0 {
		return
	}
	args := []string{"inspect", "-f", inspectFormat}
	for _, c := range cs {
		args = append(args, c.ID)
	}
	out, _, err := runCmd("docker", args...)
	if err != nil && out == "" {
		return
	}
	parseInspect(cs, out)
}

// restartTracker remembers restart counts to spot crash loops of containers
// that come back up between checks.
type restartTracker struct {
	seen map[string][]restartMark
}

type restartMark struct {
	at    int64
	count int
}

const restartWindow = 15 * 60 // seconds

// observe records counts at time now (unix s) and sets RecentRestarts.
func (t *restartTracker) observe(cs []container, now int64) {
	if t.seen == nil {
		t.seen = map[string][]restartMark{}
	}
	alive := map[string]bool{}
	for i := range cs {
		c := &cs[i]
		key := c.ID
		alive[key] = true
		marks := append(t.seen[key], restartMark{now, c.RestartCount})
		for len(marks) > 1 && now-marks[0].at > restartWindow {
			marks = marks[1:]
		}
		t.seen[key] = marks
		if d := c.RestartCount - marks[0].count; d > 0 {
			c.RecentRestarts = d
		}
	}
	for k := range t.seen {
		if !alive[k] {
			delete(t.seen, k)
		}
	}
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
		return newErr(codeNotSupported, T("Docker не установлен на сервере", "Docker is not installed on the server"))
	}
	return nil
}

func dockerError(what, stderr string, err error) error {
	low := strings.ToLower(stderr)
	switch {
	case strings.Contains(low, "permission denied"):
		return newErr(codeNotRoot, T("Нет доступа к Docker: нужны права root или группа docker", "No access to Docker: root privileges or the docker group required"))
	case strings.Contains(low, "cannot connect to the docker daemon"), strings.Contains(low, "is the docker daemon running"), strings.Contains(low, "failed to connect to the docker api"):
		return failed("%s", T("Docker-демон не запущен", "The Docker daemon is not running"))
	case strings.Contains(low, "no such container"):
		return newErr(codeNotFound, T("Контейнер не найден", "Container not found"))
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
		return nil, failed(T("Не удалось разобрать вывод docker ps: %v", "Failed to parse docker ps output: %v"), err)
	}
	inspectContainers(cs)
	for i := range cs {
		cs[i].Crashed = cs[i].crashed()
	}
	return cs, nil
}

func cmdDockerPs() (any, error) { return listContainers() }

var dockerActions = map[string]bool{"start": true, "stop": true, "restart": true, "pause": true, "unpause": true, "rm": true}

func cmdDockerAction(args []string) (any, error) {
	if len(args) != 2 {
		return nil, badArgs("%s", usageText("smagent docker action <start|stop|restart|pause|unpause|rm> <id>"))
	}
	action, id := args[0], args[1]
	if !dockerActions[action] {
		return nil, badArgs(T("Неизвестное действие %q", "Unknown action %q"), action)
	}
	if !validContainer(id) {
		return nil, badArgs(T("Некорректный id/имя контейнера: %q", "Invalid container id/name: %q"), id)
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
		return nil, badArgs("%s", T("--since: длительность вида 15m, 2h, 1d или unix-время в секундах", "--since: a duration like 15m, 2h, 1d or a unix time in seconds"))
	}
	if len(rest) != 1 {
		return nil, badArgs("%s", usageText("smagent docker logs <id> [--tail N] [--since 1h] [--timestamps]"))
	}
	id := rest[0]
	if !validContainer(id) {
		return nil, badArgs(T("Некорректный id/имя контейнера: %q", "Invalid container id/name: %q"), id)
	}
	tail := 200
	if found {
		n, err := strconv.Atoi(tailStr)
		if err != nil || n < 1 || n > 10000 {
			return nil, badArgs("%s", T("--tail должен быть числом от 1 до 10000", "--tail must be a number from 1 to 10000"))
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
