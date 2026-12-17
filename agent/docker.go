package main

import (
	"encoding/json"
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

func cmdDockerLogs(args []string) (any, error) {
	rest, tailStr, found, err := takeFlag(args, "--tail")
	if err != nil {
		return nil, err
	}
	if len(rest) != 1 {
		return nil, badArgs("Использование: smagent docker logs <id> [--tail N]")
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
	out, err := runCombined("docker", "logs", "--tail", strconv.Itoa(tail), id)
	if err != nil {
		return nil, dockerError("docker logs", out, err)
	}
	return map[string]string{"logs": out}, nil
}
