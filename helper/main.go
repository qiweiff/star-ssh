package main

import (
	"bufio"
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

var helperVersion = "dev"

//go:embed schema-version.txt
var helperSchemaVersionText string

var helperSchemaVersion = parseHelperSchemaVersion()

func parseHelperSchemaVersion() int {
	version, err := strconv.Atoi(strings.TrimSpace(helperSchemaVersionText))
	if err != nil {
		panic("invalid helper schema version: " + err.Error())
	}
	return version
}

type SystemInfo struct {
	Name          string            `json:"name"`
	Version       string            `json:"version"`
	SchemaVersion int               `json:"schemaVersion"`
	GOOS          string            `json:"goos"`
	GOARCH        string            `json:"goarch"`
	Hostname      string            `json:"hostname,omitempty"`
	Username      string            `json:"username,omitempty"`
	UID           string            `json:"uid,omitempty"`
	GID           string            `json:"gid,omitempty"`
	CPUCount      int               `json:"cpuCount"`
	CollectedAt   string            `json:"collectedAt"`
	Time          TimeInfo          `json:"time"`
	OSRelease     map[string]string `json:"osRelease,omitempty"`
	CPU           CPUInfo           `json:"cpu"`
	GPUs          []GPUInfo         `json:"gpus,omitempty"`
	Load          LoadInfo          `json:"load,omitempty"`
	RootDisk      DiskInfo          `json:"rootDisk"`
	Storage       []DiskInfo        `json:"storage,omitempty"`
	MemoryTotalKB uint64            `json:"memoryTotalKb,omitempty"`
	MemoryFreeKB  uint64            `json:"memoryFreeKb,omitempty"`
	MemoryAvailKB uint64            `json:"memoryAvailableKb,omitempty"`
}

type CPUInfo struct {
	Model   string `json:"model,omitempty"`
	Cores   int    `json:"cores"`
	Threads int    `json:"threads"`
}

type GPUInfo struct {
	Name string `json:"name"`
}

type LoadInfo struct {
	OneMinute      float64 `json:"oneMinute"`
	FiveMinutes    float64 `json:"fiveMinutes"`
	FifteenMinutes float64 `json:"fifteenMinutes"`
}

type TimeInfo struct {
	Local            string `json:"local"`
	UTC              string `json:"utc"`
	Timezone         string `json:"timezone"`
	UTCOffsetSeconds int    `json:"utcOffsetSeconds"`
}

type DiskInfo struct {
	MountPoint     string `json:"mountPoint"`
	Device         string `json:"device,omitempty"`
	FileSystem     string `json:"fileSystem,omitempty"`
	TotalBytes     uint64 `json:"totalBytes"`
	AvailableBytes uint64 `json:"availableBytes"`
	UsedBytes      uint64 `json:"usedBytes"`
	Inodes         uint64 `json:"inodes,omitempty"`
	FreeInodes     uint64 `json:"freeInodes,omitempty"`
}

func main() {
	if len(os.Args) < 2 {
		fail(2, "usage: star-ssh-helper system-info --json")
	}

	switch os.Args[1] {
	case "cluster":
		result, err := clusterCommand(os.Args[2:], os.Stdin)
		if err != nil {
			fail(1, err.Error())
		}
		writeJSON(result)
	case "docker":
		handleDocker(os.Args[2:])
	case "site-certs":
		handleSiteCerts(os.Args[2:])
	case "system-info":
		writeJSON(collectSystemInfo())
	case "overview":
		sample, err := collectOverview(len(os.Args) > 2 && os.Args[2] == "--details")
		if err != nil {
			fail(1, err.Error())
		}
		writeJSON(sample)
	case "process-list":
		writeJSON(collectProcessList())
	case "programs":
		handlePrograms(os.Args[2:])
	case "app-store":
		result, err := storeCommand(os.Args[2:], os.Stdin)
		if err != nil {
			fail(1, err.Error())
		}
		writeJSON(result)
	case "process-kill":
		killProcessFromArgs(os.Args[2:])
	case "version":
		writeJSON(map[string]any{
			"name":          "star-ssh-helper",
			"version":       helperVersion,
			"schemaVersion": helperSchemaVersion,
			"goos":          runtime.GOOS,
			"goarch":        runtime.GOARCH,
		})
	default:
		fail(2, "unknown command: "+os.Args[1])
	}
}

func collectSystemInfo() SystemInfo {
	hostname, _ := os.Hostname()
	currentUser, _ := user.Current()
	now := time.Now()
	info := SystemInfo{
		Name:          "star-ssh-helper",
		Version:       helperVersion,
		SchemaVersion: helperSchemaVersion,
		GOOS:          runtime.GOOS,
		GOARCH:        runtime.GOARCH,
		Hostname:      hostname,
		CPUCount:      runtime.NumCPU(),
		CollectedAt:   now.UTC().Format(time.RFC3339),
		Time:          collectTimeInfo(now),
		OSRelease:     readKeyValueFile("/etc/os-release", "="),
		CPU:           collectCPUInfo(),
		GPUs:          collectGPUInfo(),
		Load:          collectLoadInfo(),
		RootDisk:      diskInfoForMount("/", "", ""),
	}

	if currentUser != nil {
		info.Username = currentUser.Username
		info.UID = currentUser.Uid
		info.GID = currentUser.Gid
	}

	meminfo := readKeyValueFile("/proc/meminfo", ":")
	info.MemoryTotalKB = parseMeminfoKB(meminfo["MemTotal"])
	info.MemoryFreeKB = parseMeminfoKB(meminfo["MemFree"])
	info.MemoryAvailKB = parseMeminfoKB(meminfo["MemAvailable"])
	info.Storage = collectStorageInfo()

	return info
}

func collectTimeInfo(now time.Time) TimeInfo {
	zoneName, offset := now.Zone()
	timezone := readTimezone()
	if timezone == "" {
		timezone = zoneName
	}

	return TimeInfo{
		Local:            now.Format(time.RFC3339),
		UTC:              now.UTC().Format(time.RFC3339),
		Timezone:         timezone,
		UTCOffsetSeconds: offset,
	}
}

func collectCPUInfo() CPUInfo {
	cpuInfo := CPUInfo{Cores: runtime.NumCPU(), Threads: runtime.NumCPU()}
	file, err := os.Open("/proc/cpuinfo")
	if err != nil {
		return cpuInfo
	}
	defer file.Close()

	cpuCoresPerSocket := 0
	socketIDs := map[string]struct{}{}
	physicalCoreIDs := map[string]struct{}{}
	currentPhysicalID := ""
	currentCoreID := ""
	flushPhysicalCore := func() {
		if currentCoreID == "" {
			return
		}
		physicalID := currentPhysicalID
		if physicalID == "" {
			physicalID = "0"
		}
		physicalCoreIDs[physicalID+":"+currentCoreID] = struct{}{}
	}

	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			flushPhysicalCore()
			currentPhysicalID = ""
			currentCoreID = ""
			continue
		}

		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(value)
		if key == "model name" && cpuInfo.Model == "" {
			cpuInfo.Model = value
		}
		switch key {
		case "physical id":
			currentPhysicalID = value
			socketIDs[value] = struct{}{}
		case "core id":
			currentCoreID = value
		case "cpu cores":
			if cores, err := strconv.Atoi(value); err == nil && cores > 0 && cpuCoresPerSocket == 0 {
				cpuCoresPerSocket = cores
			}
		}
	}
	flushPhysicalCore()

	if len(physicalCoreIDs) > 0 {
		cpuInfo.Cores = len(physicalCoreIDs)
	} else if cpuCoresPerSocket > 0 {
		socketCount := len(socketIDs)
		if socketCount == 0 {
			socketCount = 1
		}
		cpuInfo.Cores = cpuCoresPerSocket * socketCount
	}

	return cpuInfo
}

func collectGPUInfo() []GPUInfo {
	var gpus []GPUInfo
	for _, path := range glob("/proc/driver/nvidia/gpus/*/information") {
		values := readKeyValueFile(path, ":")
		if model := values["Model"]; model != "" {
			gpus = append(gpus, GPUInfo{Name: model})
		}
	}
	if len(gpus) > 0 {
		return gpus
	}

	output, err := exec.Command("sh", "-c", "command -v lspci >/dev/null 2>&1 && lspci | grep -Ei 'vga|3d|display'").Output()
	if err != nil {
		return nil
	}
	for _, line := range strings.Split(strings.TrimSpace(string(output)), "\n") {
		if line = strings.TrimSpace(line); line != "" {
			gpus = append(gpus, GPUInfo{Name: line})
		}
	}
	return gpus
}

func collectLoadInfo() LoadInfo {
	data, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return LoadInfo{}
	}
	fields := strings.Fields(string(data))
	return LoadInfo{
		OneMinute:      parseFloatField(fields, 0),
		FiveMinutes:    parseFloatField(fields, 1),
		FifteenMinutes: parseFloatField(fields, 2),
	}
}

func collectStorageInfo() []DiskInfo {
	file, err := os.Open("/proc/mounts")
	if err != nil {
		root := diskInfoForMount("/", "", "")
		if root.TotalBytes == 0 {
			return nil
		}
		return []DiskInfo{root}
	}
	defer file.Close()

	seen := map[string]struct{}{}
	var disks []DiskInfo
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 3 || !isUsefulMount(fields[0], fields[2]) {
			continue
		}
		mountPoint := unescapeMountPath(fields[1])
		if _, exists := seen[mountPoint]; exists {
			continue
		}
		seen[mountPoint] = struct{}{}
		disk := diskInfoForMount(mountPoint, fields[0], fields[2])
		if disk.TotalBytes > 0 {
			disks = append(disks, disk)
		}
	}

	return disks
}

func readTimezone() string {
	data, err := os.ReadFile("/etc/timezone")
	if err == nil {
		if value := strings.TrimSpace(string(data)); value != "" {
			return value
		}
	}

	target, err := os.Readlink("/etc/localtime")
	if err != nil {
		return ""
	}
	const zoneinfoPrefix = "/usr/share/zoneinfo/"
	if strings.HasPrefix(target, zoneinfoPrefix) {
		return strings.TrimPrefix(target, zoneinfoPrefix)
	}
	return ""
}

func readKeyValueFile(path string, separator string) map[string]string {
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()

	values := map[string]string{}
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}

		key, value, ok := strings.Cut(line, separator)
		if !ok {
			continue
		}

		values[strings.TrimSpace(key)] = strings.Trim(strings.TrimSpace(value), `"`)
	}

	if len(values) == 0 {
		return nil
	}

	return values
}

func parseMeminfoKB(value string) uint64 {
	fields := strings.Fields(value)
	if len(fields) == 0 {
		return 0
	}

	parsed, err := strconv.ParseUint(fields[0], 10, 64)
	if err != nil {
		return 0
	}

	return parsed
}

func parseFloatField(fields []string, index int) float64 {
	if index >= len(fields) {
		return 0
	}
	value, _ := strconv.ParseFloat(fields[index], 64)
	return value
}

func parseUintField(fields []string, index int) uint64 {
	if index >= len(fields) {
		return 0
	}
	return parseUint(fields[index])
}

func parseUint(value string) uint64 {
	parsed, _ := strconv.ParseUint(strings.TrimSpace(value), 10, 64)
	return parsed
}

func parseIntField(fields []string, index int) int64 {
	if index >= len(fields) {
		return 0
	}
	value, _ := strconv.ParseInt(fields[index], 10, 64)
	return value
}

func readSystemUptimeSeconds() float64 {
	data, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return 0
	}
	value, _ := strconv.ParseFloat(fields[0], 64)
	return value
}

func readClockTicks() float64 {
	output, err := exec.Command("getconf", "CLK_TCK").Output()
	if err != nil {
		return 100
	}
	value, err := strconv.ParseFloat(strings.TrimSpace(string(output)), 64)
	if err != nil || value <= 0 {
		return 100
	}
	return value
}

func isUsefulMount(device string, fileSystem string) bool {
	if !strings.HasPrefix(device, "/") {
		return false
	}
	switch fileSystem {
	case "ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "apfs", "hfs", "hfsplus", "ntfs", "exfat", "vfat":
		return true
	default:
		return false
	}
}

func unescapeMountPath(path string) string {
	return strings.ReplaceAll(path, `\040`, " ")
}

func glob(pattern string) []string {
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return nil
	}
	return matches
}

func writeJSON(value any) {
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		fail(1, err.Error())
	}
}

func fail(code int, message string) {
	fmt.Fprintln(os.Stderr, message)
	os.Exit(code)
}
