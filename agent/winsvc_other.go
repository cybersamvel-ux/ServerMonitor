//go:build !windows

package main

func runWindowsService() error {
	return newErr(codeNotSupported, "%s", T("Только для Windows", "Windows only"))
}
