package main

// Kubernetes alerts: pods in trouble (CrashLoopBackOff, ImagePullBackOff,
// OOMKilled, stuck Pending…), NotReady nodes, and Deployments / StatefulSets /
// DaemonSets with fewer ready replicas than wanted. kubectl is found the way
// the app finds it (kubectl, k3s kubectl, microk8s kubectl, rke2) with the
// kubeconfig those distributions write.

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var k8sMetrics = map[string]bool{"k8s_pod": true, "k8s_node": true, "k8s_workload": true}

type kubeIssue struct {
	Bad      bool
	Detail   string
	DetailEn string
}

// kubeSnap: subject ("ns/name", node name, "Kind ns/name") → state. A nil
// map means that list could not be read.
type kubeSnap struct {
	Pods      map[string]kubeIssue
	Nodes     map[string]kubeIssue
	Workloads map[string]kubeIssue
}

var kubeconfigCandidates = []string{
	"/etc/rancher/k3s/k3s.yaml",
	"/etc/rancher/rke2/rke2.yaml",
	"/etc/kubernetes/admin.conf",
	"/var/snap/microk8s/current/credentials/client.config",
}

// kubectlInvocation: the binary, leading args and extra env; ok=false when
// there is no kubectl on this host.
func kubectlInvocation() (bin string, pre []string, env []string, ok bool) {
	if hostOS == "windows" {
		return "", nil, nil, false
	}
	switch {
	case kubeLookPath("kubectl") != "":
		bin = kubeLookPath("kubectl")
	case kubeLookPath("k3s") != "":
		bin, pre = kubeLookPath("k3s"), []string{"kubectl"}
	case kubeLookPath("microk8s") != "":
		bin, pre = kubeLookPath("microk8s"), []string{"kubectl"}
	case fileExists("/var/lib/rancher/rke2/bin/kubectl"):
		bin = "/var/lib/rancher/rke2/bin/kubectl"
	default:
		return "", nil, nil, false
	}
	if os.Getenv("KUBECONFIG") == "" {
		home, _ := os.UserHomeDir()
		if home == "" || !fileExists(filepath.Join(home, ".kube", "config")) {
			for _, f := range kubeconfigCandidates {
				if fileExists(f) {
					env = append(env, "KUBECONFIG="+f)
					break
				}
			}
		}
	}
	return bin, pre, env, true
}

func kubeLookPath(name string) string {
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	for _, d := range []string{"/usr/local/bin", "/usr/bin", "/snap/bin"} {
		if p := filepath.Join(d, name); fileExists(p) {
			return p
		}
	}
	return ""
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func runKubectl(args ...string) (string, error) {
	bin, pre, env, ok := kubectlInvocation()
	if !ok {
		return "", os.ErrNotExist
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, append(append(pre, "--request-timeout=20s"), args...)...)
	ownGroup(cmd)
	cmd.Env = append(append(os.Environ(), "LC_ALL=C", "LANG=C"), env...)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		return "", err
	}
	return out.String(), nil
}

const podsJSONPath = `{range .items[*]}{.metadata.namespace}{"\t"}{.metadata.name}{"\t"}{.status.phase}{"\t"}{.metadata.deletionTimestamp}{"\t"}{.status.reason}{"\t"}{.metadata.ownerReferences[0].kind}{"\t"}{range .status.initContainerStatuses[*]}{.state.waiting.reason}{.state.terminated.reason}|{end}{"\t"}{range .status.containerStatuses[*]}{.ready}|{.restartCount}|{.state.waiting.reason}{.state.terminated.reason}|{.lastState.terminated.reason};{end}{"\n"}{end}`

const nodesJSONPath = `{range .items[*]}{.metadata.name}{"\t"}{range .status.conditions[?(@.type=="Ready")]}{.status}{"\t"}{.reason}{end}{"\n"}{end}`

const workloadsJSONPath = `{range .items[*]}{.kind}{"\t"}{.metadata.namespace}{"\t"}{.metadata.name}{"\t"}{.spec.replicas}{.status.desiredNumberScheduled}{"\t"}{.status.readyReplicas}{.status.numberReady}{"\n"}{end}`

// Container waiting/terminated reasons that mean the pod is broken.
var badPodReason = regexp.MustCompile(`CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainer|InvalidImageName|RunContainerError|OOMKilled|Error`)

// podIssue decides whether a pod line describes a pod in trouble.
func podIssue(line string) (subject string, is kubeIssue, ok bool) {
	f := strings.Split(line, "\t")
	if len(f) < 8 {
		return "", kubeIssue{}, false
	}
	ns, name, phase, deleting, reason, owner, inits, mains := f[0], f[1], f[2], f[3], f[4], f[5], f[6], f[7]
	subject = ns + "/" + name
	if deleting != "" || phase == "Succeeded" {
		return subject, kubeIssue{Detail: phase}, true
	}
	for _, r := range strings.Split(inits, "|") {
		if r != "" && r != "Completed" && badPodReason.MatchString(r) {
			return subject, kubeIssue{Bad: true, Detail: "Init:" + r}, true
		}
	}
	notReady := false
	for _, c := range strings.Split(mains, ";") {
		if c == "" {
			continue
		}
		p := strings.Split(c, "|")
		for len(p) < 4 {
			p = append(p, "")
		}
		ready, restarts, now, last := p[0] == "true", p[1], p[2], p[3]
		if now != "" && now != "Completed" && badPodReason.MatchString(now) {
			d := now
			if last == "OOMKilled" {
				d += " (OOMKilled)"
			}
			if n, _ := strconv.Atoi(restarts); n > 0 {
				return subject, kubeIssue{Bad: true, Detail: d + ", перезапусков " + restarts, DetailEn: d + ", restarts " + restarts}, true
			}
			return subject, kubeIssue{Bad: true, Detail: d}, true
		}
		if !ready && phase == "Running" {
			notReady = true
			if last == "OOMKilled" {
				return subject, kubeIssue{Bad: true, Detail: "OOMKilled"}, true
			}
		}
	}
	switch {
	case phase == "Failed" && owner != "Job" && owner != "CronJob":
		d := reason
		if d == "" {
			d = "Failed"
		}
		return subject, kubeIssue{Bad: true, Detail: d}, true
	case phase == "Pending":
		return subject, kubeIssue{Bad: true, Detail: "Pending"}, true
	case phase == "Unknown":
		return subject, kubeIssue{Bad: true, Detail: "Unknown"}, true
	case notReady:
		return subject, kubeIssue{Bad: true, Detail: "не готов", DetailEn: "not ready"}, true
	}
	return subject, kubeIssue{Detail: phase}, true
}

func parseKubePods(out string) map[string]kubeIssue {
	m := map[string]kubeIssue{}
	for _, l := range strings.Split(out, "\n") {
		if subj, is, ok := podIssue(l); ok {
			m[subj] = is
		}
	}
	return m
}

func parseKubeNodes(out string) map[string]kubeIssue {
	m := map[string]kubeIssue{}
	for _, l := range strings.Split(out, "\n") {
		f := strings.Split(l, "\t")
		if len(f) < 2 || f[0] == "" {
			continue
		}
		bad := f[1] != "True"
		d := "Ready"
		if bad {
			d = "NotReady"
			if len(f) > 2 && f[2] != "" {
				d += " (" + f[2] + ")"
			}
		}
		m[f[0]] = kubeIssue{Bad: bad, Detail: d}
	}
	return m
}

func parseKubeWorkloads(out string) map[string]kubeIssue {
	m := map[string]kubeIssue{}
	for _, l := range strings.Split(out, "\n") {
		f := strings.Split(l, "\t")
		if len(f) < 5 || f[2] == "" {
			continue
		}
		want, _ := strconv.Atoi(f[3])
		ready, _ := strconv.Atoi(f[4])
		d := strconv.Itoa(ready) + "/" + strconv.Itoa(want)
		m[f[0]+" "+f[1]+"/"+f[2]] = kubeIssue{Bad: ready < want, Detail: d}
	}
	return m
}

func kubeSnapshot(need map[string]bool) *kubeSnap {
	if _, _, _, ok := kubectlInvocation(); !ok {
		return nil
	}
	var s kubeSnap
	if need["k8s_pod"] {
		if out, err := runKubectl("get", "pods", "-A", "-o", "jsonpath="+podsJSONPath); err == nil {
			s.Pods = parseKubePods(out)
		}
	}
	if need["k8s_node"] {
		if out, err := runKubectl("get", "nodes", "-o", "jsonpath="+nodesJSONPath); err == nil {
			s.Nodes = parseKubeNodes(out)
		}
	}
	if need["k8s_workload"] {
		if out, err := runKubectl("get", "deployments,statefulsets,daemonsets", "-A", "-o", "jsonpath="+workloadsJSONPath); err == nil {
			s.Workloads = parseKubeWorkloads(out)
		}
	}
	return &s
}

// kubeResults turns a snapshot list into per-subject results for a "*" rule.
func kubeResults(r Rule, s Snapshot) (res []subResult, known bool) {
	if s.Kube == nil {
		return nil, false
	}
	var m map[string]kubeIssue
	switch r.Metric {
	case "k8s_pod":
		m = s.Kube.Pods
	case "k8s_node":
		m = s.Kube.Nodes
	case "k8s_workload":
		m = s.Kube.Workloads
	}
	if m == nil {
		return nil, false
	}
	for subj, is := range m {
		if r.excludes(subj) || (r.Metric == "k8s_pod" && r.excludes(strings.SplitN(subj, "/", 2)[0]+"/*")) {
			continue
		}
		res = append(res, subResult{subj, evalResult{Known: true, Cond: is.Bad, Value: b2f(is.Bad), Detail: is.Detail, DetailEn: is.DetailEn}})
	}
	return res, true
}

// Exclusions: "ns/name", "ns/*" (pods of a namespace), a node name, "Kind ns/name".
var reKubeExclude = regexp.MustCompile(`^([A-Za-z]+ )?[a-z0-9]([-a-z0-9.]*[a-z0-9])?(/([a-z0-9]([-a-z0-9.]*[a-z0-9])?|\*))?$`)

func validKubeExclude(s string) bool { return len(s) <= 300 && reKubeExclude.MatchString(s) }

func kubeMessage(r Rule, state string, res evalResult, lg lang) string {
	t := func(ru, en string) string { return TL(lg, ru, en) }
	d := res.detail(lg)
	switch r.Metric {
	case "k8s_pod":
		if state == "firing" {
			return t("Под ", "Pod ") + r.Target + t(" в аварии: ", " is failing: ") + d
		}
		return t("Под ", "Pod ") + r.Target + t(" снова в порядке", " is fine again")
	case "k8s_node":
		if state == "firing" {
			return t("Нода ", "Node ") + r.Target + t(" не готова: ", " is not ready: ") + d
		}
		return t("Нода ", "Node ") + r.Target + t(" снова Ready", " is Ready again")
	case "k8s_workload":
		if state == "firing" {
			return r.Target + t(": готово реплик ", ": ready replicas ") + d
		}
		return r.Target + t(": все реплики готовы", ": all replicas ready")
	}
	return ""
}

// In the daemon kubectl (up to 30 s a call, several calls) runs aside: each tick
// uses the last result and starts a fresh one if none is running.
var kubeAsync struct {
	sync.Mutex
	running bool
	snap    *kubeSnap
}

func kubeSnapshotFor(need map[string]bool) *kubeSnap {
	if !daemonMode {
		return kubeSnapshot(need)
	}
	kubeAsync.Lock()
	defer kubeAsync.Unlock()
	if !kubeAsync.running {
		kubeAsync.running = true
		n := make(map[string]bool, len(need))
		for k, v := range need {
			n[k] = v
		}
		go func() {
			defer guard("проверка Kubernetes")
			snap := kubeSnapshot(n)
			kubeAsync.Lock()
			kubeAsync.snap, kubeAsync.running = snap, false
			kubeAsync.Unlock()
		}()
	}
	return kubeAsync.snap
}
