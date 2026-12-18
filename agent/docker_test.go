package main

import (
	"strings"
	"testing"
)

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

func TestStoppedIsNotCrashed(t *testing.T) {
	for name, tc := range map[string]struct {
		c    container
		want bool
	}{
		"job finished":                    {container{State: "exited", ExitCode: 0, RestartPolicy: "no"}, false},
		"docker stop, SIGTERM ignored":    {container{State: "exited", ExitCode: 137, RestartPolicy: "no"}, false},
		"stopped by hand, code 1":         {container{State: "exited", ExitCode: 1, RestartPolicy: "unless-stopped"}, false},
		"stopped by hand, always":         {container{State: "exited", ExitCode: 2, RestartPolicy: "always"}, false},
		"periodic job between two runs":   {container{State: "restarting", ExitCode: 0, RestartPolicy: "always"}, false},
		"created, never started":          {container{State: "created", ExitCode: -1}, false},
		"failed for good":                 {container{State: "exited", ExitCode: 1, RestartPolicy: "on-failure"}, true},
		"failed without restart policy":   {container{State: "exited", ExitCode: 1, RestartPolicy: "no"}, true},
		"out of memory":                   {container{State: "exited", ExitCode: 137, OOMKilled: true}, true},
		"couldn't start: port is taken":   {container{State: "exited", ExitCode: 128, StartError: true, RestartPolicy: "always"}, true},
		"fails and restarts all the time": {container{State: "restarting", ExitCode: 1, RestartPolicy: "always"}, true},
	} {
		if got := tc.c.crashed(); got != tc.want {
			t.Errorf("%s: crashed=%v", name, got)
		}
	}
	if n := failedExits("0\n0\n1\n143\n139\n"); n != 2 {
		t.Errorf("failed exits: %d", n)
	}
}

func TestCrashedWithInspect(t *testing.T) {
	cs := []container{
		{ID: "aaaaaaaaaaaa", Name: "job", State: "exited", ExitCode: 0},
		{ID: "bbbbbbbbbbbb", Name: "web", State: "exited", ExitCode: 143},
		{ID: "cccccccccccc", Name: "oom", State: "exited", ExitCode: 0},
		{ID: "dddddddddddd", Name: "seg", State: "exited", ExitCode: 139},
		{ID: "eeeeeeeeeeee", Name: "task", State: "exited", ExitCode: 1},
		{ID: "ffffffffffff", Name: "api", State: "running", ExitCode: -1},
	}
	out := strings.Join([]string{
		"aaaaaaaaaaaa1111|0|false|0|no|<no value><no value>",
		"bbbbbbbbbbbb2222|143|false|0|always|<no value><no value>",
		"cccccccccccc3333|137|true|0|unless-stopped|<no value><no value>",
		"dddddddddddd4444|139|false|0|no|<no value><no value>",
		"eeeeeeeeeeee5555|1|false|0|no|true<no value>",
		"ffffffffffff6666|0|false|4|always|<no value><no value>",
	}, "\n")
	parseInspect(cs, out)
	if cs[0].RestartPolicy != "no" || cs[5].RestartCount != 4 || !cs[2].OOMKilled || !cs[4].OneShot {
		t.Fatalf("inspect: %+v", cs)
	}
	if cs[2].ExitCode != 137 {
		t.Fatalf("exit code from inspect: %d", cs[2].ExitCode)
	}
	want := map[string]bool{"job": false, "web": false, "oom": true, "seg": true, "task": false, "api": false}
	for _, c := range cs {
		if c.crashed() != want[c.Name] {
			t.Errorf("%s: crashed=%v", c.Name, c.crashed())
		}
	}
	if r := crashReason(cs[2], langRU); r != "убит из-за нехватки памяти" {
		t.Errorf("oom reason %q", r)
	}

	// Crash loop: restart count grows while the container is up again.
	var tr restartTracker
	run := []container{{ID: "ffffffffffff", Name: "api", State: "running", RestartCount: 4}}
	tr.observe(run, 0)
	if run[0].crashed() {
		t.Fatal("first look is not a loop")
	}
	run[0].RestartCount = 7
	tr.observe(run, 300)
	if !run[0].crashed() || run[0].RecentRestarts != 3 {
		t.Fatalf("loop: %+v", run[0])
	}
	// Quiet for longer than the window: no longer a loop.
	run[0].RecentRestarts = 0
	tr.observe(run, 300+restartWindow+1)
	tr.observe(run, 300+2*restartWindow+2)
	if run[0].crashed() {
		t.Fatalf("stale loop: %+v", run[0])
	}
}
