package main

import "testing"

const dockerPsOut = `{"Command":"\"/docker-entrypoint.…\"","CreatedAt":"2024-12-01 10:00:00 +0000 UTC","ID":"abc123def4567890abcdef","Image":"nginx:1.27","Labels":"","LocalVolumes":"0","Mounts":"","Names":"web","Networks":"bridge","Ports":"0.0.0.0:80->80/tcp","RunningFor":"2 weeks ago","Size":"0B","State":"running","Status":"Up 3 hours"}
{"CreatedAt":"2024-11-01 09:00:00 +0000 UTC","ID":"0123456789ab","Image":"redis:7","Names":"cache","Ports":"","State":"exited","Status":"Exited (0) 2 days ago"}
{"CreatedAt":"2024-11-01 09:00:00 +0000 UTC","ID":"fedcba987654","Image":"postgres:16","Names":"db","Ports":"5432/tcp","Status":"Up 5 minutes (Paused)"}
`

func TestParseDockerPs(t *testing.T) {
	cs, err := parseDockerPs(dockerPsOut)
	if err != nil {
		t.Fatal(err)
	}
	if len(cs) != 3 {
		t.Fatalf("len %d", len(cs))
	}
	want0 := container{ID: "abc123def456", Name: "web", Image: "nginx:1.27", State: "running", Status: "Up 3 hours", Ports: "0.0.0.0:80->80/tcp", CreatedAt: "2024-12-01 10:00:00 +0000 UTC", ExitCode: -1}
	if cs[0] != want0 {
		t.Fatalf("got %+v", cs[0])
	}
	if cs[1].State != "exited" || cs[2].State != "paused" {
		t.Fatalf("states %q %q", cs[1].State, cs[2].State)
	}
	if cs, err := parseDockerPs("\n"); err != nil || cs == nil || len(cs) != 0 {
		t.Fatal(cs, err)
	}
	if _, err := parseDockerPs("not json"); err == nil {
		t.Fatal("expected error")
	}
}

func TestValidators(t *testing.T) {
	for _, ok := range []string{"web", "abc123def456", "my_app.1-2"} {
		if !validContainer(ok) {
			t.Errorf("container %q should be valid", ok)
		}
	}
	for _, bad := range []string{"", "-rf", "a b", "a;b", "$(x)", "a/b"} {
		if validContainer(bad) {
			t.Errorf("container %q should be invalid", bad)
		}
	}
	for _, ok := range []string{"nginx", "nginx.service", "getty@tty1.service", "dev-sda1.swap", "a:b"} {
		if !validService(ok) {
			t.Errorf("service %q should be valid", ok)
		}
	}
	for _, bad := range []string{"", "--now", "a b", "a;b", "a/b"} {
		if validService(bad) {
			t.Errorf("service %q should be invalid", bad)
		}
	}
}
