package main

import (
	"os"
	"time"
)

// runWP: not on Windows. The service runs as SYSTEM, and WP-CLI would load the
// site's own PHP with those rights; there is no plain user to give it to here.
func runWP(string, time.Duration, string, ...string) (string, error) {
	return "", os.ErrNotExist
}
