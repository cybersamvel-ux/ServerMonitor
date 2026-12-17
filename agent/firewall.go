package main

import (
	"os"
	"regexp"
	"strconv"
	"strings"
)

type fwRule struct {
	Num    int    `json:"num"`
	To     string `json:"to"`
	Action string `json:"action"`
	From   string `json:"from"`
	V6     bool   `json:"v6"`
}

type fwStatus struct {
	Backend         string   `json:"backend"`
	Active          bool     `json:"active"`
	DefaultIncoming string   `json:"defaultIncoming"`
	DefaultOutgoing string   `json:"defaultOutgoing"`
	Rules           []fwRule `json:"rules"`
}

var (
	reUfwRule    = regexp.MustCompile(`^\[\s*(\d+)\]\s+(.+?)\s+((?:ALLOW|DENY|REJECT|LIMIT)(?: (?:IN|OUT|FWD))?)\s+(.+?)\s*$`)
	reUfwDefault = regexp.MustCompile(`([a-z]+) \((incoming|outgoing|routed)\)`)
)

func stripV6(s string) (string, bool) {
	if strings.Contains(s, "(v6)") {
		return strings.TrimSpace(strings.ReplaceAll(s, "(v6)", "")), true
	}
	return s, false
}

// parseUfwNumbered parses `ufw status numbered`. Returns active flag and rules.
func parseUfwNumbered(out string) (bool, []fwRule) {
	active := false
	rules := []fwRule{}
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimRight(line, " \r")
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "Status:") {
			active = strings.TrimSpace(strings.TrimPrefix(trimmed, "Status:")) == "active"
			continue
		}
		m := reUfwRule.FindStringSubmatch(trimmed)
		if m == nil {
			continue
		}
		num, _ := strconv.Atoi(m[1])
		from := m[4]
		if i := strings.Index(from, " #"); i >= 0 { // trailing comment
			from = strings.TrimSpace(from[:i])
		}
		to, v6a := stripV6(collapseSpaces(m[2]))
		from, v6b := stripV6(collapseSpaces(from))
		rules = append(rules, fwRule{Num: num, To: to, Action: m[3], From: from, V6: v6a || v6b})
	}
	return active, rules
}

// parseUfwVerbose extracts default incoming/outgoing policies from `ufw status verbose`.
func parseUfwVerbose(out string) (incoming, outgoing string) {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "Default:") {
			continue
		}
		for _, m := range reUfwDefault.FindAllStringSubmatch(line, -1) {
			switch m[2] {
			case "incoming":
				incoming = m[1]
			case "outgoing":
				outgoing = m[1]
			}
		}
	}
	return
}

// parseUfwDefaults reads /etc/default/ufw (used when ufw is inactive and status shows no defaults).
func parseUfwDefaults(content string) (incoming, outgoing string) {
	conv := func(v string) string {
		switch strings.ToUpper(strings.Trim(v, `"' `)) {
		case "DROP":
			return "deny"
		case "ACCEPT":
			return "allow"
		case "REJECT":
			return "reject"
		}
		return ""
	}
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if v, ok := strings.CutPrefix(line, "DEFAULT_INPUT_POLICY="); ok {
			incoming = conv(v)
		} else if v, ok := strings.CutPrefix(line, "DEFAULT_OUTPUT_POLICY="); ok {
			outgoing = conv(v)
		}
	}
	return
}

func requireUfw() error {
	if !hasCmd("ufw") {
		return newErr(codeNotSupported, T("ufw не установлен на сервере", "ufw is not installed on the server"))
	}
	return nil
}

func ufw(args ...string) error {
	_, stderr, err := runCmd("ufw", args...)
	if err != nil {
		return cmdFailed("ufw "+strings.Join(args, " "), stderr, err)
	}
	return nil
}

func firewallStatus() (*fwStatus, error) {
	st := &fwStatus{Backend: "none", Rules: []fwRule{}}
	if !hasCmd("ufw") {
		return st, nil
	}
	st.Backend = "ufw"
	if err := requireRoot(); err != nil {
		return nil, err
	}
	out, stderr, err := runCmd("ufw", "status", "numbered")
	if err != nil {
		return nil, cmdFailed("ufw status", stderr, err)
	}
	st.Active, st.Rules = parseUfwNumbered(out)
	if vout, _, err := runCmd("ufw", "status", "verbose"); err == nil {
		st.DefaultIncoming, st.DefaultOutgoing = parseUfwVerbose(vout)
	}
	if st.DefaultIncoming == "" || st.DefaultOutgoing == "" {
		if c, err := readFileString("/etc/default/ufw"); err == nil {
			in, outp := parseUfwDefaults(c)
			if st.DefaultIncoming == "" {
				st.DefaultIncoming = in
			}
			if st.DefaultOutgoing == "" {
				st.DefaultOutgoing = outp
			}
		}
	}
	return st, nil
}

// buildUfwRuleArgs builds args for `ufw allow|deny` from validated inputs.
func buildUfwRuleArgs(action string, port int, proto, from string) []string {
	if from == "" {
		spec := strconv.Itoa(port)
		if proto != "" {
			spec += "/" + proto
		}
		return []string{action, spec}
	}
	args := []string{action, "from", from, "to", "any", "port", strconv.Itoa(port)}
	if proto != "" {
		args = append(args, "proto", proto)
	}
	return args
}

// sshPortFromEnv parses the 4th field of $SSH_CONNECTION.
func sshPortFromEnv(conn string) int {
	f := strings.Fields(conn)
	if len(f) < 4 {
		return 0
	}
	p, err := strconv.Atoi(f[3])
	if err != nil || p < 1 || p > 65535 {
		return 0
	}
	return p
}

// parseSshdT extracts "port N" lines from `sshd -T`.
func parseSshdT(out string) []int {
	var ports []int
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) == 2 && strings.EqualFold(f[0], "port") {
			if p, err := strconv.Atoi(f[1]); err == nil && p >= 1 && p <= 65535 {
				ports = append(ports, p)
			}
		}
	}
	return ports
}

// detectSSHPorts returns the ports to allow before enabling the firewall. The first is reported.
func detectSSHPorts() []int {
	if p := sshPortFromEnv(os.Getenv("SSH_CONNECTION")); p != 0 {
		return []int{p}
	}
	for _, bin := range []string{"sshd", "/usr/sbin/sshd"} {
		if bin == "sshd" && !hasCmd(bin) {
			continue
		}
		if out, _, err := runCmd(bin, "-T"); err == nil {
			if ps := parseSshdT(out); len(ps) > 0 {
				return ps
			}
		}
	}
	if ps, err := listPorts(); err == nil {
		var res []int
		seen := map[int]bool{}
		for _, p := range ps {
			if p.Proto == "tcp" && p.Process == "sshd" && !seen[p.Port] {
				seen[p.Port] = true
				res = append(res, p.Port)
			}
		}
		if len(res) > 0 {
			return res
		}
	}
	return []int{22}
}

func cmdFirewall(sub string, args []string) (any, error) {
	if err := requireLinux(); err != nil {
		return nil, err
	}
	switch sub {
	case "status":
		if len(args) != 0 {
			return nil, badArgs("%s", T("Лишние аргументы", "Unexpected arguments"))
		}
		return firewallStatus()
	case "allow", "deny":
		rest, from, hasFrom, err := takeFlag(args, "--from")
		if err != nil {
			return nil, err
		}
		if len(rest) != 1 {
			return nil, badArgs("%s", usageText("smagent firewall "+sub+" <port>[/tcp|/udp] [--from <ip/cidr>]"))
		}
		port, proto, err := parsePortSpec(rest[0])
		if err != nil {
			return nil, err
		}
		if hasFrom {
			if from, err = validateSource(from); err != nil {
				return nil, err
			}
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if err := requireUfw(); err != nil {
			return nil, err
		}
		if err := ufw(buildUfwRuleArgs(sub, port, proto, from)...); err != nil {
			return nil, err
		}
		return empty{}, nil
	case "delete":
		if len(args) != 1 {
			return nil, badArgs("%s", usageText("smagent firewall delete <num>"))
		}
		n, err := strconv.Atoi(args[0])
		if err != nil || n < 1 || n > 100000 {
			return nil, badArgs(T("Некорректный номер правила: %q", "Invalid rule number: %q"), args[0])
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if err := requireUfw(); err != nil {
			return nil, err
		}
		if err := ufw("--force", "delete", strconv.Itoa(n)); err != nil {
			return nil, err
		}
		return empty{}, nil
	case "enable":
		if len(args) != 0 {
			return nil, badArgs("%s", T("Лишние аргументы", "Unexpected arguments"))
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if err := requireUfw(); err != nil {
			return nil, err
		}
		ports := detectSSHPorts()
		for _, p := range ports {
			if err := ufw("allow", strconv.Itoa(p)+"/tcp"); err != nil {
				return nil, failed(T("Не удалось разрешить SSH-порт %d, файрвол не включён: %v", "Failed to allow SSH port %d, the firewall was not enabled: %v"), p, err)
			}
		}
		if err := ufw("--force", "enable"); err != nil {
			return nil, err
		}
		return map[string]int{"sshPortAllowed": ports[0]}, nil
	case "disable":
		if len(args) != 0 {
			return nil, badArgs("%s", T("Лишние аргументы", "Unexpected arguments"))
		}
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if err := requireUfw(); err != nil {
			return nil, err
		}
		if err := ufw("disable"); err != nil {
			return nil, err
		}
		return empty{}, nil
	}
	return nil, badArgs(T("Неизвестная команда firewall %q", "Unknown firewall command %q"), sub)
}

func collapseSpaces(s string) string { return strings.Join(strings.Fields(s), " ") }
