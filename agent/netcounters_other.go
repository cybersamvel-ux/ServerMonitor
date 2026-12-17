//go:build !windows

package main

import "runtime"

func netCountersNative() (map[string]ifaceCounters, error) {
	if runtime.GOOS == "freebsd" {
		out, stderr, err := runCmd("netstat", "-ibn")
		if err != nil {
			return nil, cmdFailed("netstat -ibn", stderr, err)
		}
		return parseNetstatIbn(out), nil
	}
	return nil, newErr(codeNotSupported, "%s", T("Счётчики трафика недоступны на этой ОС", "Traffic counters aren't available on this OS"))
}
