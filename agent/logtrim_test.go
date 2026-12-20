package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTrimLogKeepsTheEndInWholeLines(t *testing.T) {
	p := filepath.Join(t.TempDir(), "smagent.log")
	var b strings.Builder
	for i := 0; i < 2000; i++ {
		b.WriteString("2026-12-21T00:00:00Z smagent: строка номер такая-то\n")
	}
	b.WriteString("последняя\n")
	os.WriteFile(p, []byte(b.String()), 0o600)
	if err := trimLog(p, 10_000, 2_000); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(p)
	if len(got) > 2_000 || !strings.HasSuffix(string(got), "последняя\n") || !strings.HasPrefix(string(got), "2026-") {
		t.Fatalf("%d bytes: %.80q", len(got), got)
	}
	// Small ones stay as they are.
	before, _ := os.ReadFile(p)
	trimLog(p, 10_000, 2_000)
	if after, _ := os.ReadFile(p); string(after) != string(before) {
		t.Fatal("small log changed")
	}
}

func TestSameLogLineOnlyOncePerWhile(t *testing.T) {
	r, w, _ := os.Pipe()
	old := os.Stderr
	os.Stderr = w
	for i := 0; i < 5; i++ {
		logf("канал %s: HTTP 500, повторю", "ntfy-test")
	}
	os.Stderr = old
	w.Close()
	out := make([]byte, 4096)
	n, _ := r.Read(out)
	if c := strings.Count(string(out[:n]), "HTTP 500"); c != 1 {
		t.Fatalf("written %d times: %s", c, out[:n])
	}
}
