//go:build !linux

package main

import "errors"

var errNotLinux = errors.New(T("поддерживается только Linux", "only Linux is supported"))

func diskUsage(path string) (total, used uint64, err error) { return 0, 0, errNotLinux }

func diskAvailable(path string) (uint64, error) { return 0, errNotLinux }

func inodeUsage(path string) (total, used uint64, err error) { return 0, 0, errNotLinux }
