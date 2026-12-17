//go:build linux || freebsd

package main

import "syscall"

// diskUsage returns total and used bytes of the filesystem at path (like df).
func diskUsage(path string) (total, used uint64, err error) {
	var st syscall.Statfs_t
	if err = syscall.Statfs(path, &st); err != nil {
		return 0, 0, err
	}
	bs := uint64(st.Bsize)
	total = uint64(st.Blocks) * bs
	used = (uint64(st.Blocks) - uint64(st.Bfree)) * bs
	return total, used, nil
}

// diskAvailable returns bytes available to unprivileged users at path.
func diskAvailable(path string) (uint64, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, err
	}
	return uint64(st.Bavail) * uint64(st.Bsize), nil
}

// inodeUsage returns total and used inodes of the filesystem at path (like df -i).
func inodeUsage(path string) (total, used uint64, err error) {
	var st syscall.Statfs_t
	if err = syscall.Statfs(path, &st); err != nil {
		return 0, 0, err
	}
	return uint64(st.Files), uint64(st.Files) - uint64(st.Ffree), nil
}
