package main

// TLS certificate expiry for the "ssl_days" alert: certbot's live certs,
// files referenced by nginx / Apache configs, and Caddy's store. The scan
// is cached for an hour; the value is the days left on the soonest one.

import (
	"bufio"
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type sslCert struct {
	Path     string
	Name     string // first DNS name, else CN
	NotAfter time.Time
}

type sslSnap struct {
	Days   float64 // days left on the soonest-expiring certificate
	Domain string
	Count  int
}

var (
	sslMu     sync.Mutex
	sslCached *sslSnap
	sslAt     time.Time
)

const sslCacheFor = time.Hour

// Overridable in tests.
var sslRoots = struct {
	letsencrypt, nginx, apache, httpd string
	caddy                             []string
}{
	letsencrypt: "/etc/letsencrypt/live",
	nginx:       "/etc/nginx",
	apache:      "/etc/apache2",
	httpd:       "/etc/httpd",
	caddy: []string{
		"/var/lib/caddy/.local/share/caddy/certificates",
		"/root/.local/share/caddy/certificates",
	},
}

// freshSSL returns the cached scan, rescanning once an hour. nil = no certificates.
func freshSSL(now time.Time) *sslSnap {
	sslMu.Lock()
	defer sslMu.Unlock()
	if !sslAt.IsZero() && now.Sub(sslAt) < sslCacheFor {
		return sslCached
	}
	sslAt = now
	sslCached = summarizeSSL(scanCerts(), now)
	return sslCached
}

func summarizeSSL(certs []sslCert, now time.Time) *sslSnap {
	if len(certs) == 0 {
		return nil
	}
	sort.Slice(certs, func(i, j int) bool { return certs[i].NotAfter.Before(certs[j].NotAfter) })
	c := certs[0]
	days := c.NotAfter.Sub(now).Hours() / 24
	return &sslSnap{Days: float64(int(days*10)) / 10, Domain: c.Name, Count: len(certs)}
}

func scanCerts() []sslCert {
	paths := map[string]bool{}
	if m, _ := filepath.Glob(filepath.Join(sslRoots.letsencrypt, "*", "cert.pem")); m != nil {
		for _, p := range m {
			paths[p] = true
		}
	}
	for _, p := range configCertPaths(sslRoots.nginx, "ssl_certificate") {
		paths[p] = true
	}
	for _, root := range []string{sslRoots.apache, sslRoots.httpd} {
		for _, p := range configCertPaths(root, "sslcertificatefile") {
			paths[p] = true
		}
	}
	for _, root := range sslRoots.caddy {
		_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
			if err == nil && !d.IsDir() && strings.HasSuffix(p, ".crt") {
				paths[p] = true
			}
			return nil
		})
	}

	seen := map[string]bool{}
	var out []sslCert
	for p := range paths {
		c, ok := readCert(p)
		if !ok || c.Subject.String() == c.Issuer.String() { // skip self-signed
			continue
		}
		key := string(c.Raw)
		if seen[key] {
			continue
		}
		seen[key] = true
		name := c.Subject.CommonName
		if len(c.DNSNames) > 0 {
			name = c.DNSNames[0]
		}
		out = append(out, sslCert{Path: p, Name: name, NotAfter: c.NotAfter})
	}
	return out
}

// configCertPaths finds "<directive> /path" lines in config files under root.
func configCertPaths(root, directive string) []string {
	var out []string
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, err := d.Info(); err != nil || info.Size() > 1<<20 {
			return nil
		}
		f, err := os.Open(p)
		if err != nil {
			return nil
		}
		defer f.Close()
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			fields := strings.Fields(sc.Text())
			if len(fields) < 2 || strings.ToLower(fields[0]) != directive {
				continue
			}
			v := strings.Trim(fields[1], `";'`)
			if v != "" && !strings.Contains(v, "$") && filepath.IsAbs(v) {
				out = append(out, v)
			}
		}
		return nil
	})
	return out
}

// readCert parses the first certificate in a PEM file (the leaf in fullchain.pem).
func readCert(path string) (*x509.Certificate, bool) {
	data, err := os.ReadFile(path)
	if err != nil || len(data) > 1<<20 {
		return nil, false
	}
	for {
		var block *pem.Block
		block, data = pem.Decode(data)
		if block == nil {
			return nil, false
		}
		if block.Type == "CERTIFICATE" {
			c, err := x509.ParseCertificate(block.Bytes)
			return c, err == nil
		}
	}
}
