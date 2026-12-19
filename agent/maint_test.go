package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestParseMdstat(t *testing.T) {
	s := `Personalities : [raid1]
md0 : active raid1 sdb1[1] sda1[0]
      1046528 blocks super 1.2 [2/2] [UU]

md1 : active raid1 sda2[0]
      975628288 blocks super 1.2 [2/1] [U_]
      bitmap: 4/8 pages [16KB], 65536KB chunk

unused devices: <none>
`
	arrays, deg := parseMdstat(s)
	if strings.Join(arrays, ",") != "md0,md1" || strings.Join(deg, ",") != "md1" {
		t.Fatalf("arrays %v degraded %v", arrays, deg)
	}
}

func TestSmart(t *testing.T) {
	if smartVerdict("SMART overall-health self-assessment test result: PASSED") != "ok" ||
		smartVerdict("SMART overall-health self-assessment test result: FAILED!") != "bad" ||
		smartVerdict("SMART support is: Unavailable") != "" {
		t.Fatal("verdict")
	}
	got := smartDevices("/dev/sda -d scsi # /dev/sda, SCSI device\n/dev/nvme0 -d nvme # /dev/nvme0, NVMe device\n")
	if strings.Join(got, ",") != "/dev/sda,/dev/nvme0" {
		t.Fatal(got)
	}
}

func TestDiskDaysLeft(t *testing.T) {
	const gb = 1 << 30
	var pts []diskPoint
	for h := 0; h <= 72; h++ { // +1 GB a day, 3 days, 100 GB disk, 50 used at the end
		pts = append(pts, diskPoint{TS: int64(h * 3600), Used: uint64(47*gb + h*gb/24), Total: 100 * gb})
	}
	d := diskDaysLeft(pts)
	if d < 49 || d > 51 {
		t.Fatalf("days %v", d)
	}
	if diskDaysLeft(pts[:10]) != -1 {
		t.Fatal("under a day of data must be unknown")
	}
	flat := []diskPoint{{0, 50 * gb, 100 * gb}, {86400 * 2, 50 * gb, 100 * gb}}
	if diskDaysLeft(flat) != -1 {
		t.Fatal("flat disk must be unknown")
	}
}

func TestBackups(t *testing.T) {
	dir := t.TempDir()
	stateDir = filepath.Join(dir, "state")
	repo := filepath.Join(dir, "repo")
	os.MkdirAll(repo, 0o755)
	old := time.Now().Add(-50 * time.Hour)
	os.WriteFile(filepath.Join(repo, "a"), []byte("x"), 0o644)
	os.Chtimes(filepath.Join(repo, "a"), old, old)
	os.Chtimes(repo, old, old)
	rules := []Rule{
		{ID: "b1", Name: "Repo", Enabled: true, Metric: "backup_age", Target: "file:" + repo, Threshold: 26},
		{ID: "b2", Name: "Gone", Enabled: true, Metric: "backup_age", Target: "file:/nope/x", Threshold: 26},
	}
	snap := Snapshot{Backups: backupsSnapshot(rules)}
	r := evaluateRule(rules[0], snap)
	if !r.Cond || r.Value < 49 {
		t.Fatalf("old backup: %+v", r)
	}
	if m := eventMessage(rules[0], "firing", r, langRU); !strings.Contains(m, "не делался 50 ч") {
		t.Fatal(m)
	}
	r2 := evaluateRule(rules[1], snap)
	if !r2.Cond || !strings.Contains(eventMessage(rules[1], "firing", r2, langRU), "не найдено") {
		t.Fatalf("missing: %+v", r2)
	}
	os.WriteFile(filepath.Join(repo, "b"), []byte("x"), 0o644)
	snap = Snapshot{Backups: backupsSnapshot(rules)}
	if evaluateRule(rules[0], snap).Cond {
		t.Fatal("fresh backup still firing")
	}
	if validBackupTarget("file:relative") || validBackupTarget("unit:bad name") || !validBackupTarget("unit:restic-backup.service") {
		t.Fatal("target validation")
	}
}

// A folder is as fresh as its newest real copy: not its own date, not an empty file.
func TestBackupFolderAge(t *testing.T) {
	dir := t.TempDir()
	if n, err := newestMtime(dir); err != nil || n != 0 {
		t.Fatalf("empty folder: %d %v", n, err)
	}
	put := func(name, body string, age time.Duration) int64 {
		p := filepath.Join(dir, name)
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		at := time.Now().Add(-age)
		_ = os.Chtimes(p, at, at)
		return at.Unix()
	}
	old := put("a.gz", "x", 72*time.Hour)
	put("failed.gz", "", time.Minute)
	if n, _ := newestMtime(dir); n != old {
		t.Fatalf("want the old copy, got %d seconds ago", time.Now().Unix()-n)
	}
	deep := put("db/b.gz", "x", time.Hour)
	if n, _ := newestMtime(dir); n != deep {
		t.Fatal("a copy in a subfolder was missed")
	}
	// rsnapshot: the files are old, the folder of the copy is new.
	put("daily.0/host/etc/passwd", "x", 900*time.Hour)
	at := time.Now().Add(-10 * time.Minute)
	_ = os.Chtimes(filepath.Join(dir, "daily.0"), at, at)
	if n, _ := newestMtime(dir); n != at.Unix() {
		t.Fatal("the date of a folder copy was missed")
	}
}
