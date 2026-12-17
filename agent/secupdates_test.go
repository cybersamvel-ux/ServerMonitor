package main

import (
	"strings"
	"testing"
	"time"
)

func TestParseSecurity(t *testing.T) {
	apt := "Listing...\nopenssl/jammy-updates,jammy-security 3.0.2 amd64 [upgradable from: 3.0.1]\nvim/jammy-updates 2:8.2 amd64 [upgradable from: 2:8.1]\nlibssl3/jammy-security 3.0.2 amd64 [upgradable from: 3.0.1]\n"
	got := parseAptSecurity(apt)
	if strings.Join(got, ",") != "libssl3,openssl" {
		t.Fatalf("apt: %v", got)
	}
	dnf := "ALSA-2024:1 Important/Sec. openssl-libs-1:3.0.7-27.el9.x86_64\nALSA-2024:2 bugfix vim-9.0-1.el9.x86_64\nALSA-2024:3 Moderate/Sec. openssl-libs-1:3.0.7-28.el9.x86_64\n"
	got = parseDnfSecurity(dnf)
	if strings.Join(got, ",") != "openssl-libs" {
		t.Fatalf("dnf: %v", got)
	}
}

func TestStepSecUpdates(t *testing.T) {
	r := Rule{ID: "s", Name: "S", Metric: "security_updates", Threshold: 7}
	st := secUpdatesState{FirstSeen: map[string]int64{}}
	t0 := time.Unix(1_700_000_000, 0)
	if ev := stepSecUpdates(&st, r, []string{"openssl"}, t0); len(ev) != 0 {
		t.Fatalf("fired at once: %v", ev)
	}
	if ev := stepSecUpdates(&st, r, []string{"openssl", "curl"}, t0.Add(6*24*time.Hour)); len(ev) != 0 {
		t.Fatal("fired before 7 days")
	}
	ev := stepSecUpdates(&st, r, []string{"openssl", "curl"}, t0.Add(8*24*time.Hour))
	if len(ev) != 1 || ev[0].State != "firing" || !strings.Contains(ev[0].Message, "openssl") || strings.Contains(ev[0].Message, "curl,") {
		t.Fatalf("firing: %+v", ev)
	}
	if ev := stepSecUpdates(&st, r, []string{"openssl"}, t0.Add(9*24*time.Hour)); len(ev) != 0 {
		t.Fatal("fired twice")
	}
	ev = stepSecUpdates(&st, r, []string{"zlib"}, t0.Add(10*24*time.Hour))
	if len(ev) != 1 || ev[0].State != "resolved" {
		t.Fatalf("resolved: %+v", ev)
	}
	if _, ok := st.FirstSeen["openssl"]; ok {
		t.Fatal("installed package not forgotten")
	}
}
