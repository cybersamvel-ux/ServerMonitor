package main

// TLS certificate expiry for the "ssl_days" alert: certbot's live certs,
// files referenced by nginx / Apache configs, and Caddy's store. The scan
// is cached for an hour; the value is the days left on the soonest one.

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

type sslCert struct {
	Path     string
	Name     string // first DNS name, else CN
	NotAfter time.Time
	cert     *x509.Certificate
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
	tlsPorts                          []string // probed on 127.0.0.1
	docker                            bool
}{
	tlsPorts:    []string{"443", "8443"},
	docker:      true,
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

	var domains []string
	if sslRoots.docker {
		files, doms := dockerCertSources()
		for _, p := range files {
			paths[p] = true
		}
		domains = append(domains, doms...)
	}
	domains = append(domains, configDomains(sslRoots.nginx, "server_name")...)

	seen := map[string]bool{}
	var out []sslCert
	add := func(c *x509.Certificate, path string) {
		if c.Subject.String() == c.Issuer.String() || c.IsCA { // self-signed, CA bundles
			return
		}
		// Certificates that live for days (Caddy's internal ones: 12 hours, Let's Encrypt
		// shortlived: 6 days) are always below the threshold: only a missed renewal counts.
		if life := c.NotAfter.Sub(c.NotBefore); life < 15*24*time.Hour && time.Until(c.NotAfter) > life/4 {
			return
		}
		key := string(c.Raw)
		if seen[key] {
			return
		}
		seen[key] = true
		domains = append(domains, c.DNSNames...)
		name := c.Subject.CommonName
		if len(c.DNSNames) > 0 {
			name = c.DNSNames[0]
		}
		out = append(out, sslCert{Path: path, Name: name, NotAfter: c.NotAfter, cert: c})
	}
	for p := range paths {
		if c, ok := readCert(p); ok {
			add(c, p)
		}
	}
	// What the server actually serves: certificates kept inside containers
	// (Traefik, nginx-proxy, Nginx Proxy Manager…) show up here.
	served := probeServed(sslRoots.tlsPorts, uniqueDomains(domains), maxProbes)
	for _, c := range served {
		add(c, "served")
	}
	kept := out[:0]
	for _, c := range out {
		if !replacedBy(c.cert, served) {
			kept = append(kept, c)
		}
	}
	return kept
}

const (
	maxProbes    = 260
	maxCertFiles = 300 // per container volume
	probeBudget  = 40 * time.Second
)

// replacedBy: an old file nobody answers with any more, while the sites already
// have newer certificates for all of its names.
func replacedBy(c *x509.Certificate, served []*x509.Certificate) bool {
	names := 0
	for _, s := range served {
		if s.Equal(c) {
			return false
		}
	}
	for _, d := range c.DNSNames {
		if strings.HasPrefix(d, "*.") {
			continue
		}
		names++
		ok := false
		for _, s := range served {
			if s.NotAfter.After(c.NotAfter) && s.VerifyHostname(d) == nil {
				ok = true
				break
			}
		}
		if !ok {
			return false
		}
	}
	return names > 0
}

var reDomain = regexp.MustCompile(`^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$`)

func uniqueDomains(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, d := range in {
		d = strings.ToLower(strings.Trim(d, " \t\"'`;,"))
		if !reDomain.MatchString(d) || seen[d] || strings.HasPrefix(d, "localhost") ||
			strings.HasSuffix(d, ".local") || strings.HasSuffix(d, ".internal") {
			continue
		}
		seen[d] = true
		out = append(out, d)
	}
	sort.Strings(out)
	if len(out) > 250 {
		out = out[:250]
	}
	return out
}

// probeServed connects to local TLS ports (without SNI, then per domain)
// and returns the distinct leaf certificates; at most max handshakes.
func probeServed(ports, domains []string, max int) []*x509.Certificate {
	var out []*x509.Certificate
	seen := map[string]bool{}
	n := 0
	end := time.Now().Add(probeBudget)
	for _, port := range ports {
		addr := net.JoinHostPort("127.0.0.1", port)
		// A closed port: skip it without spending handshakes.
		if c, err := net.DialTimeout("tcp", addr, 2*time.Second); err != nil {
			continue
		} else {
			c.Close()
		}
		for _, d := range append([]string{""}, domains...) {
			if n >= max || time.Now().After(end) {
				return out
			}
			n++
			dialer := &net.Dialer{Timeout: 4 * time.Second}
			conn, err := tls.DialWithDialer(dialer, "tcp", addr, &tls.Config{ServerName: d, InsecureSkipVerify: true}) //nolint:gosec // reading the certificate only
			if err != nil {
				continue
			}
			certs := conn.ConnectionState().PeerCertificates
			conn.Close()
			if len(certs) == 0 || seen[string(certs[0].Raw)] {
				continue
			}
			seen[string(certs[0].Raw)] = true
			out = append(out, certs[0])
		}
	}
	return out
}

var reHostRule = regexp.MustCompile("Host(?:SNI)?\\(([^)]*)\\)")

// dockerCertSources: certificate files in running containers' volumes and
// domains from their labels (Traefik Host rules) and env (VIRTUAL_HOST…).
func dockerCertSources() (files, domains []string) {
	if !hasCmd("docker") {
		return nil, nil
	}
	ids, _, err := runCmd("docker", "ps", "-q")
	if err != nil || strings.TrimSpace(ids) == "" {
		return nil, nil
	}
	idList := strings.Fields(ids)
	if len(idList) > 60 {
		idList = idList[:60]
	}
	format := `{{range .Mounts}}M {{.Source}}{{"\n"}}{{end}}{{range $k, $v := .Config.Labels}}L {{$v}}{{"\n"}}{{end}}{{range .Config.Env}}E {{.}}{{"\n"}}{{end}}`
	out, _, err := runCmd("docker", append([]string{"inspect", "--format", format}, idList...)...)
	if err != nil {
		return nil, nil
	}
	for _, line := range strings.Split(out, "\n") {
		switch {
		case strings.HasPrefix(line, "M "):
			files = append(files, certFilesIn(strings.TrimPrefix(line, "M "))...)
		case strings.HasPrefix(line, "L "):
			for _, m := range reHostRule.FindAllStringSubmatch(line, -1) {
				for _, d := range strings.Split(m[1], ",") {
					domains = append(domains, d)
				}
			}
		case strings.HasPrefix(line, "E "):
			kv := strings.SplitN(strings.TrimPrefix(line, "E "), "=", 2)
			if len(kv) == 2 && (kv[0] == "VIRTUAL_HOST" || kv[0] == "LETSENCRYPT_HOST") {
				domains = append(domains, strings.Split(kv[1], ",")...)
			}
		}
	}
	return files, domains
}

// certFilesIn finds likely site certificates in a mounted directory.
func certFilesIn(root string) []string {
	for _, skip := range []string{"/proc", "/sys", "/dev", "/run", "/var/run", "/usr", "/etc/ssl", "/etc/pki", "/etc/ca-certificates"} {
		if root == skip || strings.HasPrefix(root, skip+"/") {
			return nil
		}
	}
	if root == "/" {
		return nil
	}
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		return nil
	}
	var out []string
	base := strings.Count(root, string(os.PathSeparator))
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if strings.Count(p, string(os.PathSeparator))-base >= 7 || d.Name() == "archive" {
				return filepath.SkipDir
			}
			return nil
		}
		n := d.Name()
		if (n == "cert.pem" || n == "fullchain.pem" || strings.HasSuffix(n, ".crt") || strings.HasSuffix(n, ".cer")) &&
			!strings.HasPrefix(n, "ca.") {
			out = append(out, p)
		}
		if len(out) >= maxCertFiles {
			return filepath.SkipAll
		}
		return nil
	})
	return out
}

// configDomains collects the arguments of a directive (server_name) under root.
func configDomains(root, directive string) []string {
	var out []string
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		f, err := openRegular(p)
		if err != nil {
			return nil
		}
		defer f.Close()
		sc := bufio.NewScanner(io.LimitReader(f, maxReadFile))
		for sc.Scan() {
			fields := strings.Fields(strings.TrimSuffix(strings.TrimSpace(sc.Text()), ";"))
			if len(fields) > 1 && fields[0] == directive {
				out = append(out, fields[1:]...)
			}
		}
		return nil
	})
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
		f, err := openRegular(p)
		if err != nil {
			return nil
		}
		defer f.Close()
		sc := bufio.NewScanner(io.LimitReader(f, maxReadFile))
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
	f, err := openRegular(path)
	if err != nil {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(f, maxReadFile+1))
	f.Close()
	if err != nil || len(data) > maxReadFile {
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

const maxReadFile = 1 << 20

// openRegular opens a plain file only. Folders mounted into containers are the
// containers' to fill: a link there to /dev/zero, a pipe or a huge file would
// otherwise hang the agent or eat its memory. Non-blocking, so a pipe can't stall
// the open itself; what was opened is checked, not what the name pointed at before.
func openRegular(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || st.Size() > maxReadFile {
		f.Close()
		return nil, os.ErrInvalid
	}
	return f, nil
}
