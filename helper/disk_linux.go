//go:build linux

package main

import "syscall"

func diskInfoForMount(mountPoint string, device string, fileSystem string) DiskInfo {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(mountPoint, &stat); err != nil {
		return DiskInfo{MountPoint: mountPoint, Device: device, FileSystem: fileSystem}
	}

	total := stat.Blocks * uint64(stat.Bsize)
	available := stat.Bavail * uint64(stat.Bsize)
	used := total - available
	return DiskInfo{
		MountPoint:     mountPoint,
		Device:         device,
		FileSystem:     fileSystem,
		TotalBytes:     total,
		AvailableBytes: available,
		UsedBytes:      used,
	}
}
