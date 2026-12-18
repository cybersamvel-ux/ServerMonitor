//go:build !windows

package main

import (
	"os/exec"
	"syscall"
	"time"
)

// ownGroup makes a timeout kill the whole process tree: the command gets its own
// process group and the context's cancel kills the group, not just the direct
// child. WaitDelay stops Wait from hanging on a grandchild that keeps the output
// pipe open (service scripts, wp-cli under runuser, apt helpers).
func ownGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 3 * time.Second
}
