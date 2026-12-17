//go:build windows

package main

import (
	"os"
	"path/filepath"

	"golang.org/x/sys/windows"
)

// Everything lives under %ProgramData%\smagent; the installer locks the
// folder down to Administrators and SYSTEM.
func init() {
	base := os.Getenv("ProgramData")
	if base == "" {
		base = `C:\ProgramData`
	}
	base = filepath.Join(base, "smagent")
	configDir = filepath.Join(base, "config")
	stateDir = filepath.Join(base, "state")
	agentBin = filepath.Join(base, "smagent.exe")
}

// "root" on Windows: an elevated administrator token (OpenSSH gives
// administrators an elevated session).
func isRoot() bool { return windows.GetCurrentProcessToken().IsElevated() }

const rootWord = "admin"
