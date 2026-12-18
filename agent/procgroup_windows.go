//go:build windows

package main

import (
	"os/exec"
	"time"
)

// ownGroup: on Windows only the pipe wait is bounded (see procgroup_unix.go).
func ownGroup(cmd *exec.Cmd) {
	cmd.WaitDelay = 3 * time.Second
}
