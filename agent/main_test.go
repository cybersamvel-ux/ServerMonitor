package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func runJSON(t *testing.T, args ...string) (int, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	code := run(args, &buf)
	var m map[string]any
	if err := json.Unmarshal(buf.Bytes(), &m); err != nil {
		t.Fatalf("output is not one JSON object: %q", buf.String())
	}
	if bytes.Count(bytes.TrimSpace(buf.Bytes()), []byte("\n")) != 0 {
		t.Fatalf("expected single line: %q", buf.String())
	}
	return code, m
}

func TestRunVersionAndErrors(t *testing.T) {
	code, m := runJSON(t, "version")
	if code != 0 || m["ok"] != true || m["data"].(map[string]any)["version"] != "dev" {
		t.Fatalf("%d %v", code, m)
	}
	cases := map[string][]string{
		codeBadArgs: {"nope"},
	}
	cases2 := [][]string{{}, {"docker"}, {"docker", "action", "start", "-rf"}, {"docker", "action", "kill", "web"},
		{"firewall", "allow", "99999"}, {"firewall", "allow", "22/tcp", "--from", "bad"}, {"swap", "create", "10"},
		{"swap", "swappiness", "101"}, {"service", "action", "start", "a;b"}, {"alerts", "set", "%%%"},
		{"push", "add", "token"}, {"alerts", "events", "--since", "x"}, {"docker", "logs", "web", "--tail", "0"}}
	for _, a := range cases2 {
		cases[codeBadArgs+"|"+join(a)] = a
	}
	for _, a := range cases {
		code, m := runJSON(t, a...)
		if code != 1 || m["ok"] != false || m["code"] != codeBadArgs || m["error"] == "" {
			t.Errorf("%v: %d %v", a, code, m)
		}
	}
}

func join(a []string) string {
	var b bytes.Buffer
	for _, s := range a {
		b.WriteString(s + " ")
	}
	return b.String()
}

func TestRunNotRoot(t *testing.T) {
	if isRoot() {
		t.Skip("running as root")
	}
	for _, a := range [][]string{{"swap", "swappiness", "10"}, {"firewall", "delete", "1"}, {"service", "action", "restart", "nginx"}} {
		code, m := runJSON(t, a...)
		if code != 1 || m["code"] != codeNotRoot {
			t.Errorf("%v: %v", a, m)
		}
	}
}

func TestRecoverPanic(t *testing.T) {
	old := lookPath
	lookPath = func(string) (string, error) { panic("boom") }
	defer func() { lookPath = old }()
	code, m := runJSON(t, "docker", "ps")
	if code != 1 || m["code"] != codeFailed {
		t.Fatalf("%v", m)
	}
}

func TestSendPush(t *testing.T) {
	var got []pushMessage
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &got)
		w.Write([]byte(`{"data":[{"status":"ok","id":"x"},{"status":"error","message":"gone","details":{"error":"DeviceNotRegistered"}}]}`))
	}))
	defer srv.Close()
	old := pushEndpoint
	pushEndpoint = srv.URL
	defer func() { pushEndpoint = old }()

	msgs := buildMessages([]string{"ExponentPushToken[a]", "ExponentPushToken[b]"}, "t", "b", "r1")
	sent, dead, err := sendPush(msgs)
	if err != nil || sent != 1 || !dead["ExponentPushToken[b]"] {
		t.Fatalf("%d %v %v", sent, dead, err)
	}
	if len(got) != 2 || got[0].Sound != "default" || got[0].Data.RuleID != "r1" || got[0].Data.ServerHostname == "" {
		t.Fatalf("%+v", got)
	}
}

func TestPushTokenHelpers(t *testing.T) {
	ts := addToken(addToken(nil, "a"), "a")
	if len(ts) != 1 {
		t.Fatal(ts)
	}
	if r := removeTokens([]string{"a", "b"}, map[string]bool{"a": true}); len(r) != 1 || r[0] != "b" {
		t.Fatal(r)
	}
	if !rePushToken.MatchString("ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]") || rePushToken.MatchString("ExponentPushToken[a b]") {
		t.Fatal("token regex")
	}
}
