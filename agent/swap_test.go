package main

import (
	"reflect"
	"testing"
)

func TestParseSwapon(t *testing.T) {
	out := "/swapfile file 2147483648 1048576 -2\n/dev/sda2 partition 1073741824 0 -3\n/mnt/my\\x20swap file 536870912 0 -4\n"
	got := parseSwapon(out)
	want := []swapDevice{
		{"/swapfile", "file", 2147483648, 1048576},
		{"/dev/sda2", "partition", 1073741824, 0},
		{"/mnt/my swap", "file", 536870912, 0},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v", got)
	}
	if got := parseSwapon(""); got == nil || len(got) != 0 {
		t.Fatalf("empty: %+v", got)
	}
}

func TestParseProcSwaps(t *testing.T) {
	c := "Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/swapfile                               file\t\t2097148\t\t1024\t\t-2\n"
	got := parseProcSwaps(c)
	if len(got) != 1 || got[0].Size != 2097148*1024 || got[0].Used != 1024*1024 || got[0].Type != "file" {
		t.Fatalf("%+v", got)
	}
}

func TestFstab(t *testing.T) {
	base := "UUID=abc / ext4 defaults 0 1\n# /swapfile none swap sw 0 0\n"
	added := fstabAddSwap(base, "/swapfile")
	if added != base+"/swapfile none swap sw 0 0\n" {
		t.Fatalf("add: %q", added)
	}
	if again := fstabAddSwap(added, "/swapfile"); again != added {
		t.Fatal("add must be idempotent")
	}
	if removed := fstabRemove(added, "/swapfile"); removed != base {
		t.Fatalf("remove: %q", removed)
	}
	if got := fstabAddSwap("UUID=abc / ext4 defaults 0 1", "/swapfile"); got != "UUID=abc / ext4 defaults 0 1\n/swapfile none swap sw 0 0\n" {
		t.Fatalf("no trailing newline: %q", got)
	}
}
