//go:build windows

package main

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// MIB_IF_ROW2 from netioapi.h (not in the x/sys version this module pins).
type mibIfRow2 struct {
	InterfaceLuid               uint64
	InterfaceIndex              uint32
	InterfaceGuid               windows.GUID
	Alias                       [257]uint16
	Description                 [257]uint16
	PhysicalAddressLength       uint32
	PhysicalAddress             [32]uint8
	PermanentPhysicalAddress    [32]uint8
	Mtu                         uint32
	Type                        uint32
	TunnelType                  uint32
	MediaType                   uint32
	PhysicalMediumType          uint32
	AccessType                  uint32
	DirectionType               uint32
	InterfaceAndOperStatusFlags uint8
	OperStatus                  uint32
	AdminStatus                 uint32
	MediaConnectState           uint32
	NetworkGuid                 windows.GUID
	ConnectionType              uint32
	TransmitLinkSpeed           uint64
	ReceiveLinkSpeed            uint64
	InOctets                    uint64
	InUcastPkts                 uint64
	InNUcastPkts                uint64
	InDiscards                  uint64
	InErrors                    uint64
	InUnknownProtos             uint64
	InUcastOctets               uint64
	InMulticastOctets           uint64
	InBroadcastOctets           uint64
	OutOctets                   uint64
	OutUcastPkts                uint64
	OutNUcastPkts               uint64
	OutDiscards                 uint64
	OutErrors                   uint64
	OutUcastOctets              uint64
	OutMulticastOctets          uint64
	OutBroadcastOctets          uint64
	OutQLen                     uint64
}

type mibIfTable2 struct {
	NumEntries uint32
	Table      [1]mibIfRow2
}

var (
	iphlpapi         = windows.NewLazySystemDLL("iphlpapi.dll")
	procGetIfTable2  = iphlpapi.NewProc("GetIfTable2")
	procFreeMibTable = iphlpapi.NewProc("FreeMibTable")
)

const (
	ifTypeLoopback    = 24
	ifOperStatusUp    = 1
	hardwareInterface = 1 // bit 0 of InterfaceAndOperStatusFlags
)

// netCountersNative: bytes per connected interface (by its alias, "Ethernet").
func netCountersNative() (map[string]ifaceCounters, error) {
	var t *mibIfTable2
	if r, _, _ := procGetIfTable2.Call(uintptr(unsafe.Pointer(&t))); r != 0 {
		return nil, syscall.Errno(r)
	}
	defer procFreeMibTable.Call(uintptr(unsafe.Pointer(t)))
	rows := unsafe.Slice(&t.Table[0], t.NumEntries)
	res := map[string]ifaceCounters{}
	for _, r := range rows {
		if r.OperStatus != ifOperStatusUp || r.Type == ifTypeLoopback || r.InterfaceAndOperStatusFlags&hardwareInterface == 0 {
			continue
		}
		res[windows.UTF16ToString(r.Alias[:])] = ifaceCounters{Rx: r.InOctets, Tx: r.OutOctets}
	}
	return res, nil
}
