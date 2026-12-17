package main

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestBuildCreate(t *testing.T) {
	r, err := buildCreate(runSpec{
		Image:   "nginx:alpine",
		Name:    "web",
		Ports:   []runPort{{Host: "8080", Container: "80", Proto: "tcp", IP: "127.0.0.1"}, {Host: "", Container: "53", Proto: "udp"}, {Host: "9000-9001", Container: "9000-9001"}},
		Env:     []string{"A=1", "PASS=a b"},
		Volumes: []runVolume{{Source: "data", Target: "/data"}, {Source: "/srv/x", Target: "/x", RO: true}},
		Restart: "unless-stopped",
		CPUs:    "1.5",
		Memory:  "512m",
		Cmd:     []string{"sh", "-c", "echo hi"},
		Extra:   []string{"--cap-add", "NET_ADMIN", "--sysctl=net.ipv4.ip_forward=1", "--privileged", "-w", "/app"},
	})
	if err != nil {
		t.Fatal(err)
	}
	hc := r.HostConfig
	if hc.PortBindings["80/tcp"][0] != (portBinding{"127.0.0.1", "8080"}) || hc.PortBindings["53/udp"][0].HostPort != "" {
		t.Fatalf("ports %+v", hc.PortBindings)
	}
	if hc.PortBindings["9001/tcp"][0].HostPort != "9001" {
		t.Fatalf("range %+v", hc.PortBindings)
	}
	if strings.Join(hc.Binds, ",") != "data:/data,/srv/x:/x:ro" || hc.RestartPolicy.Name != "unless-stopped" {
		t.Fatalf("binds/restart %+v", hc)
	}
	if hc.NanoCPUs != 1_500_000_000 || hc.Memory != 512<<20 || !hc.Privileged || hc.CapAdd[0] != "NET_ADMIN" || hc.Sysctls["net.ipv4.ip_forward"] != "1" || r.WorkingDir != "/app" {
		t.Fatalf("limits/extra %+v %+v", hc, r)
	}
	for _, bad := range []runSpec{
		{Image: "bad image"},
		{Image: "x", Name: "-bad"},
		{Image: "x", Ports: []runPort{{Container: "70000"}}},
		{Image: "x", Ports: []runPort{{Host: "80-81", Container: "80"}}},
		{Image: "x", Env: []string{"1A=x"}},
		{Image: "x", Volumes: []runVolume{{Source: "../etc", Target: "/x"}}},
		{Image: "x", Restart: "sometimes"},
		{Image: "x", Memory: "1k"},
	} {
		if _, err := buildCreate(bad); err == nil {
			t.Errorf("accepted %+v", bad)
		}
	}
	_, err = buildCreate(runSpec{Image: "x", Extra: []string{"--mount", "type=tmpfs"}})
	if ae, ok := err.(*agentError); !ok || ae.Code != codeNotSupported {
		t.Fatalf("unknown flag: %v", err)
	}
}

func TestDemuxLogs(t *testing.T) {
	frame := func(stream byte, s string) []byte {
		h := []byte{stream, 0, 0, 0, 0, 0, 0, 0}
		binary.BigEndian.PutUint32(h[4:], uint32(len(s)))
		return append(h, s...)
	}
	b := append(frame(1, "out\n"), frame(2, "err\n")...)
	if got := demuxLogs(b); got != "out\nerr\n" {
		t.Fatalf("%q", got)
	}
	if got := demuxLogs([]byte("plain tty\n")); got != "plain tty\n" {
		t.Fatalf("%q", got)
	}
}

// fakeDocker serves a tiny subset of the Engine API on a unix socket.
type fakeDocker struct {
	mu         sync.Mutex
	containers map[string]*fakeCtr // by id
	failStart  bool                // new containers exit right away
	calls      []string
}

type fakeCtr struct {
	id, name, status string
}

func (f *fakeDocker) find(ref string) *fakeCtr {
	for _, c := range f.containers {
		if c.id == ref || c.name == ref {
			return c
		}
	}
	return nil
}

func (f *fakeDocker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, r.Method+" "+r.URL.Path)
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	notFound := func() {
		w.WriteHeader(404)
		_, _ = io.WriteString(w, `{"message":"No such container"}`)
	}
	switch {
	case r.Method == "POST" && r.URL.Path == "/containers/create":
		name := r.URL.Query().Get("name")
		if f.find(name) != nil {
			w.WriteHeader(409)
			_, _ = io.WriteString(w, `{"message":"Conflict. The container name is already in use"}`)
			return
		}
		id := strings.Repeat(string(rune('a'+len(f.containers))), 64)
		f.containers[id] = &fakeCtr{id: id, name: name, status: "created"}
		w.WriteHeader(201)
		_ = json.NewEncoder(w).Encode(map[string]string{"Id": id})
	case len(parts) >= 2 && parts[0] == "containers":
		c := f.find(parts[1])
		if c == nil {
			notFound()
			return
		}
		op := ""
		if len(parts) > 2 {
			op = parts[2]
		}
		switch {
		case r.Method == "GET" && op == "json":
			_ = json.NewEncoder(w).Encode(map[string]any{"Id": c.id, "Name": "/" + c.name, "State": map[string]string{"Status": c.status}, "Config": map[string]bool{"Tty": false}})
		case op == "start":
			if f.failStart && strings.HasPrefix(c.name, "new") || f.failStart && c.status == "created" {
				c.status = "exited"
			} else {
				c.status = "running"
			}
			w.WriteHeader(204)
		case op == "stop":
			c.status = "exited"
			w.WriteHeader(204)
		case op == "rename":
			c.name = r.URL.Query().Get("name")
			w.WriteHeader(204)
		case op == "logs":
			h := []byte{2, 0, 0, 0, 0, 0, 0, 5}
			_, _ = w.Write(append(h, "boom\n"...))
		case r.Method == "DELETE":
			delete(f.containers, c.id)
			w.WriteHeader(204)
		default:
			w.WriteHeader(400)
		}
	default:
		w.WriteHeader(404)
	}
}

func withFakeDocker(t *testing.T, f *fakeDocker) {
	t.Helper()
	dir, err := os.MkdirTemp("", "smd")
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "d.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Skip("no unix sockets:", err)
	}
	srv := &http.Server{Handler: f}
	go func() { _ = srv.Serve(ln) }()
	oldSock, oldWait := dockerSocket, startWait
	dockerSocket = func() string { return sock }
	startWait = 10 * time.Millisecond
	t.Cleanup(func() {
		_ = srv.Close()
		dockerSocket, startWait = oldSock, oldWait
		_ = os.RemoveAll(dir)
	})
}

func specArg(s runSpec) string {
	b, _ := json.Marshal(s)
	return base64.StdEncoding.EncodeToString(b)
}

func TestDockerRunAndRecreate(t *testing.T) {
	f := &fakeDocker{containers: map[string]*fakeCtr{}}
	withFakeDocker(t, f)

	out, err := dockerRun([]string{specArg(runSpec{Image: "nginx", Name: "web"})})
	if err != nil {
		t.Fatal(err)
	}
	if res := out.(runResult); !res.OK || res.State != "running" {
		t.Fatalf("run %+v", res)
	}

	// Re-create OK: old one removed, new one has the name.
	out, err = dockerRecreate([]string{"web", specArg(runSpec{Image: "nginx:alpine"})})
	if err != nil {
		t.Fatal(err)
	}
	if res := out.(runResult); !res.OK || len(f.containers) != 1 || f.find("web") == nil || f.find("web").status != "running" {
		t.Fatalf("recreate %+v %+v", res, f.containers)
	}

	// Re-create where the new one dies: the old one is back, running, with its name.
	f.failStart = true
	old := f.find("web").id
	out, err = dockerRecreate([]string{"web", specArg(runSpec{Image: "broken"})})
	if err != nil {
		t.Fatal(err)
	}
	res := out.(runResult)
	if res.OK || !res.Restored || !strings.Contains(res.Log, "boom") {
		t.Fatalf("restore %+v", res)
	}
	if c := f.find("web"); c == nil || c.id != old || c.status != "running" || len(f.containers) != 1 {
		t.Fatalf("after restore %+v", f.containers)
	}
}
