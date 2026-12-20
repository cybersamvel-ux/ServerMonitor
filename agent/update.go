package main

// Agent self-update from GitHub releases, optionally on a schedule.
//
// Every release carries SHA256SUMS signed with the project's ed25519 key
// (SHA256SUMS.sig, made in CI). An update is installed only when the
// signature checks out against the key built into this binary and the
// download matches its checksum, so neither a tampered release page nor a
// man in the middle can push a binary here.

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// releaseSigningKey is the public half of the key that signs SHA256SUMS.
const releaseSigningKey = "cGjqh+DVM72AQ43Xy/b8wubWOuUC0ANXpCeBLV6yodE="

// goarm is set at build time for 32-bit ARM ("6" or "7").
var goarm = "7"

var (
	releaseRepo  = "cybersamvel-ux/servermetric"
	githubAPI    = "https://api.github.com"
	githubDL     = "https://github.com"
	updateClient = &http.Client{Timeout: 5 * time.Minute}
)

// assetName: the release file for this system, e.g. smagent-linux-arm64, smagent-windows-amd64.exe.
func assetName() string {
	arch := runtime.GOARCH
	if arch == "arm" {
		arch = "armv" + goarm
	}
	n := "smagent-" + runtime.GOOS + "-" + arch
	if runtime.GOOS == "windows" {
		n += ".exe"
	}
	return n
}

// verifySums checks the signature of SHA256SUMS and returns name → sha256.
func verifySums(sums, sig []byte) (map[string]string, error) {
	pub, _ := base64.StdEncoding.DecodeString(releaseSigningKey)
	if len(pub) != ed25519.PublicKeySize || len(sig) != ed25519.SignatureSize || !ed25519.Verify(pub, sums, sig) {
		return nil, errors.New(T("подпись релиза не прошла проверку", "release signature check failed"))
	}
	out := map[string]string{}
	for _, line := range strings.Split(string(sums), "\n") {
		f := strings.Fields(line)
		if len(f) == 2 {
			out[strings.TrimPrefix(f[1], "*")] = strings.ToLower(f[0])
		}
	}
	return out, nil
}

func httpGet(url string, limit int64) ([]byte, error) {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "smagent/"+version)
	resp, err := updateClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s: HTTP %d", url, resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, fmt.Errorf("%s: too large", url)
	}
	return b, nil
}

// latestTag: the newest published agent release ("agent-v0.3.2").
func latestTag() (string, error) {
	b, err := httpGet(githubAPI+"/repos/"+releaseRepo+"/releases?per_page=30", 4<<20)
	if err != nil {
		return "", err
	}
	var rel []struct {
		Tag        string `json:"tag_name"`
		Draft      bool   `json:"draft"`
		Prerelease bool   `json:"prerelease"`
	}
	if err := json.Unmarshal(b, &rel); err != nil {
		return "", err
	}
	best := ""
	for _, r := range rel {
		if r.Draft || r.Prerelease || !strings.HasPrefix(r.Tag, "agent-v") {
			continue
		}
		if best == "" || versionLess(strings.TrimPrefix(best, "agent-v"), strings.TrimPrefix(r.Tag, "agent-v")) {
			best = r.Tag
		}
	}
	if best == "" {
		return "", errors.New(T("релизы агента не найдены", "no agent releases found"))
	}
	return best, nil
}

// versionLess compares dotted numeric versions; "dev" is newest.
func versionLess(a, b string) bool {
	if a == "dev" {
		return false
	}
	if b == "dev" {
		return true
	}
	pa, pb := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(pa) || i < len(pb); i++ {
		var x, y int
		if i < len(pa) {
			fmt.Sscanf(pa[i], "%d", &x)
		}
		if i < len(pb) {
			fmt.Sscanf(pb[i], "%d", &y)
		}
		if x != y {
			return x < y
		}
	}
	return false
}

type updateCheck struct {
	Current string `json:"current"`
	Latest  string `json:"latest"`
	Newer   bool   `json:"newer"`
	Asset   string `json:"asset"`
}

func checkUpdate() (*updateCheck, error) {
	tag, err := latestTag()
	if err != nil {
		return nil, err
	}
	latest := strings.TrimPrefix(tag, "agent-v")
	return &updateCheck{Current: version, Latest: latest, Newer: versionLess(version, latest), Asset: assetName()}, nil
}

// downloadVerified fetches the signed checksums and this system's binary.
func downloadVerified(tag string) ([]byte, error) {
	base := githubDL + "/" + releaseRepo + "/releases/download/" + tag + "/"
	sums, err := httpGet(base+"SHA256SUMS", 1<<20)
	if err != nil {
		return nil, err
	}
	sig, err := httpGet(base+"SHA256SUMS.sig", 4096)
	if err != nil {
		return nil, fmt.Errorf(T("нет подписи релиза: %v", "release signature missing: %v"), err)
	}
	want, err := verifySums(sums, sig)
	if err != nil {
		return nil, err
	}
	name := assetName()
	if want[name] == "" {
		return nil, fmt.Errorf(T("в релизе нет сборки %s", "the release has no %s build"), name)
	}
	bin, err := httpGet(base+name, 200<<20)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(bin)
	if hex.EncodeToString(sum[:]) != want[name] {
		return nil, errors.New(T("контрольная сумма не совпала", "checksum mismatch"))
	}
	return bin, nil
}

// installBinary swaps the running binary for the new one after checking it
// starts and reports the expected version. The old one stays as .prev.
func installBinary(bin []byte, wantVersion string) error {
	dir := filepath.Dir(agentBin)
	tmp, err := os.CreateTemp(dir, ".smagent-new-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(bin); err != nil {
		tmp.Close()
		return err
	}
	tmp.Close()
	if runtime.GOOS == "windows" {
		// Windows runs only .exe files.
		exe := tmpName + ".exe"
		if err := os.Rename(tmpName, exe); err != nil {
			return err
		}
		tmpName = exe
		defer os.Remove(exe)
	}
	if err := os.Chmod(tmpName, 0o755); err != nil {
		return err
	}
	out, _, err := runCmdTimeout(30*time.Second, tmpName, "version")
	if err != nil || !strings.Contains(out, `"version":"`+wantVersion+`"`) {
		return fmt.Errorf(T("новая версия не запускается: %s", "the new version doesn't start: %s"), truncate(out, 200))
	}
	prev := agentBin + ".prev"
	_ = os.Remove(prev)
	// Renaming a running binary is allowed everywhere, Windows included.
	noteSelfUpdate() // the guard is not to raise the alarm about this
	if err := os.Rename(agentBin, prev); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.Rename(tmpName, agentBin); err != nil {
		_ = os.Rename(prev, agentBin)
		return err
	}
	return nil
}

// restartService asks the service manager to restart the daemon (CLI path).
func restartService() {
	switch detectPlatform().Init {
	case "systemd":
		_, _, _ = runCmdTimeout(30*time.Second, "systemctl", "restart", "smagent")
	case "openrc":
		_, _, _ = runCmdTimeout(30*time.Second, "rc-service", "smagent", "restart")
	case "bsdrc":
		_, _, _ = runCmdTimeout(30*time.Second, "service", "smagent", "restart")
	case "windows":
		_, _, _ = runPowerShell(time.Minute, "Restart-Service -Name smagent -Force -ErrorAction SilentlyContinue")
	}
}

// ---------- schedule ----------

type autoUpdateCfg struct {
	Enabled bool `json:"enabled"`
}

type autoUpdateState struct {
	LastCheck int64  `json:"lastCheck"`
	LastError string `json:"lastError,omitempty"`
	// Set before the daemon restarts into a new version; the new daemon reports it.
	UpdatedFrom string `json:"updatedFrom,omitempty"`
	UpdatedTo   string `json:"updatedTo,omitempty"`
	UpdatedAt   int64  `json:"updatedAt,omitempty"`
}

func autoUpdatePath() string      { return filepath.Join(configDir, "autoupdate.json") }
func autoUpdateStatePath() string { return filepath.Join(stateDir, "autoupdate.json") }

func loadAutoUpdate() autoUpdateCfg {
	var c autoUpdateCfg
	if b, err := os.ReadFile(autoUpdatePath()); err == nil {
		_ = json.Unmarshal(b, &c)
	}
	return c
}

func loadAutoUpdateState() autoUpdateState {
	var s autoUpdateState
	if b, err := os.ReadFile(autoUpdateStatePath()); err == nil {
		_ = json.Unmarshal(b, &s)
	}
	return s
}

// autoUpdateInterval: checks once a day; each server gets its own offset so
// a fleet doesn't update all at once.
const autoUpdateInterval = 24 * time.Hour

func autoUpdateOffset() time.Duration {
	h := fnv.New32a()
	host, _ := os.Hostname()
	h.Write([]byte(host))
	return time.Duration(h.Sum32()%uint32(6*60)) * time.Minute
}

// errRestartForUpdate makes the daemon exit so the service manager starts the new binary.
var errRestartForUpdate = errors.New("restart for update")

// autoUpdateTick: called by the daemon every minute.
func autoUpdateTick(now time.Time) error {
	if !loadAutoUpdate().Enabled || version == "dev" {
		return nil
	}
	st := loadAutoUpdateState()
	if now.Sub(time.UnixMilli(st.LastCheck)) < autoUpdateInterval+autoUpdateOffset() {
		return nil
	}
	st.LastCheck, st.LastError = now.UnixMilli(), ""
	defer func() { _ = writeJSONAtomic(autoUpdateStatePath(), st, 0o644) }()
	c, err := checkUpdate()
	if err != nil {
		st.LastError = err.Error()
		return nil
	}
	if !c.Newer {
		return nil
	}
	bin, err := downloadVerified("agent-v" + c.Latest)
	if err == nil {
		err = installBinary(bin, c.Latest)
	}
	if err != nil {
		st.LastError = err.Error()
		logf("автообновление до %s: %v", c.Latest, err)
		return nil
	}
	st.UpdatedFrom, st.UpdatedTo, st.UpdatedAt = version, c.Latest, now.UnixMilli()
	logf("агент обновлён до %s, перезапуск", c.Latest)
	return errRestartForUpdate
}

// announceUpdate: the first daemon of a new version tells the phones.
func announceUpdate() {
	st := loadAutoUpdateState()
	if st.UpdatedTo == "" || st.UpdatedTo != version {
		return
	}
	from := st.UpdatedFrom
	st.UpdatedFrom, st.UpdatedTo = "", ""
	_ = writeJSONAtomic(autoUpdateStatePath(), st, 0o644)
	f, err := loadPush()
	if err != nil || f.MuteUntil > time.Now().Unix() {
		return
	}
	host, _ := os.Hostname()
	text := func(lg lang) (string, string) {
		return TL(lg, "агент обновлён", "agent updated"), TL(lg, "Версия ", "Version ") + from + " → " + version
	}
	queueChannels(activeChannels(), channelMsg{Host: host, State: "info", RuleID: "agent-update", TS: nowMs(), Server: f.serverName(host)}, channelText(text, f.serverName(host)), time.Now())
	if len(f.Tokens) == 0 {
		return
	}
	msgs := buildMessagesL(f.Tokens, f.lang, text, "agent-update")
	for i := range msgs {
		msgs[i].Sound = ""
		msgs[i].InterruptionLevel = "passive"
	}
	f.address(msgs, host, "⬆️", "")
	_, dead, _ := sendPush(msgs)
	pruneDeadTokens(dead)
}

// ---------- commands ----------

// cmdUpdate: `update check`, `update apply`, `update verify <sums> <sig>` (CI).
func cmdUpdate(sub string, args []string) (any, error) {
	switch sub {
	case "check":
		c, err := checkUpdate()
		if err != nil {
			return nil, failed(T("Не удалось проверить обновления: %v", "Failed to check for updates: %v"), err)
		}
		return c, nil
	case "apply":
		if err := requireRoot(); err != nil {
			return nil, err
		}
		c, err := checkUpdate()
		if err != nil {
			return nil, failed(T("Не удалось проверить обновления: %v", "Failed to check for updates: %v"), err)
		}
		if !c.Newer {
			return map[string]any{"from": version, "to": version, "updated": false}, nil
		}
		bin, err := downloadVerified("agent-v" + c.Latest)
		if err != nil {
			return nil, failed(T("Обновление отменено: %v", "Update cancelled: %v"), err)
		}
		if err := installBinary(bin, c.Latest); err != nil {
			return nil, failed(T("Не удалось установить обновление: %v", "Failed to install the update: %v"), err)
		}
		restartService()
		return map[string]any{"from": version, "to": c.Latest, "updated": true}, nil
	case "verify":
		if len(args) != 2 {
			return nil, badArgs("%s", usageText("smagent update verify <SHA256SUMS> <SHA256SUMS.sig>"))
		}
		sums, err1 := os.ReadFile(args[0])
		sig, err2 := os.ReadFile(args[1])
		if err := errors.Join(err1, err2); err != nil {
			return nil, failed("%v", err)
		}
		m, err := verifySums(sums, sig)
		if err != nil {
			return nil, failed("%v", err)
		}
		return map[string]int{"files": len(m)}, nil
	}
	return nil, badArgs("%s", usageText("smagent update <check|apply>"))
}

// cmdAutoUpdate: `autoupdate on|off|status`.
func cmdAutoUpdate(sub string) (any, error) {
	switch sub {
	case "on", "off":
		if err := requireRoot(); err != nil {
			return nil, err
		}
		if err := ensureConfigDir(); err != nil {
			return nil, failed("%v", err)
		}
		if err := writeJSONAtomic(autoUpdatePath(), autoUpdateCfg{Enabled: sub == "on"}, 0o600); err != nil {
			return nil, failed(T("Не удалось записать %s: %v", "Failed to write %s: %v"), autoUpdatePath(), err)
		}
		fallthrough
	case "status":
		st := loadAutoUpdateState()
		return map[string]any{
			"enabled":   loadAutoUpdate().Enabled,
			"lastCheck": st.LastCheck,
			"lastError": st.LastError,
			"updatedAt": st.UpdatedAt,
		}, nil
	}
	return nil, badArgs("%s", usageText("smagent autoupdate <on|off|status>"))
}

// sumsFor is used by tests: SHA256SUMS content for files.
func sumsFor(files map[string][]byte) []byte {
	var b bytes.Buffer
	for n, c := range files {
		s := sha256.Sum256(c)
		fmt.Fprintf(&b, "%s  %s\n", hex.EncodeToString(s[:]), n)
	}
	return b.Bytes()
}
