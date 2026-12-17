package main

import (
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
