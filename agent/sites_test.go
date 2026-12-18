package main

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCheckSite(t *testing.T) {
	siteRetryDelay = 10 * time.Millisecond
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/fail":
			w.WriteHeader(502)
		case "/redirect":
			http.Redirect(w, r, "/", http.StatusFound)
		default:
			_, _ = w.Write([]byte("<h1>Hello World</h1>"))
		}
	}))
	defer srv.Close()

	if r := checkSite(Site{URL: srv.URL + "/"}); !r.OK || r.Status != 200 {
		t.Fatalf("ok site: %+v", r)
	}
	if r := checkSite(Site{URL: srv.URL + "/redirect", Keyword: "hello world"}); !r.OK {
		t.Fatalf("redirect + keyword (case-insensitive): %+v", r)
	}
	if r := checkSite(Site{URL: srv.URL + "/", Keyword: "Goodbye"}); r.OK || r.Error != "на странице нет «Goodbye»" {
		t.Fatalf("keyword missing: %+v", r)
	}
	if r := checkSite(Site{URL: srv.URL + "/fail"}); r.OK || r.Error != "HTTP 502" {
		t.Fatalf("502: %+v", r)
	}
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	addr := ln.Addr().String()
	ln.Close()
	if r := checkSite(Site{URL: "http://" + addr + "/"}); r.OK || r.Error != "соединение отклонено" {
		t.Fatalf("refused: %+v", r)
	}
}

func TestSiteStateAndRule(t *testing.T) {
	a := mergeResult(siteResult{}, false, siteResult{OK: true, Ms: 120, CheckedAt: 1000})
	b := mergeResult(a, true, siteResult{OK: true, Ms: 80, CheckedAt: 2000})
	c := mergeResult(b, true, siteResult{OK: false, CheckedAt: 3000, Error: "HTTP 500"})
	if b.Since != 1000 || c.Since != 3000 || len(c.History) != 3 || c.History[2] != -1 {
		t.Fatalf("merge: %+v", c)
	}

	if err := validateSites([]Site{{ID: "a", URL: "ftp://x"}}); err == nil {
		t.Fatal("ftp must be rejected")
	}
	if err := validateSites([]Site{{ID: "a", URL: "https://example.com/x"}, {ID: "a", URL: "https://b.com"}}); err == nil {
		t.Fatal("duplicate id")
	}
	if n := siteName(Site{URL: "https://example.com/shop/"}); n != "example.com/shop" {
		t.Fatalf("name %q", n)
	}

	r := Rule{ID: "s", Name: "Сайт не отвечает", Enabled: true, Metric: "site_down", Target: AnyContainer, ForSeconds: 0}
	if err := validateRules([]Rule{r}); err != nil {
		t.Fatal(err)
	}
	tr := NewTracker()
	snap := Snapshot{Sites: map[string]siteResult{"example.com": {OK: false, Error: "HTTP 502"}, "ok.com": {OK: true}}}
	ev := stepRule(tr, r, snap, 1000)
	if len(ev) != 1 || ev[0].Message != "Сайт example.com отвечает ошибкой: HTTP 502" || ev[0].Subject != "example.com" {
		t.Fatalf("firing: %+v", ev)
	}
	snap.Sites["example.com"] = siteResult{OK: true}
	ev = stepRule(tr, r, snap, 2000)
	if len(ev) != 1 || ev[0].State != "resolved" || ev[0].Message != "Сайт example.com снова работает" {
		t.Fatalf("resolved: %+v", ev)
	}
}
