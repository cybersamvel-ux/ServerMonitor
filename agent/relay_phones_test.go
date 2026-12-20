package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Two people with different accounts have the same server in their apps.
func TestRelayPerPhone(t *testing.T) {
	oldDir := configDir
	configDir = t.TempDir()
	oldWaits := pushRetryWaits
	pushRetryWaits = pushRetryWaits[:1]
	defer func() { configDir, pushRetryWaits = oldDir, oldWaits }()

	got := map[string][]string{} // secret → tokens
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secret := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		var in struct {
			Messages []pushMessage `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		for _, m := range in.Messages {
			got[secret] = append(got[secret], m.To)
		}
		if secret == "revoked" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"sent": len(in.Messages), "dead": []string{}})
	}))
	defer srv.Close()

	tok := func(c string) string { return "apns:" + strings.Repeat(c, 64) }
	anna, boris, old := tok("a"), tok("b"), tok("c")
	if err := saveTokens([]string{anna, boris, old}); err != nil {
		t.Fatal(err)
	}
	if err := saveTransport(transportFile{
		Relay:  &relayCfg{URL: srv.URL, Secret: "shared"},
		Phones: map[string]relayCfg{anna: {srv.URL, "anna"}, boris: {srv.URL, "revoked"}},
	}); err != nil {
		t.Fatal(err)
	}
	msgs := []pushMessage{{To: anna}, {To: boris}, {To: old}}
	failed, dead := sendEach(msgs)
	if len(dead) != 0 || len(failed) != 1 || failed[0].To != boris {
		t.Fatalf("failed %v dead %v", failed, dead)
	}
	if len(got["anna"]) != 1 || got["anna"][0] != anna || len(got["shared"]) != 1 || got["shared"][0] != old {
		t.Fatalf("%v", got)
	}
	// All at once, as a test push does it.
	if sent, _, err := sendPush(msgs); sent != 2 || err == nil {
		t.Fatalf("sent %d err %v", sent, err)
	}

	// A removed phone takes its relay with it.
	if err := saveTokens([]string{boris}); err != nil {
		t.Fatal(err)
	}
	if f, _ := loadTransport(); len(f.Phones) != 1 || f.Phones[boris].Secret != "revoked" || f.Relay == nil {
		t.Fatalf("%+v", f)
	}
}
