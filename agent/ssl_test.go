package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writeCert(t *testing.T, path string, cn string, dns []string, notAfter time.Time, selfSigned bool) {
	t.Helper()
	caKey, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Test CA"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(1000 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: cn}, DNSNames: dns, NotBefore: time.Now().Add(-time.Hour), NotAfter: notAfter}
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
	if msg := eventMessage(r, "firing", res); msg != "SSL-сертификат b.com истекает через 9 дн." {
		t.Fatalf("message: %q", msg)
	}
	if res := evaluateRule(r, Snapshot{}); res.Known {
		t.Fatal("no certificates must not be known")
	}
	if err := validateRules([]Rule{{ID: "default-ssl", Name: "x", Enabled: true, Metric: "ssl_days", Op: "<", Threshold: 14}}); err != nil {
		t.Fatal(err)
	}
}
