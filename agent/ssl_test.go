package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeCert(t *testing.T, path string, cn string, dns []string, notAfter time.Time, selfSigned bool) {
	t.Helper()
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Test CA"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(1000 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: cn}, DNSNames: dns, NotBefore: notAfter.Add(-90 * 24 * time.Hour), NotAfter: notAfter}
	parent, signer := ca, caKey
	if selfSigned {
		parent, signer = leaf, key
	}
	der, err := x509.CreateCertificate(rand.Reader, leaf, parent, &key.PublicKey, signer)
	if err != nil {
		t.Fatal(err)
	}
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestScanCerts(t *testing.T) {
	dir := t.TempDir()
	old := sslRoots
	defer func() { sslRoots = old }()
	sslRoots.letsencrypt = filepath.Join(dir, "le")
	sslRoots.nginx = filepath.Join(dir, "nginx")
	sslRoots.apache = filepath.Join(dir, "apache")
	sslRoots.httpd = filepath.Join(dir, "none")
	sslRoots.caddy = []string{filepath.Join(dir, "caddy")}
	sslRoots.docker = false
	sslRoots.tlsPorts = nil

	now := time.Now()
	writeCert(t, filepath.Join(dir, "le", "a.com", "cert.pem"), "a.com", []string{"a.com", "www.a.com"}, now.Add(60*24*time.Hour), false)
	nginxCert := filepath.Join(dir, "certs", "b.pem")
	writeCert(t, nginxCert, "b.com", []string{"b.com"}, now.Add(9*24*time.Hour+time.Hour), false)
	snake := filepath.Join(dir, "certs", "snake.pem")
	writeCert(t, snake, "snakeoil", nil, now.Add(-24*time.Hour), true)
	_ = os.MkdirAll(filepath.Join(dir, "nginx", "sites"), 0o755)
	conf := "server {\n  ssl_certificate \"" + nginxCert + "\";\n  ssl_certificate_key /x.key;\n  ssl_certificate /etc/$ssl_server_name.pem;\n  ssl_certificate " + snake + ";\n}\n"
	_ = os.WriteFile(filepath.Join(dir, "nginx", "sites", "x.conf"), []byte(conf), 0o644)
	writeCert(t, filepath.Join(dir, "caddy", "acme", "c.org", "c.org.crt"), "c.org", []string{"c.org"}, now.Add(80*24*time.Hour), false)

	certs := scanCerts()
	if len(certs) != 3 {
		t.Fatalf("want 3 certs (self-signed skipped), got %d: %+v", len(certs), certs)
	}
	snap := summarizeSSL(certs, now)
	if snap.Domain != "b.com" || snap.Days < 9 || snap.Days >= 10 || snap.Count != 3 {
		t.Fatalf("bad summary: %+v", snap)
	}
	r := Rule{ID: "s", Metric: "ssl_days", Op: "<", Threshold: 14}
	res := evaluateRule(r, Snapshot{SSL: snap})
	if !res.Known || !res.Cond {
		t.Fatalf("rule should fire: %+v", res)
	}
	if msg := eventMessage(r, "firing", res, langRU); msg != "SSL-сертификат b.com истекает через 9 дней" {
		t.Fatalf("message: %q", msg)
	}
	if res := evaluateRule(r, Snapshot{}); res.Known {
		t.Fatal("no certificates must not be known")
	}
	if err := validateRules([]Rule{{ID: "default-ssl", Name: "x", Enabled: true, Metric: "ssl_days", Op: "<", Threshold: 14}}); err != nil {
		t.Fatal(err)
	}
}

func TestProbeServedAndHostRules(t *testing.T) {
	dir := t.TempDir()
	certPath := filepath.Join(dir, "c.pem")
	writeCert(t, certPath, "app.example.com", []string{"app.example.com"}, time.Now().Add(5*24*time.Hour), false)
	// Server key isn't kept by writeCert: make a fresh self-contained pair for the listener.
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(7), Subject: pkix.Name{CommonName: "app.example.com"}, DNSNames: []string{"app.example.com"},
		Issuer: pkix.Name{CommonName: "x"}, NotBefore: time.Now().Add(-85 * 24 * time.Hour), NotAfter: time.Now().Add(5 * 24 * time.Hour)}
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ca := &x509.Certificate{SerialNumber: big.NewInt(8), Subject: pkix.Name{CommonName: "Test CA"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(100 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca, &key.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { _ = c.(*tls.Conn).Handshake(); c.Close() }()
		}
	}()
	_, port, _ := net.SplitHostPort(ln.Addr().String())

	certs := probeServed([]string{"1", port}, []string{"app.example.com"}, 10)
	if len(certs) != 1 || certs[0].Subject.CommonName != "app.example.com" {
		t.Fatalf("probe: %+v", certs)
	}

	old := sslRoots
	defer func() { sslRoots = old }()
	sslRoots.letsencrypt, sslRoots.nginx, sslRoots.apache, sslRoots.httpd = dir+"/none", dir+"/none", dir+"/none", dir+"/none"
	sslRoots.caddy = nil
	sslRoots.docker = false
	sslRoots.tlsPorts = []string{port}
	got := scanCerts()
	if len(got) != 1 || got[0].Path != "served" {
		t.Fatalf("scan: %+v", got)
	}

	// An old file for the same name, not served any more, must not raise alerts; a
	// file for another name still does.
	sslRoots.caddy = []string{filepath.Join(dir, "store")}
	writeCert(t, filepath.Join(dir, "store", "old.crt"), "app.example.com", []string{"app.example.com"}, time.Now().Add(-24*time.Hour), false)
	writeCert(t, filepath.Join(dir, "store", "other.crt"), "other.example.com", []string{"other.example.com"}, time.Now().Add(24*time.Hour), false)
	got = scanCerts()
	if s := summarizeSSL(got, time.Now()); len(got) != 2 || s.Domain != "other.example.com" {
		t.Fatalf("replaced certificate: %+v", got)
	}

	m := reHostRule.FindAllStringSubmatch("Host(`a.example.com`) || HostSNI(`b.example.com`,`c.example.com`)", -1)
	var doms []string
	for _, x := range m {
		doms = append(doms, strings.Split(x[1], ",")...)
	}
	if u := uniqueDomains(append(doms, "localhost", "x.local", "A.example.com")); strings.Join(u, " ") != "a.example.com b.example.com c.example.com" {
		t.Fatalf("domains: %v", u)
	}
}

func TestShortLivedAndManyCerts(t *testing.T) {
	dir := t.TempDir()
	old := sslRoots
	defer func() { sslRoots = old }()
	none := filepath.Join(dir, "none")
	sslRoots.letsencrypt, sslRoots.nginx, sslRoots.apache, sslRoots.httpd = none, none, none, none
	sslRoots.docker, sslRoots.tlsPorts = false, nil
	sslRoots.caddy = []string{dir}
	mk := func(name string, before, after time.Duration) {
		key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		now := time.Now()
		ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "CA"}}
		leaf := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: name}, DNSNames: []string{name}, NotBefore: now.Add(before), NotAfter: now.Add(after)}
		der, err := x509.CreateCertificate(rand.Reader, leaf, ca, &key.PublicKey, key)
		if err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(filepath.Join(dir, name+".crt"), pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644)
	}
	mk("internal.example.com", -4*time.Hour, 8*time.Hour)
	mk("sixdays.example.com", -2*24*time.Hour, 4*24*time.Hour)
	if got := scanCerts(); len(got) != 0 {
		t.Fatalf("healthy short-lived certificates must be quiet: %+v", got)
	}
	mk("stuck.example.com", -5*24*time.Hour, 24*time.Hour)
	if got := scanCerts(); len(got) != 1 || got[0].Name != "stuck.example.com" {
		t.Fatalf("a missed renewal must show: %+v", got)
	}
	for i := 0; i < 63; i++ {
		_ = os.WriteFile(filepath.Join(dir, "x"+string(rune('a'+i%26))+string(rune('a'+i/26))+".crt"), []byte("x"), 0o644)
	}
	if got := certFilesIn(dir); len(got) != 66 {
		t.Fatalf("all certificates of a volume: %d", len(got))
	}
}
