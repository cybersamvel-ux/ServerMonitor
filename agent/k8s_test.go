package main

import (
	"os"
	"strings"
	"testing"
)

func TestPodIssue(t *testing.T) {
	cases := []struct {
		line   string
		bad    bool
		detail string
	}{
		{"default\tweb-1\tRunning\t\t\tReplicaSet\t\ttrue|0||;", false, "Running"},
		{"default\tapi-1\tRunning\t\t\tReplicaSet\t\tfalse|14|CrashLoopBackOff|Error;", true, "CrashLoopBackOff, перезапусков 14"},
		{"default\tw\tRunning\t\t\t\t\tfalse|3||OOMKilled;", true, "OOMKilled"},
		{"shop\timg\tPending\t\t\t\t\tfalse|0|ImagePullBackOff|;", true, "ImagePullBackOff"},
		{"shop\tdb-0\tPending\t\t\tStatefulSet\t\tfalse|0|ContainerCreating|;", true, "Pending"},
		{"shop\tmigr\tPending\t\t\t\tCrashLoopBackOff|\tfalse|0|PodInitializing|;", true, "Init:CrashLoopBackOff"},
		{"kube-system\tjob\tSucceeded\t\t\tJob\t\tfalse|0|Completed|;", false, "Succeeded"},
		{"kube-system\tjob2\tFailed\t\t\tJob\t\tfalse|0|Error|;", true, "Error"},
		{"kube-system\tjob3\tFailed\t\t\tJob\t\tfalse|0|Completed|;", false, "Failed"},
		{"default\told\tRunning\t2026-12-17T10:00:00Z\t\t\t\ttrue|0||;", false, "Running"},
		{"default\tev\tFailed\t\tEvicted\t\t\t", true, "Evicted"},
		{"default\tslow\tRunning\t\t\t\t\tfalse|0||;", true, "не готов"},
	}
	for _, c := range cases {
		subj, is, ok := podIssue(c.line)
		if !ok || is.Bad != c.bad || is.Detail != c.detail {
			t.Errorf("%q: got %s %+v ok=%v, want bad=%v %q", c.line, subj, is, ok, c.bad, c.detail)
		}
	}
	if _, _, ok := podIssue("garbage"); ok {
		t.Error("garbage parsed")
	}
}

func TestKubeNodesWorkloads(t *testing.T) {
	n := parseKubeNodes("node-1\tTrue\tKubeletReady\nnode-2\tUnknown\tNodeStatusUnknown\n")
	if n["node-1"].Bad || !n["node-2"].Bad || n["node-2"].Detail != "NotReady (NodeStatusUnknown)" {
		t.Errorf("nodes: %+v", n)
	}
	w := parseKubeWorkloads("Deployment\tdefault\tweb\t2\t2\nDeployment\tdefault\tapi\t3\t\nDaemonSet\tkube-system\tsvclb\t2\t1\nDeployment\tdefault\toff\t0\t\n")
	if w["Deployment default/web"].Bad || !w["Deployment default/api"].Bad || w["Deployment default/api"].Detail != "0/3" ||
		!w["DaemonSet kube-system/svclb"].Bad || w["Deployment default/off"].Bad {
		t.Errorf("workloads: %+v", w)
	}
}

func TestKubeRules(t *testing.T) {
	ok := []Rule{
		{ID: "k1", Name: "pods", Metric: "k8s_pod", Target: "*", Exclude: []string{"kube-system/*", "default/web-1"}},
		{ID: "k2", Name: "nodes", Metric: "k8s_node", Target: "*", Exclude: []string{"node-2"}},
		{ID: "k3", Name: "wl", Metric: "k8s_workload", Target: "*", Exclude: []string{"Deployment default/api"}},
	}
	if err := validateRules(ok); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []Rule{
		{ID: "b1", Name: "x", Metric: "k8s_pod", Target: "default/web"},
		{ID: "b2", Name: "x", Metric: "k8s_pod", Target: "*", Exclude: []string{"a; rm -rf /"}},
	} {
		if validateRules([]Rule{bad}) == nil {
			t.Errorf("accepted %+v", bad)
		}
	}

	snap := Snapshot{Kube: &kubeSnap{Pods: map[string]kubeIssue{
		"default/api-1":     {Bad: true, Detail: "CrashLoopBackOff", DetailEn: "CrashLoopBackOff"},
		"default/web-1":     {Bad: true, Detail: "Pending"},
		"kube-system/dns-1": {Bad: true, Detail: "Pending"},
		"default/ok":        {Detail: "Running"},
	}}}
	tr := NewTracker()
	ev := stepRule(tr, ok[0], snap, 1000)
	if len(ev) != 1 || ev[0].Subject != "default/api-1" || ev[0].State != "firing" ||
		!strings.Contains(ev[0].Message, "Под default/api-1 в аварии: CrashLoopBackOff") ||
		!strings.Contains(ev[0].MessageEn, "Pod default/api-1 is failing") {
		t.Fatalf("events: %+v", ev)
	}
	// The pod is gone (deleted / replaced): the alert resolves.
	delete(snap.Kube.Pods, "default/api-1")
	ev = stepRule(tr, ok[0], snap, 1060)
	if len(ev) != 1 || ev[0].State != "resolved" || ev[0].Subject != "default/api-1" {
		t.Fatalf("resolve: %+v", ev)
	}
	// No kubectl data: nothing changes.
	if ev := stepRule(tr, ok[1], Snapshot{}, 1100); ev != nil {
		t.Fatalf("unknown: %+v", ev)
	}
	ws := Snapshot{Kube: &kubeSnap{Workloads: parseKubeWorkloads("Deployment\tdefault\tweb\t2\t1\n")}}
	ev = stepRule(tr, ok[2], ws, 1200)
	if len(ev) != 1 || ev[0].Message != "Deployment default/web: готово реплик 1/2" {
		t.Fatalf("workload: %+v", ev)
	}
}

func TestWordPressCheck(t *testing.T) {
	s := func(v string) *string { return &v }
	vul := []wpVuln{{Operator: &struct {
		MinVersion  *string `json:"min_version"`
		MinOperator *string `json:"min_operator"`
		MaxVersion  *string `json:"max_version"`
		MaxOperator *string `json:"max_operator"`
	}{MaxVersion: s("5.3.2"), MaxOperator: s("lt")}}}
	if !affects("5.3", vul) || affects("5.3.2", vul) || affects("5.10", vul) {
		t.Error("affects")
	}
	if compareVersions("5.10", "5.9") != 1 || compareVersions("1.0", "1.0.0") != 0 || compareVersions("6.4", "6.4.1") != -1 {
		t.Error("compare")
	}
	r := Rule{ID: "w1", Name: "blog.example.com", Enabled: true, Metric: "wp_updates", Target: "/var/www/blog"}
	if err := validateRules([]Rule{r}); err != nil {
		t.Fatal(err)
	}
	if validateRules([]Rule{{ID: "w2", Name: "x", Metric: "wp_updates", Target: "relative/../x"}}) == nil {
		t.Error("bad path accepted")
	}
	tr := NewTracker()
	snap := Snapshot{WordPress: map[string]wpState{"/var/www/blog": {OK: true, Issues: []string{"ядро 6.7.1 → 6.7.2"}, IssuesEn: []string{"core 6.7.1 → 6.7.2"}}}}
	ev := stepRule(tr, r, snap, 100)
	if len(ev) != 1 || ev[0].Message != "WordPress «blog.example.com»: обновления безопасности — ядро 6.7.1 → 6.7.2" ||
		ev[0].MessageEn != "WordPress “blog.example.com”: security updates — core 6.7.1 → 6.7.2" {
		t.Fatalf("%+v", ev)
	}
	snap.WordPress["/var/www/blog"] = wpState{OK: true}
	if ev := stepRule(tr, r, snap, 200); len(ev) != 1 || ev[0].State != "resolved" {
		t.Fatalf("%+v", ev)
	}
	// Not checked yet: nothing happens.
	if ev := stepRule(tr, r, Snapshot{}, 300); ev != nil {
		t.Fatalf("%+v", ev)
	}
}

func TestWpVulnLive(t *testing.T) {
	if os.Getenv("SM_NET") == "" {
		t.Skip("network")
	}
	if !vulnerable("plugin", "contact-form-7", "5.3") || vulnerable("plugin", "contact-form-7", "99.0") {
		t.Error("live check")
	}
}
