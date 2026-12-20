//go:build !windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// A read catching up on weeks of journal learns those addresses quietly: only a
// login that just happened is news. (0.5.2 pinged about every old one.)
func TestOldJournalLoginsAreNotNews(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	dir := t.TempDir()
	old := now.Add(-20 * 24 * time.Hour).Unix()
	fresh := now.Add(-time.Minute).Unix()
	lines := fmt.Sprintf("%d.000001 h sshd[1]: Accepted password for root from 198.51.100.1 port 1 ssh2\n"+
		"%d.000002 h sshd[2]: Accepted password for root from 198.51.100.2 port 1 ssh2\n"+
		"%d.000003 h sshd[3]: Accepted password for root from 203.0.113.9 port 1 ssh2\n", old, old+60, fresh)
	data := filepath.Join(dir, "out.txt")
	os.WriteFile(data, []byte(lines), 0o600)
	bin := filepath.Join(dir, "journalctl")
	os.WriteFile(bin, []byte("#!/bin/sh\ncat "+data+"\n"), 0o755)

	r := Rule{ID: "l", Name: "x", Enabled: true, Metric: "login_new"}
	// Learned a while ago, last read stopped weeks back (the timeout case).
	st := loginState{Known: map[string]int64{}, Updated: now.Add(-time.Minute).Unix(),
		Since: now.Add(-21 * 24 * time.Hour).UnixMicro()}
	ev, err := stepLogins(&st, r, now, bin)
	if err != nil {
		t.Fatal(err)
	}
	if len(ev) != 1 || ev[0].Subject != "root@203.0.113.9" {
		t.Fatalf("want only the fresh login, got %+v", ev)
	}
	if _, ok := st.Known["198.51.100.1"]; !ok {
		t.Fatalf("old address not learned: %+v", st.Known)
	}
}
