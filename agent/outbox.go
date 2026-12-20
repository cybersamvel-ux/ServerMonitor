package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"time"
)

// Alert pushes that couldn't be sent at all (no network, push service down) wait
// here and are retried by the daemon: 30 s, 1 min, 2 min, then every 5 min, for up
// to 30 minutes. A later alert is not held up by them.
type outboxFile struct {
	Msgs     []pushMessage `json:"msgs"`
	First    int64         `json:"first"` // unix sec of the first failure
	Next     int64         `json:"next"`  // unix sec of the next try
	Attempts int           `json:"attempts"`
}

const outboxMaxAge = 30 * 60

func outboxPath() string { return filepath.Join(stateDir, "push-outbox.json") }

func loadOutbox() outboxFile {
	var o outboxFile
	if b, err := os.ReadFile(outboxPath()); err == nil {
		_ = json.Unmarshal(b, &o)
	}
	return o
}

func saveOutbox(o outboxFile) {
	if len(o.Msgs) == 0 {
		_ = os.Remove(outboxPath())
		return
	}
	if err := ensureStateDir(); err == nil {
		if err := writeJSONAtomic(outboxPath(), o, 0o600); err != nil {
			logf("запись %s: %v", outboxPath(), err)
		}
	}
}

func outboxDelay(attempts int) int64 {
	switch attempts {
	case 0, 1:
		return 30
	case 2:
		return 60
	case 3:
		return 120
	default:
		return 300
	}
}

// queuePush keeps messages none of which went out.
func queuePush(msgs []pushMessage, now time.Time) {
	if len(msgs) == 0 {
		return
	}
	o := loadOutbox()
	if len(o.Msgs) == 0 {
		o.First = now.Unix()
	}
	o.Msgs = append(o.Msgs, msgs...)
	if len(o.Msgs) > 200 {
		o.Msgs = o.Msgs[len(o.Msgs)-200:]
	}
	o.Attempts = 1
	o.Next = now.Unix() + outboxDelay(o.Attempts)
	saveOutbox(o)
}

// retryOutbox sends the waiting messages when their time has come.
func retryOutbox(now time.Time) {
	o := loadOutbox()
	if len(o.Msgs) == 0 || now.Unix() < o.Next {
		return
	}
	if now.Unix()-o.First > outboxMaxAge {
		logf("push: %d сообщений не отправлены за 30 минут, отброшены", len(o.Msgs))
		saveOutbox(outboxFile{})
		return
	}
	failed, dead := sendEach(o.Msgs)
	pruneDeadTokens(dead)
	if len(failed) == 0 {
		saveOutbox(outboxFile{})
		return
	}
	o.Msgs = failed
	o.Attempts++
	o.Next = now.Unix() + outboxDelay(o.Attempts)
	saveOutbox(o)
}
