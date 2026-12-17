package main

import "testing"

const systemctlOut = `cron.service                       loaded active running Regular background program processing daemon
nginx.service                      loaded active running A high performance web server and a reverse proxy server
● postgresql@16-main.service       loaded failed failed  PostgreSQL Cluster 16-main
systemd-fsck@dev-sda1.service      loaded active exited  File System Check on /dev/sda1
`

func TestParseSystemctlUnits(t *testing.T) {
	us := parseSystemctlUnits(systemctlOut)
	if len(us) != 4 {
		t.Fatalf("len %d: %+v", len(us), us)
	}
	if us[1] != (serviceUnit{"nginx.service", "active", "running", "A high performance web server and a reverse proxy server"}) {
		t.Fatalf("%+v", us[1])
	}
	if us[2].Name != "postgresql@16-main.service" || us[2].Active != "failed" || us[2].Sub != "failed" {
		t.Fatalf("%+v", us[2])
	}
	if normalizeService("nginx") != "nginx.service" || normalizeService("a.socket") != "a.socket" {
		t.Fatal("normalizeService")
	}
}
