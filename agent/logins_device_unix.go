//go:build !windows

package main

import (
	"bytes"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// parentSessionIP walks up the parents (sudo, the shell) to the first one that
// has SSH_CONNECTION. Only root reads other users' environ, and the agent runs
// this as root.
func parentSessionIP() string {
	pid := os.Getppid()
	for i := 0; i < 8 && pid > 1; i++ {
		if env, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", pid)); err == nil {
			for _, kv := range bytes.Split(env, []byte{0}) {
				if v, ok := strings.CutPrefix(string(kv), "SSH_CONNECTION="); ok {
					if ip := ipOfConnection(v); ip != "" {
						return ip
					}
				}
			}
		}
		st, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if err != nil {
			return ""
		}
		// pid (comm) state ppid …; comm may hold spaces and parens.
		s := string(st)
		f := strings.Fields(s[strings.LastIndexByte(s, ')')+1:])
		if len(f) < 2 {
			return ""
		}
		pid, _ = strconv.Atoi(f[1])
	}
	return ""
}
