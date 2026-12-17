//go:build !linux && !freebsd && !windows

package main

import "errors"

var errUnsupportedOS = errors.New(T("эта ОС не поддерживается", "this OS is not supported"))

func readCPUSample() (cpuSample, int, error)       { return cpuSample{}, 0, errUnsupportedOS }
func readMemory() (mem, swap usagePair, err error) { return mem, swap, errUnsupportedOS }
func readLoad() [3]float64                         { return [3]float64{} }
func readUptime() float64                          { return 0 }
func cpuModel() string                             { return "" }
func kernelRelease() string                        { return "" }
func platformName() string                         { return "" }
func rootPath() string                             { return "/" }
func diskUsage(string) (uint64, uint64, error)     { return 0, 0, errUnsupportedOS }
func diskAvailable(string) (uint64, error)         { return 0, errUnsupportedOS }
func inodeUsage(string) (uint64, uint64, error)    { return 0, 0, errUnsupportedOS }
