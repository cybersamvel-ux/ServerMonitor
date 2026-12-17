package main

// Language of user-facing texts. The CLI answers in the language of
// SMAGENT_LANG (the app sets SMAGENT_LANG=en when its UI is English);
// the daemon writes alert texts in both languages and picks a push
// language per phone token (push.json "lang").

import (
	"os"
	"strings"
)

type lang string

const (
	langRU lang = "ru"
	langEN lang = "en"
)

var cliLang = langFromEnv()

func langFromEnv() lang {
	return parseLang(os.Getenv("SMAGENT_LANG"))
}

// parseLang: "en…" is English, anything else Russian.
func parseLang(s string) lang {
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(s)), "en") {
		return langEN
	}
	return langRU
}

// T picks the text for the CLI language.
func T(ru, en string) string { return TL(cliLang, ru, en) }

// TL picks the text for an explicit language.
func TL(l lang, ru, en string) string {
	if l == langEN {
		return en
	}
	return ru
}
