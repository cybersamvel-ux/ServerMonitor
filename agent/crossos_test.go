package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
)

func TestParseSockstat(t *testing.T) {
	out := `USER     COMMAND    PID   FD PROTO  LOCAL ADDRESS         FOREIGN ADDRESS
root     sshd        812  4  tcp4   *:22                  *:*
root     sshd        812  3  tcp6   *:22                  *:*
www      nginx      1001  6  tcp4   127.0.0.1:8080        *:*
root     syslogd     600  7  udp4   *:514                 *:*`
	p := parseSockstat(out)
	if len(p) < 3 || p[0].Port == 0 {
		t.Fatalf("%+v", p)
	}
	found := false
	for _, x := range p {
		if x.Process == "nginx" && x.Address == "127.0.0.1" && x.Port == 8080 && x.Proto == "tcp" {
			found = true
		}
	}
	if !found {
		t.Fatalf("nginx missing: %+v", p)
	}
}

func TestParseNetstatWin(t *testing.T) {
	out := `
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:22             0.0.0.0:0              LISTENING       3120
  TCP    [::]:3389              [::]:0                 LISTENING       1200
  TCP    10.0.0.5:22            10.0.0.9:51000         ESTABLISHED     3120
  UDP    0.0.0.0:123            *:*                                    980
`
	names := parseTasklist(`"sshd.exe","3120","Services","0","9,000 K"` + "\n" + `"svchost.exe","1200","Services","0","1 K"`)
	p := parseNetstatWin(out, names)
	if len(p) != 3 {
		t.Fatalf("%+v", p)
	}
	if p[0].Process != "sshd" && p[1].Process != "sshd" && p[2].Process != "sshd" {
		t.Fatalf("names: %+v", p)
	}
}

func TestParseRCStatusAndWin(t *testing.T) {
	rc := `Runlevel: default
 sshd                                                     [  started  ]
 crond                                                    [  crashed  ]
 nginx                                                    [  stopped  ]
Dynamic Runlevel: manual
 sshd                                                     [  started  ]`
	u := parseRCStatus(rc)
	if len(u) != 3 || u[0].Active != "active" || u[1].Active != "failed" || u[2].Active != "inactive" {
		t.Fatalf("%+v", u)
	}
	w := parseWinServices(`[{"Name":"sshd","DisplayName":"OpenSSH SSH Server","State":"Running","StartMode":"Auto"},{"Name":"x","DisplayName":"X","State":"Stopped","StartMode":"Manual"},{"Name":"MSSQL$SQLEXPRESS","DisplayName":"SQL","State":"Stopped","StartMode":"Auto"}]`)
	if len(w) != 2 || w[0].Sub != "running" || w[1].Active != "inactive" {
		t.Fatalf("%+v", w)
	}
	if one := parseWinServices(`{"Name":"a","DisplayName":"A","State":"Running","StartMode":"Auto"}`); len(one) != 1 {
		t.Fatal("single object")
	}
}

func TestParseNetstatIbn(t *testing.T) {
	out := `Name    Mtu Network       Address              Ipkts Ierrs Idrop     Ibytes    Opkts Oerrs     Obytes  Coll
vtnet0 1500 <Link#1>      52:54:00:12:34:56  1000     0     0     500000      800     0     300000     0
vtnet0    - 10.0.0.0/24   10.0.0.5            900     -     -     450000      700     -     250000     -
lo0   16384 <Link#2>      lo0                  10     0     0       1000       10     0       1000     0`
	m := parseNetstatIbn(out)
	if c := m["vtnet0"]; c.Rx != 500000 || c.Tx != 300000 || len(m) != 1 {
		t.Fatalf("%+v", m)
	}
}

func TestZypperAndVersions(t *testing.T) {
	z := parseZypperPatches(`Repository | Name                 | Category | Severity  | Interactive | Status | Summary
-----------+----------------------+----------+-----------+-------------+--------+--------
Update     | openSUSE-2024-1234   | security | important | ---         | needed | Security update for openssl
Update     | openSUSE-2024-1200   | security | moderate  | ---         | applied | old`)
	if len(z) != 1 || z[0] != "openSUSE-2024-1234" {
		t.Fatalf("%v", z)
	}
	if !versionLess("0.3.1", "0.3.10") || versionLess("0.4.0", "0.3.9") || versionLess("dev", "1.0.0") {
		t.Fatal("versionLess")
	}
}

func TestVerifySums(t *testing.T) {
	sums := sumsFor(map[string][]byte{assetName(): []byte("binary")})
	// A signature by another key must fail.
	_, other, _ := ed25519.GenerateKey(rand.Reader)
	if _, err := verifySums(sums, ed25519.Sign(other, sums)); err == nil {
		t.Fatal("foreign signature accepted")
	}
	if _, err := verifySums(sums, []byte("short")); err == nil {
		t.Fatal("garbage accepted")
	}
	if !bytes.Contains(sums, []byte(assetName())) {
		t.Fatal("sums")
	}
}

func TestGlobalFlags(t *testing.T) {
	raw, _ := json.Marshal([]string{"service", "action", "restart", "My Service"})
	args, err := globalFlags([]string{"--lang=en", "--args64", base64.StdEncoding.EncodeToString(raw)})
	defer func() { cliLang = langRU }()
	if err != nil || len(args) != 4 || args[3] != "My Service" || cliLang != langEN {
		t.Fatalf("%v %v", args, err)
	}
	if _, err := globalFlags([]string{"--args64", "!!"}); err == nil {
		t.Fatal("bad base64 accepted")
	}
	if a, _ := globalFlags([]string{"metrics"}); strings.Join(a, " ") != "metrics" {
		t.Fatal("plain args")
	}
}
