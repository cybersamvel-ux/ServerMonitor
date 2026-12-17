// Command signsums signs a release's SHA256SUMS with the project's ed25519
// key (base64 seed in SMAGENT_SIGNING_KEY) and writes <file>.sig.
package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"fmt"
	"os"
	"strings"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: signsums <SHA256SUMS>")
		os.Exit(2)
	}
	seed, err := base64.StdEncoding.DecodeString(strings.TrimSpace(os.Getenv("SMAGENT_SIGNING_KEY")))
	if err != nil || len(seed) != ed25519.SeedSize {
		fmt.Fprintln(os.Stderr, "SMAGENT_SIGNING_KEY: base64 ed25519 seed expected")
		os.Exit(1)
	}
	data, err := os.ReadFile(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	key := ed25519.NewKeyFromSeed(seed)
	if err := os.WriteFile(os.Args[1]+".sig", ed25519.Sign(key, data), 0o644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Println("signed with", base64.StdEncoding.EncodeToString(key.Public().(ed25519.PublicKey)))
}
