package main

// The app says "this login is me": right after it connects it runs
// `smagent logins mine`, and the agent finds the address of that SSH session.
// A login from a new address waits a little for that word before it becomes an
// alert, so the phone moving between mobile networks is no news, while a login
// the app didn't make (another computer, someone else) is told as before.

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	// How long a login from a new address waits for the app to say it's itself.
	loginWaitSec = 90
	// How long a device's word is kept.
	loginDeviceKeepSec = 24 * 3600
)

func loginDevicesPath() string { return filepath.Join(stateDir, "login-devices.json") }

func loadLoginDevices() map[string]int64 {
	m := map[string]int64{}
	if b, err := os.ReadFile(loginDevicesPath()); err == nil {
		_ = json.Unmarshal(b, &m)
	}
	return m
}

// sessionIP is the client address of the SSH session this command runs in:
// SSH_CONNECTION of this process or, under sudo (which drops it), of a parent.
func sessionIP() string {
	if ip := ipOfConnection(os.Getenv("SSH_CONNECTION")); ip != "" {
		return ip
	}
	return parentSessionIP()
}

func ipOfConnection(v string) string {
	f := strings.Fields(v)
	if len(f) < 1 {
		return ""
	}
	if p := net.ParseIP(f[0]); p != nil {
		return p.String()
	}
	return ""
}

// markMine notes the address of this session as the user's own device.
func markMine(now time.Time) (string, error) {
	ip := sessionIP()
	if ip == "" {
		return "", nil
	}
	m := loadLoginDevices()
	for k, t := range m {
		if now.Unix()-t > loginDeviceKeepSec {
			delete(m, k)
		}
	}
	m[ip] = now.Unix()
	if err := ensureStateDir(); err != nil {
		return "", err
	}
	return ip, writeJSONAtomic(loginDevicesPath(), m, 0o600)
}

// pendingLogin is a login from a new address still waiting for the app's word.
type pendingLogin struct {
	TS     int64  `json:"ts"` // µs
	User   string `json:"user"`
	IP     string `json:"ip"`
	Method string `json:"method"`
	Key    string `json:"key,omitempty"`
	Seen   int64  `json:"seen"` // unix s, when the agent read it
}

func (p pendingLogin) login() sshLogin {
	return sshLogin{TS: p.TS, User: p.User, IP: p.IP, Method: p.Method, Key: p.Key}
}
