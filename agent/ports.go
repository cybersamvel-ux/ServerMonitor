package main

import (
	"encoding/hex"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type listenPort struct {
	Proto   string `json:"proto"`
	Address string `json:"address"`
	Port    int    `json:"port"`
	Process string `json:"process,omitempty"`
	PID     int    `json:"pid,omitempty"`
}

var reSSUser = regexp.MustCompile(`\(\("([^"]*)",pid=(\d+)`)

// splitHostPort splits ss local addresses like "0.0.0.0:22", "[::]:80", "127.0.0.53%lo:53", "*:9100".
func splitSSAddr(s string) (string, int, bool) {
	i := strings.LastIndexByte(s, ':')
	if i < 0 {
		return "", 0, false
	}
	host, portStr := s[:i], s[i+1:]
	port, err := strconv.Atoi(portStr)
	if err != nil {
		return "", 0, false
	}
	host = strings.TrimPrefix(host, "[")
	host = strings.TrimSuffix(host, "]")
	if j := strings.IndexByte(host, '%'); j >= 0 {
		host = host[:j]
	}
	host = strings.TrimSuffix(host, "]")
	return host, port, true
}

// parseSS parses `ss -tulpnH` output.
func parseSS(out string) []listenPort {
	res := []listenPort{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 5 {
			continue
		}
		proto := f[0]
		if proto != "tcp" && proto != "udp" {
			continue
		}
		state := f[1]
		if proto == "tcp" && state != "LISTEN" {
			continue
		}
		host, port, ok := splitSSAddr(f[4])
		if !ok {
			continue
		}
		p := listenPort{Proto: proto, Address: host, Port: port}
		if len(f) > 6 {
			rest := strings.Join(f[6:], " ")
			if m := reSSUser.FindStringSubmatch(rest); m != nil {
				p.Process = m[1]
				p.PID, _ = strconv.Atoi(m[2])
			}
		}
		res = append(res, p)
	}
	return dedupePorts(res)
}

func dedupePorts(ps []listenPort) []listenPort {
	seen := map[string]int{}
	res := []listenPort{}
	for _, p := range ps {
		key := p.Proto + "|" + p.Address + "|" + strconv.Itoa(p.Port)
		if i, ok := seen[key]; ok {
			if res[i].Process == "" && p.Process != "" {
				res[i].Process, res[i].PID = p.Process, p.PID
			}
			continue
		}
		seen[key] = len(res)
		res = append(res, p)
	}
	sort.SliceStable(res, func(i, j int) bool {
		if res[i].Port != res[j].Port {
			return res[i].Port < res[j].Port
		}
		if res[i].Proto != res[j].Proto {
			return res[i].Proto < res[j].Proto
		}
		return res[i].Address < res[j].Address
	})
	return res
}

// decodeProcNetAddr decodes "0100007F:0016" (little-endian host order) into ip, port.
func decodeProcNetAddr(s string) (string, int, bool) {
	i := strings.IndexByte(s, ':')
	if i < 0 {
		return "", 0, false
	}
	raw, err := hex.DecodeString(s[:i])
	if err != nil || (len(raw) != 4 && len(raw) != 16) {
		return "", 0, false
	}
	port64, err := strconv.ParseUint(s[i+1:], 16, 16)
	if err != nil {
		return "", 0, false
	}
	ip := make(net.IP, len(raw))
	for w := 0; w < len(raw); w += 4 {
		ip[w], ip[w+1], ip[w+2], ip[w+3] = raw[w+3], raw[w+2], raw[w+1], raw[w]
	}
	return ip.String(), int(port64), true
}

type procNetEntry struct {
	port  listenPort
	inode string
}

// parseProcNet parses /proc/net/{tcp,tcp6,udp,udp6}. proto is "tcp" or "udp".
func parseProcNet(content, proto string) []procNetEntry {
	var res []procNetEntry
	for i, line := range strings.Split(content, "\n") {
		if i == 0 {
			continue // header
		}
		f := strings.Fields(line)
		if len(f) < 10 {
			continue
		}
		st := f[3]
		if proto == "tcp" && st != "0A" { // LISTEN
			continue
		}
		if proto == "udp" && st != "07" { // unconnected (bound) socket
			continue
		}
		ip, port, ok := decodeProcNetAddr(f[1])
		if !ok || port == 0 {
			continue
		}
		res = append(res, procNetEntry{port: listenPort{Proto: proto, Address: ip, Port: port}, inode: f[9]})
	}
	return res
}

// socketOwners maps socket inode -> (comm, pid) by scanning /proc/*/fd. Best effort.
func socketOwners() map[string]listenPort {
	owners := map[string]listenPort{}
	dirs, err := os.ReadDir(procRoot)
	if err != nil {
		return owners
	}
	for _, d := range dirs {
		pid, err := strconv.Atoi(d.Name())
		if err != nil {
			continue
		}
		fdDir := filepath.Join(procRoot, d.Name(), "fd")
		fds, err := os.ReadDir(fdDir)
		if err != nil {
			continue
		}
		comm := ""
		for _, fd := range fds {
			link, err := os.Readlink(filepath.Join(fdDir, fd.Name()))
			if err != nil || !strings.HasPrefix(link, "socket:[") {
				continue
			}
			inode := strings.TrimSuffix(strings.TrimPrefix(link, "socket:["), "]")
			if _, ok := owners[inode]; ok {
				continue
			}
			if comm == "" {
				c, _ := readFileString(filepath.Join(procRoot, d.Name(), "comm"))
				comm = strings.TrimSpace(c)
			}
			owners[inode] = listenPort{Process: comm, PID: pid}
		}
	}
	return owners
}

func portsFromProc() []listenPort {
	var entries []procNetEntry
	for _, f := range []struct{ file, proto string }{{"tcp", "tcp"}, {"tcp6", "tcp"}, {"udp", "udp"}, {"udp6", "udp"}} {
		c, err := readFileString(filepath.Join(procRoot, "net", f.file))
		if err != nil {
			continue
		}
		entries = append(entries, parseProcNet(c, f.proto)...)
	}
	owners := socketOwners()
	var res []listenPort
	for _, e := range entries {
		p := e.port
		if o, ok := owners[e.inode]; ok && e.inode != "0" {
			p.Process, p.PID = o.Process, o.PID
		}
		res = append(res, p)
	}
	return dedupePorts(res)
}

func listPorts() ([]listenPort, error) {
	if hostOS != "linux" {
		return listPortsNative()
	}
	if hasCmd("ss") {
		out, _, err := runCmd("ss", "-tulpnH")
		if err == nil {
			return parseSS(out), nil
		}
	}
	if _, err := os.Stat(filepath.Join(procRoot, "net", "tcp")); err != nil {
		return nil, newErr(codeNotSupported, T("Не удалось получить список портов: нет ss и /proc/net", "Failed to list ports: neither ss nor /proc/net is available"))
	}
	return portsFromProc(), nil
}

func cmdPorts() (any, error) { return listPorts() }
