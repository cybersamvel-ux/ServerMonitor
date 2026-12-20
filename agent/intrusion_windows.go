package main

import "time"

// Signs of a break-in are looked for on Linux and the BSDs only for now.
func intrusionTick(time.Time) []Event { return nil }

func cmdGuard(sub string, _ []string) (any, error) {
	if sub == "status" {
		return struct {
			On       bool  `json:"on"`
			Learned  bool  `json:"learned"`
			Findings []any `json:"findings"`
		}{false, false, []any{}}, nil
	}
	return nil, badArgs("%s", T("На Windows пока не поддерживается", "Not supported on Windows yet"))
}
