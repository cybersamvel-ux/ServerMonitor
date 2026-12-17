package main

import (
	"os"
	"testing"
)

// The tests describe Linux behaviour; they also run on developer machines.
func TestMain(m *testing.M) {
	hostOS = "linux"
	os.Exit(m.Run())
}
