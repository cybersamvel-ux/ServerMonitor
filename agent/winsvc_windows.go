//go:build windows

package main

import (
	"os"
	"time"

	"golang.org/x/sys/windows/svc"
)

// smagent winservice: the daemon under the Windows service manager. The
// service is set to restart on failure, so a non-zero exit (self-update,
// crash) brings it back with the current binary.
type winHandler struct{}

func (winHandler) Execute(_ []string, req <-chan svc.ChangeRequest, st chan<- svc.Status) (bool, uint32) {
	st <- svc.Status{State: svc.StartPending}
	done := make(chan error, 1)
	go func() { done <- runDaemon() }()
	st <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case err := <-done:
			if err != nil {
				logf("демон остановлен: %v", err)
				return true, 1
			}
			return false, 0
		case c := <-req:
			switch c.Cmd {
			case svc.Interrogate:
				st <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				st <- svc.Status{State: svc.StopPending, WaitHint: 20000}
				// Time to say it is stopping, or removed.
				stopFromService(c.Cmd == svc.Shutdown)
				select {
				case <-done:
				case <-time.After(20 * time.Second):
				}
				return false, 0
			}
		}
	}
}

func runWindowsService() error {
	if in, err := svc.IsWindowsService(); err == nil && !in {
		// Started by hand: run in the foreground.
		return runDaemon()
	}
	if err := svc.Run("smagent", winHandler{}); err != nil {
		return failed("%v", err)
	}
	os.Exit(0)
	return nil
}
