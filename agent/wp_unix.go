//go:build !windows

package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

// wpOwner: whom WP-CLI runs as for a site. Never root: WP-CLI loads the site's own
// PHP (wp-config.php, wp-settings.php, drop-ins, mu-plugins, even with
// --skip-plugins), and whoever can write those files would run code as root.
// The owner of wp-content or of the site folder; when root owns both, nobody, with
// the group of wp-config.php so a 0640 config is still readable.
func wpOwner(path string) (uid, gid uint32, ok bool) {
	owner := func(p string) (uint32, uint32, bool) {
		fi, err := os.Stat(p)
		if err != nil {
			return 0, 0, false
		}
		st, isUnix := fi.Sys().(*syscall.Stat_t)
		if !isUnix {
			return 0, 0, false
		}
		return st.Uid, st.Gid, true
	}
	for _, p := range []string{filepath.Join(path, "wp-content"), path} {
		if u, g, found := owner(p); found && u != 0 {
			return u, g, true
		}
	}
	nb, err := user.Lookup("nobody")
	if err != nil {
		return 0, 0, false
	}
	u, err1 := strconv.ParseUint(nb.Uid, 10, 32)
	g, err2 := strconv.ParseUint(nb.Gid, 10, 32)
	if err1 != nil || err2 != nil || u == 0 {
		return 0, 0, false
	}
	gid = uint32(g)
	for _, cfg := range []string{filepath.Join(path, "wp-config.php"), filepath.Join(filepath.Dir(path), "wp-config.php")} {
		if _, cg, found := owner(cfg); found {
			if cg != 0 {
				gid = cg
			}
			break
		}
	}
	return uint32(u), gid, true
}

// runWP runs php wp … as that user, with its own fresh home and nothing of root's.
func runWP(path string, timeout time.Duration, php string, args ...string) (string, error) {
	uid, gid, ok := wpOwner(path)
	if !ok {
		return "", fmt.Errorf("no user to run WP-CLI as")
	}
	home, err := os.MkdirTemp("", "smagent-wp-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(home)
	if err := os.Chown(home, int(uid), int(gid)); err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, php, args...)
	ownGroup(cmd)
	cmd.SysProcAttr.Credential = &syscall.Credential{Uid: uid, Gid: gid, Groups: []uint32{}}
	cmd.Dir = home
	cmd.Env = []string{
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME=" + home, "WP_CLI_CACHE_DIR=" + filepath.Join(home, "cache"),
		"WP_CLI_DISABLE_AUTO_CHECK_UPDATE=1", "LC_ALL=C", "LANG=C",
	}
	var out bytes.Buffer
	cmd.Stdout = &out
	err = cmd.Run()
	if ctx.Err() == context.DeadlineExceeded {
		err = fmt.Errorf("WP-CLI timed out")
	}
	return out.String(), err
}
