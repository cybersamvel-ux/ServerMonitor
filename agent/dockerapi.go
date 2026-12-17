package main

// Starting and re-creating containers through the Docker Engine API (unix
// socket) instead of building a shell command line: the app sends a run spec
// as JSON, the agent turns it into a create request, starts the container,
// checks it stays up and, when re-creating, puts the old one back on failure.
// Pulling stays with the CLI (it knows registry logins and credential helpers);
// the app pulls first, with progress.

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type runPort struct {
	Host      string `json:"host"`
	Container string `json:"container"`
	Proto     string `json:"proto"`
	IP        string `json:"ip"`
}

type runVolume struct {
	Source string `json:"source"`
	Target string `json:"target"`
	RO     bool   `json:"ro"`
}

type runSpec struct {
	Image   string      `json:"image"`
	Name    string      `json:"name"`
	Ports   []runPort   `json:"ports"`
	Env     []string    `json:"env"`
	Volumes []runVolume `json:"volumes"`
	Network string      `json:"network"`
	Restart string      `json:"restart"`
	CPUs    string      `json:"cpus"`
	Memory  string      `json:"memory"`
	Cmd     []string    `json:"cmd"`
	// Extra `docker run` flags as words; only a known subset is accepted.
	Extra []string `json:"extra"`
}

type runResult struct {
	ID    string `json:"id"`
	State string `json:"state"`
	OK    bool   `json:"ok"`
	Log   string `json:"log,omitempty"`
	// Restored: re-create failed and the old container is back.
	Restored bool `json:"restored,omitempty"`
}

// ---------- engine client ----------

var dockerSocket = func() string {
	if h := os.Getenv("DOCKER_HOST"); strings.HasPrefix(h, "unix://") {
		return strings.TrimPrefix(h, "unix://")
	}
	return "/var/run/docker.sock"
}

type engine struct{ c *http.Client }

func newEngine() (*engine, error) {
	if hostOS == "windows" {
		return nil, newErr(codeNotSupported, "%s", T("Docker API на Windows пока не поддерживается", "The Docker API is not supported on Windows yet"))
	}
	sock := dockerSocket()
	if _, err := os.Stat(sock); err != nil {
		return nil, failed("%s", T("Docker-демон не запущен", "The Docker daemon is not running"))
	}
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", sock)
	}}
	return &engine{c: &http.Client{Transport: tr, Timeout: 60 * time.Second}}, nil
}

// do sends a request; any 2xx/304 is OK, otherwise the daemon's message becomes the error.
func (e *engine) do(method, path string, body any, out any) error {
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, "http://docker"+path, rd)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := e.c.Do(req)
	if err != nil {
		return failed("%s: %v", T("Нет связи с Docker", "No connection to Docker"), err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode == http.StatusNotModified {
		return nil
	}
	if resp.StatusCode/100 != 2 {
		var m struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(data, &m)
		if m.Message == "" {
			m.Message = strings.TrimSpace(string(data))
		}
		if resp.StatusCode == http.StatusNotFound && strings.Contains(strings.ToLower(m.Message), "no such container") {
			return newErr(codeNotFound, "%s", T("Контейнер не найден", "Container not found"))
		}
		return failed("%s", m.Message)
	}
	if out != nil && len(data) > 0 {
		return json.Unmarshal(data, out)
	}
	return nil
}

func (e *engine) raw(path string) ([]byte, error) {
	resp, err := e.c.Get("http://docker" + path)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return io.ReadAll(io.LimitReader(resp.Body, 1<<20))
}

// ---------- spec → create request ----------

var (
	reRunImage = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._\-/:@]*$`)
	reRunName  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)
	reRunPort  = regexp.MustCompile(`^(\d{1,5})(?:-(\d{1,5}))?$`)
	reRunEnv   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.]*=`)
	reRunVol   = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)
	reRunMem   = regexp.MustCompile(`^(\d+(?:\.\d+)?)([bkmgBKMG]?)$`)
	reRunNet   = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$`)
)

type portRange struct{ a, b int }

func parsePortRange(s string) (portRange, bool) {
	m := reRunPort.FindStringSubmatch(s)
	if m == nil {
		return portRange{}, false
	}
	a, _ := strconv.Atoi(m[1])
	b := a
	if m[2] != "" {
		b, _ = strconv.Atoi(m[2])
	}
	if a < 1 || b > 65535 || b < a || b-a > 1000 {
		return portRange{}, false
	}
	return portRange{a, b}, true
}

func parseMemory(s string) (int64, bool) {
	m := reRunMem.FindStringSubmatch(s)
	if m == nil {
		return 0, false
	}
	f, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 0, false
	}
	mul := map[string]float64{"": 1, "b": 1, "k": 1 << 10, "m": 1 << 20, "g": 1 << 30}[strings.ToLower(m[2])]
	return int64(f * mul), true
}

type createReq struct {
	Image        string              `json:"Image"`
	Env          []string            `json:"Env,omitempty"`
	Cmd          []string            `json:"Cmd,omitempty"`
	Entrypoint   []string            `json:"Entrypoint,omitempty"`
	WorkingDir   string              `json:"WorkingDir,omitempty"`
	User         string              `json:"User,omitempty"`
	Hostname     string              `json:"Hostname,omitempty"`
	Labels       map[string]string   `json:"Labels,omitempty"`
	ExposedPorts map[string]struct{} `json:"ExposedPorts,omitempty"`
	HostConfig   hostConfig          `json:"HostConfig"`
}

type portBinding struct {
	HostIP   string `json:"HostIp"`
	HostPort string `json:"HostPort"`
}

type hostConfig struct {
	Binds         []string                 `json:"Binds,omitempty"`
	PortBindings  map[string][]portBinding `json:"PortBindings,omitempty"`
	NetworkMode   string                   `json:"NetworkMode,omitempty"`
	RestartPolicy struct {
		Name string `json:"Name,omitempty"`
	} `json:"RestartPolicy"`
	NanoCPUs   int64             `json:"NanoCpus,omitempty"`
	Memory     int64             `json:"Memory,omitempty"`
	CapAdd     []string          `json:"CapAdd,omitempty"`
	CapDrop    []string          `json:"CapDrop,omitempty"`
	Privileged bool              `json:"Privileged,omitempty"`
	Sysctls    map[string]string `json:"Sysctls,omitempty"`
	ExtraHosts []string          `json:"ExtraHosts,omitempty"`
	ReadOnly   bool              `json:"ReadonlyRootfs,omitempty"`
	Init       *bool             `json:"Init,omitempty"`
	ShmSize    int64             `json:"ShmSize,omitempty"`
	Devices    []struct {
		PathOnHost        string `json:"PathOnHost"`
		PathInContainer   string `json:"PathInContainer"`
		CgroupPermissions string `json:"CgroupPermissions"`
	} `json:"Devices,omitempty"`
}

// buildCreate validates the spec and maps it to the Engine API. Flags in
// Extra that the API path doesn't know give codeNotSupported, so the app
// falls back to the CLI.
func buildCreate(s runSpec) (createReq, error) {
	var r createReq
	if !reRunImage.MatchString(s.Image) {
		return r, badArgs(T("Некорректный образ: %q", "Invalid image: %q"), s.Image)
	}
	if s.Name != "" && !reRunName.MatchString(s.Name) {
		return r, badArgs(T("Некорректное имя контейнера: %q", "Invalid container name: %q"), s.Name)
	}
	r.Image = s.Image
	r.Cmd = s.Cmd
	for _, e := range s.Env {
		if !reRunEnv.MatchString(e) {
			return r, badArgs(T("Некорректная переменная: %q", "Invalid variable: %q"), e)
		}
		r.Env = append(r.Env, e)
	}
	hc := &r.HostConfig
	for _, p := range s.Ports {
		proto := "tcp"
		if p.Proto == "udp" {
			proto = "udp"
		}
		cr, ok := parsePortRange(p.Container)
		if !ok {
			return r, badArgs(T("Некорректный порт: %q", "Invalid port: %q"), p.Container)
		}
		hr := portRange{}
		if p.Host != "" {
			if hr, ok = parsePortRange(p.Host); !ok || hr.b-hr.a != cr.b-cr.a {
				return r, badArgs(T("Некорректный порт: %q", "Invalid port: %q"), p.Host)
			}
		}
		if p.IP != "" && net.ParseIP(strings.Trim(p.IP, "[]")) == nil {
			return r, badArgs(T("Некорректный адрес: %q", "Invalid address: %q"), p.IP)
		}
		if r.ExposedPorts == nil {
			r.ExposedPorts = map[string]struct{}{}
			hc.PortBindings = map[string][]portBinding{}
		}
		for i := 0; i <= cr.b-cr.a; i++ {
			key := fmt.Sprintf("%d/%s", cr.a+i, proto)
			hp := ""
			if p.Host != "" {
				hp = strconv.Itoa(hr.a + i)
			}
			r.ExposedPorts[key] = struct{}{}
			hc.PortBindings[key] = append(hc.PortBindings[key], portBinding{HostIP: strings.Trim(p.IP, "[]"), HostPort: hp})
		}
	}
	for _, v := range s.Volumes {
		if !strings.HasPrefix(v.Target, "/") || strings.ContainsAny(v.Target+v.Source, ":\n") {
			return r, badArgs(T("Некорректный том: %q", "Invalid volume: %q"), v.Source+":"+v.Target)
		}
		if !strings.HasPrefix(v.Source, "/") && !reRunVol.MatchString(v.Source) {
			return r, badArgs(T("Некорректный том: %q", "Invalid volume: %q"), v.Source)
		}
		b := v.Source + ":" + v.Target
		if v.RO {
			b += ":ro"
		}
		hc.Binds = append(hc.Binds, b)
	}
	if s.Network != "" {
		if !reRunNet.MatchString(s.Network) {
			return r, badArgs(T("Некорректная сеть: %q", "Invalid network: %q"), s.Network)
		}
		hc.NetworkMode = s.Network
	}
	switch s.Restart {
	case "", "no":
	case "always", "unless-stopped", "on-failure":
		hc.RestartPolicy.Name = s.Restart
	default:
		return r, badArgs(T("Некорректная политика перезапуска: %q", "Invalid restart policy: %q"), s.Restart)
	}
	if s.CPUs != "" {
		f, err := strconv.ParseFloat(s.CPUs, 64)
		if err != nil || f <= 0 || f > 1024 {
			return r, badArgs(T("Некорректный лимит CPU: %q", "Invalid CPU limit: %q"), s.CPUs)
		}
		hc.NanoCPUs = int64(f * 1e9)
	}
	if s.Memory != "" {
		m, ok := parseMemory(s.Memory)
		if !ok || m < 6<<20 {
			return r, badArgs(T("Некорректный лимит памяти: %q", "Invalid memory limit: %q"), s.Memory)
		}
		hc.Memory = m
	}
	if err := applyExtra(&r, s.Extra); err != nil {
		return r, err
	}
	return r, nil
}

func applyExtra(r *createReq, words []string) error {
	hc := &r.HostConfig
	for i := 0; i < len(words); i++ {
		w := words[i]
		val := ""
		hasVal := false
		if j := strings.Index(w, "="); strings.HasPrefix(w, "--") && j > 0 {
			w, val, hasVal = w[:j], w[j+1:], true
		}
		next := func() (string, error) {
			if hasVal {
				return val, nil
			}
			if i+1 >= len(words) {
				return "", badArgs(T("Нет значения у %s", "%s has no value"), w)
			}
			i++
			return words[i], nil
		}
		switch w {
		case "--privileged":
			hc.Privileged = true
		case "--read-only":
			hc.ReadOnly = true
		case "--init":
			t := true
			hc.Init = &t
		case "--cap-add", "--cap-drop", "--sysctl", "--add-host", "-w", "--workdir", "-u", "--user",
			"--entrypoint", "-h", "--hostname", "-l", "--label", "--device", "--shm-size":
			v, err := next()
			if err != nil {
				return err
			}
			switch w {
			case "--cap-add":
				hc.CapAdd = append(hc.CapAdd, v)
			case "--cap-drop":
				hc.CapDrop = append(hc.CapDrop, v)
			case "--sysctl":
				k, sv, ok := strings.Cut(v, "=")
				if !ok {
					return badArgs("--sysctl %q", v)
				}
				if hc.Sysctls == nil {
					hc.Sysctls = map[string]string{}
				}
				hc.Sysctls[k] = sv
			case "--add-host":
				hc.ExtraHosts = append(hc.ExtraHosts, v)
			case "-w", "--workdir":
				r.WorkingDir = v
			case "-u", "--user":
				r.User = v
			case "--entrypoint":
				r.Entrypoint = []string{v}
			case "-h", "--hostname":
				r.Hostname = v
			case "-l", "--label":
				k, lv, _ := strings.Cut(v, "=")
				if r.Labels == nil {
					r.Labels = map[string]string{}
				}
				r.Labels[k] = lv
			case "--device":
				parts := strings.Split(v, ":")
				d := struct {
					PathOnHost        string `json:"PathOnHost"`
					PathInContainer   string `json:"PathInContainer"`
					CgroupPermissions string `json:"CgroupPermissions"`
				}{parts[0], parts[0], "rwm"}
				if len(parts) > 1 {
					d.PathInContainer = parts[1]
				}
				if len(parts) > 2 {
					d.CgroupPermissions = parts[2]
				}
				hc.Devices = append(hc.Devices, d)
			case "--shm-size":
				m, ok := parseMemory(v)
				if !ok {
					return badArgs("--shm-size %q", v)
				}
				hc.ShmSize = m
			}
		default:
			return newErr(codeNotSupported, T("Флаг %s не поддерживается через Docker API", "Flag %s is not supported via the Docker API"), w)
		}
	}
	return nil
}

// ---------- create, start, check ----------

type inspectState struct {
	ID    string `json:"Id"`
	Name  string `json:"Name"`
	State struct {
		Status string `json:"Status"`
	} `json:"State"`
	Config struct {
		Tty bool `json:"Tty"`
	} `json:"Config"`
}

// demuxLogs strips the 8-byte frame headers of non-TTY log streams.
func demuxLogs(b []byte) string {
	var out bytes.Buffer
	for len(b) >= 8 && (b[0] == 1 || b[0] == 2) && b[1] == 0 && b[2] == 0 && b[3] == 0 {
		n := int(binary.BigEndian.Uint32(b[4:8]))
		b = b[8:]
		if n > len(b) {
			n = len(b)
		}
		out.Write(b[:n])
		b = b[n:]
	}
	out.Write(b)
	return out.String()
}

// startWait = how long to watch a new container before calling it running.
var startWait = 3 * time.Second

func (e *engine) createStart(name string, req createReq) (runResult, error) {
	path := "/containers/create"
	if name != "" {
		path += "?name=" + url.QueryEscape(name)
	}
	var created struct {
		ID string `json:"Id"`
	}
	if err := e.do("POST", path, req, &created); err != nil {
		return runResult{}, err
	}
	res := runResult{ID: short(created.ID)}
	if err := e.do("POST", "/containers/"+created.ID+"/start", nil, nil); err != nil {
		_ = e.do("DELETE", "/containers/"+created.ID+"?force=1", nil, nil)
		return runResult{}, err
	}
	time.Sleep(startWait)
	var st inspectState
	if err := e.do("GET", "/containers/"+created.ID+"/json", nil, &st); err == nil {
		res.State = st.State.Status
	}
	res.OK = res.State == "running"
	if !res.OK {
		if b, err := e.raw("/containers/" + created.ID + "/logs?stdout=1&stderr=1&tail=30"); err == nil {
			if st.Config.Tty {
				res.Log = string(b)
			} else {
				res.Log = demuxLogs(b)
			}
		}
	}
	return res, nil
}

func short(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}

func decodeSpec(arg string) (runSpec, error) {
	var s runSpec
	b, err := base64.StdEncoding.DecodeString(arg)
	if err != nil {
		return s, badArgs("%s", T("Спецификация не в base64", "The spec is not base64"))
	}
	if err := json.Unmarshal(b, &s); err != nil {
		return s, badArgs(T("Некорректная спецификация: %v", "Invalid spec: %v"), err)
	}
	return s, nil
}

// cmdDockerRun: smagent docker run <base64 JSON spec>
func cmdDockerRun(args []string) (any, error) {
	if len(args) != 1 {
		return nil, badArgs("%s", usageText("smagent docker run <base64 JSON spec>"))
	}
	if err := requireRoot(); err != nil {
		return nil, err
	}
	return dockerRun(args)
}

func dockerRun(args []string) (any, error) {
	s, err := decodeSpec(args[0])
	if err != nil {
		return nil, err
	}
	req, err := buildCreate(s)
	if err != nil {
		return nil, err
	}
	e, err := newEngine()
	if err != nil {
		return nil, err
	}
	res, err := e.createStart(s.Name, req)
	if err != nil {
		return nil, err
	}
	if !res.OK && res.ID != "" {
		// A service that died right away: leave nothing half-started behind.
		_ = e.do("DELETE", "/containers/"+res.ID+"?force=1", nil, nil)
	}
	return res, nil
}

// cmdDockerRecreate: smagent docker recreate <container> <base64 JSON spec>
// The old container is renamed and stopped, the new one created and started;
// if it doesn't stay up the old one gets its name back and starts again.
func cmdDockerRecreate(args []string) (any, error) {
	if len(args) != 2 {
		return nil, badArgs("%s", usageText("smagent docker recreate <container> <base64 JSON spec>"))
	}
	if !validContainer(args[0]) {
		return nil, badArgs(T("Некорректный id/имя контейнера: %q", "Invalid container id/name: %q"), args[0])
	}
	if err := requireRoot(); err != nil {
		return nil, err
	}
	return dockerRecreate(args)
}

func dockerRecreate(args []string) (any, error) {
	s, err := decodeSpec(args[1])
	if err != nil {
		return nil, err
	}
	req, err := buildCreate(s)
	if err != nil {
		return nil, err
	}
	e, err := newEngine()
	if err != nil {
		return nil, err
	}
	var old inspectState
	if err := e.do("GET", "/containers/"+url.PathEscape(args[0])+"/json", nil, &old); err != nil {
		return nil, err
	}
	oldName := strings.TrimPrefix(old.Name, "/")
	bak := oldName + "-sm-old"
	_ = e.do("DELETE", "/containers/"+url.PathEscape(bak)+"?force=1", nil, nil)
	if err := e.do("POST", "/containers/"+old.ID+"/rename?name="+url.QueryEscape(bak), nil, nil); err != nil {
		return nil, err
	}
	wasRunning := old.State.Status == "running"
	restore := func(res runResult) (any, error) {
		if res.ID != "" {
			_ = e.do("DELETE", "/containers/"+res.ID+"?force=1", nil, nil)
		}
		_ = e.do("POST", "/containers/"+old.ID+"/rename?name="+url.QueryEscape(oldName), nil, nil)
		if wasRunning {
			_ = e.do("POST", "/containers/"+old.ID+"/start", nil, nil)
		}
		res.Restored = true
		res.OK = false
		return res, nil
	}
	if err := e.do("POST", "/containers/"+old.ID+"/stop?t=15", nil, nil); err != nil {
		_ = e.do("POST", "/containers/"+old.ID+"/rename?name="+url.QueryEscape(oldName), nil, nil)
		return nil, err
	}
	name := s.Name
	if name == "" {
		name = oldName
	}
	res, err := e.createStart(name, req)
	if err != nil {
		r, _ := restore(runResult{})
		rr := r.(runResult)
		rr.Log = err.Error()
		return rr, nil
	}
	if !res.OK {
		return restore(res)
	}
	_ = e.do("DELETE", "/containers/"+old.ID, nil, nil)
	return res, nil
}
