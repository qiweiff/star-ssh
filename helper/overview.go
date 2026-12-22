package main

import (
	"fmt"
	"os"
	"runtime"
	"strings"
)

// One snapshot per invocation. The desktop keeps the previous counters.
type overviewSample struct {
	Uptime   float64          `json:"uptime"`
	CPU      overviewCPU      `json:"cpu"`
	Load     LoadInfo         `json:"load"`
	Memory   overviewMemory   `json:"memory"`
	Networks []overviewNet    `json:"networks"`
	Disks    []overviewDisk   `json:"disks"`
	Details  *overviewDetails `json:"details,omitempty"`
}

type overviewCPU struct {
	Count  int    `json:"count"`
	Total  uint64 `json:"total"`
	Idle   uint64 `json:"idle"`
	User   uint64 `json:"user"`
	System uint64 `json:"system"`
	Wait   uint64 `json:"wait"`
}

type overviewMemory struct {
	Total     uint64 `json:"total"`
	Available uint64 `json:"available"`
	Free      uint64 `json:"free"`
	Cache     uint64 `json:"cache"`
	SwapTotal uint64 `json:"swapTotal"`
	SwapFree  uint64 `json:"swapFree"`
}

type overviewNet struct {
	Name    string `json:"name"`
	RxBytes uint64 `json:"rxBytes"`
	TxBytes uint64 `json:"txBytes"`
}

type overviewDisk struct {
	Name       string `json:"name"`
	ReadBytes  uint64 `json:"readBytes"`
	WriteBytes uint64 `json:"writeBytes"`
	Operations uint64 `json:"operations"`
	Millis     uint64 `json:"millis"`
	Stacked    bool   `json:"stacked,omitempty"`
}

type overviewDetails struct {
	Hostname string     `json:"hostname"`
	OS       string     `json:"os"`
	Kernel   string     `json:"kernel"`
	Arch     string     `json:"arch"`
	CPU      CPUInfo    `json:"cpu"`
	Storage  []DiskInfo `json:"storage"`
}

func collectOverview(details bool) (overviewSample, error) {
	uptime := readSystemUptimeSeconds()
	stat, err := os.ReadFile("/proc/stat")
	if err != nil {
		return overviewSample{}, err
	}
	cpu := overviewCPUStats(string(stat))
	if cpu.Total == 0 || uptime <= 0 {
		return overviewSample{}, fmt.Errorf("无法读取 CPU 计数器或系统运行时间")
	}
	mem := readKeyValueFile("/proc/meminfo", ":")
	bytes := func(key string) uint64 { return parseMeminfoKB(mem[key]) * 1024 }
	available := bytes("MemAvailable")
	if _, ok := mem["MemAvailable"]; !ok {
		available = bytes("MemFree") + bytes("Cached") + bytes("Buffers")
	}
	network, _ := os.ReadFile("/proc/net/dev")
	disk, _ := os.ReadFile("/proc/diskstats")
	sample := overviewSample{
		Uptime: uptime,
		CPU:    cpu,
		Load:   collectLoadInfo(),
		Memory: overviewMemory{
			Total: bytes("MemTotal"), Available: available, Free: bytes("MemFree"),
			Cache:     bytes("Cached") + bytes("Buffers"),
			SwapTotal: bytes("SwapTotal"), SwapFree: bytes("SwapFree"),
		},
		Networks: overviewNetworkStats(string(network)),
		Disks:    overviewDiskStats(string(disk), "/sys/block"),
	}
	if details {
		hostname, _ := os.Hostname()
		release := readKeyValueFile("/etc/os-release", "=")
		kernel, _ := os.ReadFile("/proc/sys/kernel/osrelease")
		storage := collectStorageInfo()
		root := diskInfoForMount("/", "", "")
		for i, d := range storage {
			if d.MountPoint == "/" {
				root = d
				storage = append(storage[:i], storage[i+1:]...)
				break
			}
		}
		if root.TotalBytes > 0 {
			storage = append([]DiskInfo{root}, storage...)
		}
		sample.Details = &overviewDetails{
			Hostname: hostname, OS: release["PRETTY_NAME"], Arch: runtime.GOARCH,
			Kernel: strings.TrimSpace(string(kernel)), CPU: collectCPUInfo(), Storage: storage,
		}
	}
	return sample, nil
}

func overviewCPUStats(data string) overviewCPU {
	line, rest, _ := strings.Cut(data, "\n")
	f := strings.Fields(line)
	if len(f) < 5 || f[0] != "cpu" {
		return overviewCPU{}
	}
	// guest and guest_nice are already included in user and nice.
	c := overviewCPU{
		User: parseUint(f[1]) + parseUint(f[2]), System: parseUint(f[3]),
		Idle: parseUint(f[4]), Wait: parseUintField(f, 5),
	}
	for _, field := range f[1:min(len(f), 9)] {
		c.Total += parseUint(field)
	}
	for strings.HasPrefix(rest, "cpu") {
		c.Count++
		_, rest, _ = strings.Cut(rest, "\n")
	}
	if c.Count == 0 {
		c.Count = runtime.NumCPU()
	}
	return c
}

func overviewNetworkStats(data string) []overviewNet {
	result := []overviewNet{}
	for _, row := range strings.Split(data, "\n") {
		name, values, ok := strings.Cut(row, ":")
		name = strings.TrimSpace(name)
		f := strings.Fields(values)
		if !ok || name == "" || name == "lo" || len(f) < 9 {
			continue
		}
		result = append(result, overviewNet{Name: name, RxBytes: parseUint(f[0]), TxBytes: parseUint(f[8])})
	}
	return result
}

func overviewDiskStats(data, sysBlock string) []overviewDisk {
	// /sys/block contains whole devices, unlike /proc/diskstats which also
	// lists their partitions. Keep stacked devices selectable but don't sum twice.
	entries, _ := os.ReadDir(sysBlock)
	devices := make(map[string]bool, len(entries))
	for _, entry := range entries {
		devices[entry.Name()] = true
	}
	result := []overviewDisk{}
	for _, row := range strings.Split(data, "\n") {
		f := strings.Fields(row)
		if len(f) < 14 || !devices[f[2]] {
			continue
		}
		name := f[2]
		if strings.HasPrefix(name, "loop") || strings.HasPrefix(name, "ram") || strings.HasPrefix(name, "zram") {
			continue
		}
		slaves, _ := os.ReadDir(sysBlock + "/" + name + "/slaves")
		// Linux reports sectors in 512-byte units, including on 4K drives.
		result = append(result, overviewDisk{
			Name: name, Stacked: len(slaves) != 0,
			ReadBytes: parseUint(f[5]) * 512, WriteBytes: parseUint(f[9]) * 512,
			Operations: parseUint(f[3]) + parseUint(f[7]),
			Millis:     parseUint(f[6]) + parseUint(f[10]),
		})
	}
	return result
}
