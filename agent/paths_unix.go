//go:build !windows

package main

import "os"

func isRoot() bool { return os.Geteuid() == 0 }

const rootWord = "root"
