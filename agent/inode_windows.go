//go:build windows

package main

import "os"

// Windows only runs the tests; rotation is detected by size there.
func fileInode(os.FileInfo) uint64 { return 0 }
