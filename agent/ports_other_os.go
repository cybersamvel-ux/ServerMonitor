package main

import (
	"encoding/csv"
	"net"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Listening ports and interface counters on FreeBSD and Windows; Linux
// keeps using ss and /proc (ports.go, traffic.go).

// splitAddrPort: "0.0.0.0:22", "[::]:80", "*:22", "*.22" (BSD).
func splitAddrPort(s string) (string, int, bool) {
	i := strings.LastIndexAny(s, ":.")
	if i < 0 {
		return "", 0, false
	}
	p, err := strconv.Atoi(s[i+1:])
	if err != nil {
		return "", 0, false
	}
	host := strings.Trim(s[:i], "[]")
	if host == "*" || host == "" {
		host = "0.0.0.0"
	}
	return host, p, true
}

// parseSockstat parses FreeBSD `sockstat -46l`:
// USER COMMAND PID FD PROTO LOCAL-ADDRESS FOREIGN-ADDRESS
func parseSockstat(out string) []listenPort {
	res := []listenPort{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 6 || f[0] == "USER" {
			continue
		}
		proto := strings.TrimRight(f[4], "46")
		if proto != "tcp" && proto != "udp" {
			continue
		}
		host, port, ok := splitAddrPort(f[5])
		if !ok {
			continue
		}
		pid, _ := strconv.Atoi(f[2])
		res = append(res, listenPort{Proto: proto, Address: host, Port: port, Process: f[1], PID: pid})
	}
	return dedupePorts(res)
}

// parseNetstatWin parses Windows `netstat -ano`; names come from tasklist.
func parseNetstatWin(out string, names map[int]string) []listenPort {
	res := []listenPort{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 4 {
			continue
		}
		proto := strings.ToLower(f[0])
		var pidField string
		switch {
		case proto == "tcp" && len(f) >= 5 && f[3] == "LISTENING":
			pidField = f[4]
		case proto == "udp":
			pidField = f[len(f)-1]
		default:
			continue
		}
		host, port, ok := splitAddrPort(f[1])
		if !ok || port == 0 {
			continue
		}
		if ip := net.ParseIP(host); ip == nil {
			continue
		}
		pid, _ := strconv.Atoi(pidField)
		res = append(res, listenPort{Proto: proto, Address: host, Port: port, PID: pid, Process: names[pid]})
	}
	return dedupePorts(res)
}

func parseTasklist(out string) map[int]string {
	names := map[int]string{}
	r := csv.NewReader(strings.NewReader(out))
	r.FieldsPerRecord = -1
	recs, _ := r.ReadAll()
	for _, rec := range recs {
		if len(rec) >= 2 {
			if pid, err := strconv.Atoi(rec[1]); err == nil {
				names[pid] = strings.TrimSuffix(rec[0], ".exe")
			}
		}
	}
	return names
}

func listPortsNative() ([]listenPort, error) {
	switch hostOS {
	case "freebsd":
		out, stderr, err := runCmd("sockstat", "-46l")
		if err != nil {
			return nil, cmdFailed("sockstat", stderr, err)
		}
		return parseSockstat(out), nil
	case "windows":
		out, stderr, err := runCmd("netstat", "-ano")
		if err != nil {
			return nil, cmdFailed("netstat", stderr, err)
		}
		tl, _, _ := runCmd("tasklist", "/FO", "CSV", "/NH")
		return parseNetstatWin(out, parseTasklist(tl)), nil
	}
	return nil, newErr(codeNotSupported, "%s", T("Список портов недоступен на этой ОС", "Port list isn't available on this OS"))
}

// reNetstatIb: FreeBSD `netstat -ibn` link-level rows:
// Name Mtu Network Address Ipkts Ierrs Idrop Ibytes Opkts Oerrs Obytes Coll
var reLink = regexp.MustCompile(`^<Link#\d+>$`)

func parseNetstatIbn(out string) map[string]ifaceCounters {
	res := map[string]ifaceCounters{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 11 || !reLink.MatchString(f[2]) || strings.HasPrefix(f[0], "lo") {
			continue
		}
		// The Address column is empty for some links: count from the end.
		n := len(f)
		rx, _ := strconv.ParseUint(f[n-5], 10, 64)
		tx, _ := strconv.ParseUint(f[n-2], 10, 64)
		res[f[0]] = ifaceCounters{Rx: rx, Tx: tx}
	}
	return res
}

func defaultRouteIfaceNative() string {
	if hostOS == "freebsd" {
		out, _, err := runCmdTimeout(5*time.Second, "route", "-n", "get", "default")
		if err == nil {
			for _, line := range strings.Split(out, "\n") {
				if k, v, ok := strings.Cut(strings.TrimSpace(line), ":"); ok && k == "interface" {
					return strings.TrimSpace(v)
				}
			}
		}
	}
	return ""
}
