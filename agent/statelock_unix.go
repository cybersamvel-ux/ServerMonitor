//go:build !windows

package main

import (
	"os"
	"syscall"
	"time"
)

// lockFile takes an exclusive flock, waiting up to 5 s; nil when it can't.
func lockFile(path string) *os.File {
	if err := ensureStateDir(); err != nil {
		return nil
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil
	}
	// Readable by others, anyone could hold the lock and stall the agent's writes.
	_ = f.Chmod(0o600)
	deadline := time.Now().Add(5 * time.Second)
	for {
		if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
			return f
		}
		if time.Now().After(deadline) {
			f.Close()
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func unlockFile(f *os.File) {
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	f.Close()
}
