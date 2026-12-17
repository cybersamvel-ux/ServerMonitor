package main

import "testing"

const ssOut = `tcp   LISTEN 0      4096         0.0.0.0:22        0.0.0.0:*    users:(("sshd",pid=812,fd=3))
tcp   LISTEN 0      511             [::]:80           [::]:*    users:(("nginx",pid=1001,fd=7),("nginx",pid=1002,fd=7))
tcp   LISTEN 0      4096   127.0.0.53%lo:53        0.0.0.0:*    users:(("systemd-resolve",pid=600,fd=14))
udp   UNCONN 0      0      127.0.0.53%lo:53        0.0.0.0:*    users:(("systemd-resolve",pid=600,fd=13))
tcp   LISTEN 0      128                *:9100            *:*
tcp   ESTAB  0      0          10.0.0.5:22       1.2.3.4:5555  users:(("sshd",pid=900,fd=4))
tcp   LISTEN 0      4096       [::1]:5432           [::]:*
`

func TestParseSS(t *testing.T) {
	ps := parseSS(ssOut)
	want := []listenPort{
		{Proto: "tcp", Address: "0.0.0.0", Port: 22, Process: "sshd", PID: 812},
		{Proto: "tcp", Address: "127.0.0.53", Port: 53, Process: "systemd-resolve", PID: 600},
		{Proto: "udp", Address: "127.0.0.53", Port: 53, Process: "systemd-resolve", PID: 600},
		{Proto: "tcp", Address: "::", Port: 80, Process: "nginx", PID: 1001},
		{Proto: "tcp", Address: "::1", Port: 5432},
		{Proto: "tcp", Address: "*", Port: 9100},
	}
	if len(ps) != len(want) {
		t.Fatalf("got %d ports: %+v", len(ps), ps)
	}
	for i := range want {
		if ps[i] != want[i] {
			t.Errorf("port %d: got %+v want %+v", i, ps[i], want[i])
		}
	}
}

func TestParseProcNet(t *testing.T) {
	tcp := `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0
   1: 0100007F:0CEA 00000000:0000 0A 00000000:00000000 00:00000000 00000000   113        0 23456 1 0000000000000000 100 0 0 10 0
   2: 0500000A:0016 0400000A:15B3 01 00000000:00000000 02:00000000 00000000     0        0 34567 4 0000000000000000 20 4 30 10 -1
`
	es := parseProcNet(tcp, "tcp")
	if len(es) != 2 {
		t.Fatalf("got %+v", es)
	}
	if es[0].port.Address != "0.0.0.0" || es[0].port.Port != 22 || es[0].inode != "12345" {
		t.Fatalf("e0 = %+v", es[0])
	}
	if es[1].port.Address != "127.0.0.1" || es[1].port.Port != 3306 {
		t.Fatalf("e1 = %+v", es[1])
	}
	tcp6 := `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4567 1 0000000000000000 100 0 0 10 0
`
	es = parseProcNet(tcp6, "tcp")
	if len(es) != 1 || es[0].port.Address != "::1" || es[0].port.Port != 80 {
		t.Fatalf("tcp6 = %+v", es)
	}
}
