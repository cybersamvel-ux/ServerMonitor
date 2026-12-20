package main

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func testServiceAccount(t *testing.T) *serviceAccount {
	t.Helper()
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKCS8PrivateKey(k)
	p := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	raw, _ := json.Marshal(map[string]string{
		"type": "service_account", "project_id": "demo-proj",
		"client_email": "sm@demo-proj.iam.gserviceaccount.com", "private_key": string(p),
	})
	sa, err := parseServiceAccount(raw)
	if err != nil {
		t.Fatal(err)
	}
	return sa
}

func TestPushTokenFormats(t *testing.T) {
	ok := []string{"ExponentPushToken[abc_-1]", "fcm:" + strings.Repeat("a1:_-", 30), "apns:" + strings.Repeat("0aF9", 16)}
	bad := []string{"fcm:short", "fcm:has space " + strings.Repeat("a", 30), "token", "apns:abcd", "apns:" + strings.Repeat("zz", 32)}
	for _, s := range ok {
		if !rePushToken.MatchString(s) {
			t.Errorf("want valid: %s", s)
		}
	}
	for _, s := range bad {
		if rePushToken.MatchString(s) {
			t.Errorf("want invalid: %s", s)
		}
	}
}

func TestParseServiceAccountRejects(t *testing.T) {
	if _, err := parseServiceAccount([]byte(`{"type":"user"}`)); err == nil {
		t.Fatal("non service account accepted")
	}
	if _, err := parseServiceAccount([]byte(`{"type":"service_account","project_id":"p","client_email":"e","private_key":"nope"}`)); err == nil {
		t.Fatal("bad key accepted")
	}
}

func TestFCMDirectSend(t *testing.T) {
	sa := testServiceAccount(t)
	var got []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/token":
			_ = r.ParseForm()
			parts := strings.Split(r.Form.Get("assertion"), ".")
			if len(parts) != 3 || r.Form.Get("grant_type") == "" {
				w.WriteHeader(400)
				return
			}
			_, _ = io.WriteString(w, `{"access_token":"tok123","expires_in":3600}`)
		case strings.HasPrefix(r.URL.Path, "/v1/projects/demo-proj/"):
			if r.Header.Get("Authorization") != "Bearer tok123" {
				w.WriteHeader(401)
				return
			}
			var m map[string]any
			_ = json.NewDecoder(r.Body).Decode(&m)
			got = append(got, m)
			msg := m["message"].(map[string]any)
			if msg["token"] == "gone"+strings.Repeat("x", 20) {
				w.WriteHeader(404)
				_, _ = io.WriteString(w, `{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}`)
				return
			}
			_, _ = io.WriteString(w, `{"name":"projects/demo-proj/messages/1"}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	oldTok, oldSend := fcmTokenURL, fcmSendURL
	fcmTokenURL, fcmSendURL = srv.URL+"/token", srv.URL+"/v1/projects/%s/messages:send"
	fcmAuth.email = ""
	defer func() { fcmTokenURL, fcmSendURL = oldTok, oldSend }()

	live := "fcm:live" + strings.Repeat("x", 20)
	gone := "fcm:gone" + strings.Repeat("x", 20)
	msgs := []pushMessage{
		{To: live, Title: "t", Body: "b", Sound: "default", CategoryID: "alert", Data: pushData{ServerHostname: "h", RuleID: "r"}},
		{To: gone, Title: "t", Body: "b"},
	}
	sent, dead, err := sendFCMDirect(sa, msgs)
	if err != nil || sent != 1 || !dead[gone] || dead[live] {
		t.Fatalf("sent=%d dead=%v err=%v", sent, dead, err)
	}
	aps := got[0]["message"].(map[string]any)["apns"].(map[string]any)["payload"].(map[string]any)["aps"].(map[string]any)
	if aps["category"] != "alert" || aps["sound"] != "default" {
		t.Fatalf("aps = %v", aps)
	}
	if got[0]["message"].(map[string]any)["token"] != "live"+strings.Repeat("x", 20) {
		t.Fatal("fcm: prefix not stripped")
	}
}

func TestRelaySend(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer s3cret-s3cret-123" {
			w.WriteHeader(401)
			return
		}
		var in struct {
			Messages []pushMessage `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		_ = json.NewEncoder(w).Encode(map[string]any{"sent": len(in.Messages) - 1, "dead": []string{in.Messages[1].To}})
	}))
	defer srv.Close()
	sent, dead, err := sendRelay(&relayCfg{URL: srv.URL, Secret: "s3cret-s3cret-123"}, []pushMessage{{To: "fcm:a"}, {To: "fcm:b"}})
	if err != nil || sent != 1 || !dead["fcm:b"] {
		t.Fatalf("sent=%d dead=%v err=%v", sent, dead, err)
	}
}

// An iPhone's raw token goes to the relay, never to Expo or Firebase.
func TestAPNsTokenRouting(t *testing.T) {
	old := configDir
	configDir = t.TempDir()
	defer func() { configDir = old }()
	var got []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Messages []pushMessage `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		for _, m := range in.Messages {
			got = append(got, m.To)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"sent": len(in.Messages), "dead": []string{}})
	}))
	defer srv.Close()
	tok := "apns:" + strings.Repeat("ab", 32)
	if err := saveTransport(transportFile{Relay: &relayCfg{URL: srv.URL, Secret: "s"}}); err != nil {
		t.Fatal(err)
	}
	if sent, _, err := sendPush([]pushMessage{{To: tok}}); err != nil || sent != 1 || len(got) != 1 || got[0] != tok {
		t.Fatalf("sent=%d got=%v err=%v", sent, got, err)
	}
	// Only a Firebase key: an error that says what to do, and the token stays.
	if err := saveTransport(transportFile{FCM: testServiceAccount(t)}); err != nil {
		t.Fatal(err)
	}
	if sent, dead, err := sendPush([]pushMessage{{To: tok}}); err == nil || sent != 0 || len(dead) != 0 {
		t.Fatalf("sent=%d dead=%v err=%v", sent, dead, err)
	}
}
