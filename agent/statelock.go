package main

import (
	"os"
	"path/filepath"
	"sync"
)

// The daemon and CLI calls from the app both read-modify-write push.json and
// events.json: without a lock one of them can drop what the other just wrote
// (a freshly added push token). The lock is a file in the state directory,
// held around each read-modify-write; nested calls in one process reuse it.
var stateLock struct {
	sync.Mutex
	depth int
	file  *os.File
}

func stateLockPath() string { return filepath.Join(stateDir, ".state.lock") }

func withStateLock[T any](fn func() (T, error)) (T, error) {
	stateLock.Lock()
	if stateLock.depth == 0 {
		// No lock (no rights to the state dir): carry on unlocked, as before.
		stateLock.file = lockFile(stateLockPath())
	}
	stateLock.depth++
	stateLock.Unlock()
	defer func() {
		stateLock.Lock()
		stateLock.depth--
		if stateLock.depth == 0 && stateLock.file != nil {
			unlockFile(stateLock.file)
			stateLock.file = nil
		}
		stateLock.Unlock()
	}()
	return fn()
}
