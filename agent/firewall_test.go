package main

import (
	"reflect"
	"testing"
)

const ufwNumbered = `Status: active

     To                         Action      From
     --                         ------      ----
[ 1] 22/tcp                     ALLOW IN    Anywhere
[ 2] 80,443/tcp                 ALLOW IN    Anywhere                   # web
[ 3] 5432                       DENY IN     10.0.0.0/8
[ 4] Anywhere on eth1           ALLOW IN    192.168.1.10
[ 5] 53                         ALLOW OUT   Anywhere                   (out)
[ 6] 22/tcp (v6)                ALLOW IN    Anywhere (v6)
[10] 8080 (v6)                  LIMIT IN    Anywhere (v6)
`

const ufwVerbose = `Status: active
Logging: on (low)
Default: deny (incoming), allow (outgoing), disabled (routed)
New profiles: skip

To                         Action      From
--                         ------      ----
22/tcp                     ALLOW IN    Anywhere
`

func TestParseUfwNumbered(t *testing.T) {
	active, rules := parseUfwNumbered(ufwNumbered)
	if !active {
		t.Fatal("expected active")
	}
	want := []fwRule{
		{1, "22/tcp", "ALLOW IN", "Anywhere", false},
		{2, "80,443/tcp", "ALLOW IN", "Anywhere", false},
		{3, "5432", "DENY IN", "10.0.0.0/8", false},
		{4, "Anywhere on eth1", "ALLOW IN", "192.168.1.10", false},
		{5, "53", "ALLOW OUT", "Anywhere (out)", false},
		{6, "22/tcp", "ALLOW IN", "Anywhere", true},
		{10, "8080", "LIMIT IN", "Anywhere", true},
	}
	if !reflect.DeepEqual(rules, want) {
		t.Fatalf("got\n%+v\nwant\n%+v", rules, want)
	}
	active, rules = parseUfwNumbered("Status: inactive\n")
	if active || len(rules) != 0 || rules == nil {
		t.Fatalf("inactive: %v %v", active, rules)
	}
}

func TestParseUfwVerboseAndDefaults(t *testing.T) {
	in, out := parseUfwVerbose(ufwVerbose)
	if in != "deny" || out != "allow" {
		t.Fatalf("%q %q", in, out)
	}
	in, out = parseUfwDefaults("IPV6=yes\nDEFAULT_INPUT_POLICY=\"DROP\"\nDEFAULT_OUTPUT_POLICY=\"ACCEPT\"\n")
	if in != "deny" || out != "allow" {
		t.Fatalf("defaults %q %q", in, out)
	}
}

func TestFirewallArgsAndValidation(t *testing.T) {
	if got := buildUfwRuleArgs("allow", 80, "tcp", ""); !reflect.DeepEqual(got, []string{"allow", "80/tcp"}) {
		t.Fatal(got)
	}
	if got := buildUfwRuleArgs("deny", 5432, "", "10.0.0.0/8"); !reflect.DeepEqual(got, []string{"deny", "from", "10.0.0.0/8", "to", "any", "port", "5432"}) {
		t.Fatal(got)
	}
	if got := buildUfwRuleArgs("allow", 53, "udp", "1.2.3.4"); !reflect.DeepEqual(got, []string{"allow", "from", "1.2.3.4", "to", "any", "port", "53", "proto", "udp"}) {
		t.Fatal(got)
	}
	for _, bad := range []string{"0", "65536", "abc", "80/icmp", "-1", "80/", ""} {
		if _, _, err := parsePortSpec(bad); err == nil {
			t.Errorf("parsePortSpec(%q) should fail", bad)
		}
	}
	if p, proto, err := parsePortSpec("443/TCP"); err != nil || p != 443 || proto != "tcp" {
		t.Fatal(p, proto, err)
	}
	if s, err := validateSource("10.1.2.3/8"); err != nil || s != "10.0.0.0/8" {
		t.Fatal(s, err)
	}
	if s, err := validateSource("2001:db8::1"); err != nil || s != "2001:db8::1" {
		t.Fatal(s, err)
	}
	for _, bad := range []string{"any; rm -rf /", "1.2.3", "10.0.0.0/33", ""} {
		if _, err := validateSource(bad); err == nil {
			t.Errorf("validateSource(%q) should fail", bad)
		}
	}
	if p := sshPortFromEnv("1.2.3.4 50000 10.0.0.5 2222"); p != 2222 {
		t.Fatal(p)
	}
	if p := sshPortFromEnv(""); p != 0 {
		t.Fatal(p)
	}
	if ps := parseSshdT("port 22\nport 2200\naddressfamily any\n"); !reflect.DeepEqual(ps, []int{22, 2200}) {
		t.Fatal(ps)
	}
}
