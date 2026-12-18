//go:build windows

package main

import "os"

// Windows: the agent runs as one service; no cross-process lock.
func lockFile(string) *os.File { return nil }

func unlockFile(f *os.File) { f.Close() }
