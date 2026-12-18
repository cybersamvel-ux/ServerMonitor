package main

import (
	"testing"
	"time"
)

func TestOutboxQueueAndExpire(t *testing.T) {
	old := stateDir
	stateDir = t.TempDir()
	defer func() { stateDir = old }()

	now := time.Unix(1_000_000, 0)
	queuePush([]pushMessage{{To: "ExponentPushToken[x]", Title: "a"}}, now)
	o := loadOutbox()
	if len(o.Msgs) != 1 || o.Next != now.Unix()+30 {
		t.Fatalf("queued: %+v", o)
	}
	// Not due yet: nothing changes.
	retryOutbox(now.Add(10 * time.Second))
	if len(loadOutbox().Msgs) != 1 {
		t.Fatal("retried too early")
	}
	// Too old: dropped without sending.
	retryOutbox(now.Add(31 * time.Minute))
	if len(loadOutbox().Msgs) != 0 {
		t.Fatal("old messages kept")
	}
}
