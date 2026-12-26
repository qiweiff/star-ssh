package main

import (
	"bufio"
	"fmt"
	"os"
	"os/user"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const processCPUSampleInterval = 300 * time.Millisecond

type ProcessList struct {
	Name          string        `json:"name"`
	Version       string        `json:"version"`
	SchemaVersion int           `json:"schemaVersion"`
	CollectedAt   string        `json:"collectedAt"`
	Processes     []ProcessInfo `json:"processes"`
}

type ProcessInfo struct {
	PID            int               `json:"pid"`
	PPID           int               `json:"ppid"`
	User           string            `json:"user,omitempty"`
	State          string            `json:"state,omitempty"`
	Name           string            `json:"name"`
	ParentName     string            `json:"parentName,omitempty"`
	Command        string            `json:"command,omitempty"`
	CPUPercent     float64           `json:"cpuPercent,omitempty"`
	MemoryRSS      uint64            `json:"memoryRss,omitempty"`
	MemoryVSZ      uint64            `json:"memoryVsz,omitempty"`
	StartedAt      string            `json:"startedAt,omitempty"`
	Threads        uint64            `json:"threads,omitempty"`
	Priority       int64             `json:"priority,omitempty"`
	Nice           int64             `json:"nice,omitempty"`
	Executable     string            `json:"executable,omitempty"`
	Cwd            string            `json:"cwd,omitempty"`
	FDCount        uint64            `json:"fdCount,omitempty"`
	ListeningPorts []ProcessPortInfo `json:"listeningPorts,omitempty"`
	ReadBytes      uint64            `json:"readBytes,omitempty"`
	WriteBytes     uint64            `json:"writeBytes,omitempty"`
	CGroup         string            `json:"cgroup,omitempty"`
}

type ProcessPortInfo struct {
	Protocol string `json:"protocol"`
	Address  string `json:"address"`
	Port     uint16 `json:"port"`
}

type procStat struct {
	comm       string
	state      string
	ppid       int
	priority   int64
	nice       int64
	totalTicks uint64
	startTicks uint64
}

func collectProcessList() ProcessList {
	processes := collectProcesses()
	sort.Slice(processes, func(i, j int) bool {
		if processes[i].PID == processes[j].PID {
			return processes[i].Name < processes[j].Name
		}
		return processes[i].PID < processes[j].PID
	})

	return ProcessList{
		Name:          "star-ssh-helper",
		Version:       helperVersion,
		SchemaVersion: helperSchemaVersion,
		CollectedAt:   time.Now().UTC().Format(time.RFC3339),
		Processes:     processes,
	}
}

func collectProcesses() []ProcessInfo {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}

	clockTicks := readClockTicks()
	systemUptime := readSystemUptimeSeconds()
	bootTime := time.Now().Add(-time.Duration(systemUptime) * time.Second)
	selfPID := os.Getpid()
	firstStats := readProcessStats(entries, selfPID)
	sampleStartedAt := time.Now()
	time.Sleep(processCPUSampleInterval)
	sampleSeconds := time.Since(sampleStartedAt).Seconds()
	uidCache := map[string]string{}
	socketPorts := collectSocketPorts()

	var processes []ProcessInfo
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid == selfPID {
			continue
		}
		if process, ok := readProcessInfo(pid, firstStats[pid], sampleSeconds, clockTicks, bootTime, uidCache, socketPorts); ok {
			if parent, exists := firstStats[process.PPID]; exists {
				process.ParentName = parent.comm
			}
			processes = append(processes, process)
		}
	}
	return processes
}

func readProcessStats(entries []os.DirEntry, selfPID int) map[int]procStat {
	stats := map[int]procStat{}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid == selfPID {
			continue
		}
		if stat, ok := readProcStat(pid); ok {
			stats[pid] = stat
		}
	}
	return stats
}

func readProcessInfo(
	pid int,
	previous procStat,
	sampleSeconds float64,
	clockTicks float64,
	bootTime time.Time,
	uidCache map[string]string,
	socketPorts map[string][]ProcessPortInfo,
) (ProcessInfo, bool) {
	stat, ok := readProcStat(pid)
	if !ok {
		return ProcessInfo{}, false
	}

	process := ProcessInfo{
		PID:        pid,
		PPID:       stat.ppid,
		Name:       stat.comm,
		State:      stat.state,
		StartedAt:  stat.startedAt(bootTime, clockTicks),
		Priority:   stat.priority,
		Nice:       stat.nice,
		CPUPercent: processCPUPercent(previous, stat, sampleSeconds, clockTicks),
	}
	process.Command = readProcessCommand(pid)
	if process.Command == "" {
		process.Command = process.Name
	}

	status := readKeyValueFile(fmt.Sprintf("/proc/%d/status", pid), ":")
	process.User = usernameForUID(strings.Fields(status["Uid"]), uidCache)
	process.MemoryRSS = parseMeminfoKB(status["VmRSS"]) * 1024
	process.MemoryVSZ = parseMeminfoKB(status["VmSize"]) * 1024
	process.Threads = parseUint(status["Threads"])
	process.Executable = readSymlink(fmt.Sprintf("/proc/%d/exe", pid))
	process.Cwd = readSymlink(fmt.Sprintf("/proc/%d/cwd", pid))
	process.FDCount, process.ListeningPorts = readProcessFDInfo(pid, socketPorts)
	process.ReadBytes, process.WriteBytes = readProcessIO(pid)
	process.CGroup = readFirstNonEmptyLine(fmt.Sprintf("/proc/%d/cgroup", pid))

	return process, true
}

func readProcStat(pid int) (procStat, bool) {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return procStat{}, false
	}
	line := string(data)
	openParen := strings.Index(line, "(")
	closeParen := strings.LastIndex(line, ")")
	if openParen < 0 || closeParen <= openParen {
		return procStat{}, false
	}

	fields := strings.Fields(strings.TrimSpace(line[closeParen+1:]))
	if len(fields) < 20 {
		return procStat{}, false
	}
	utime := parseUintField(fields, 11)
	stime := parseUintField(fields, 12)

	return procStat{
		comm:       line[openParen+1 : closeParen],
		state:      fields[0],
		ppid:       int(parseUintField(fields, 1)),
		priority:   parseIntField(fields, 15),
		nice:       parseIntField(fields, 16),
		totalTicks: utime + stime,
		startTicks: parseUintField(fields, 19),
	}, true
}

func processCPUPercent(previous procStat, current procStat, sampleSeconds float64, clockTicks float64) float64 {
	if previous.totalTicks == 0 || current.totalTicks < previous.totalTicks || sampleSeconds <= 0 || clockTicks <= 0 {
		return 0
	}
	return (float64(current.totalTicks-previous.totalTicks) / clockTicks / sampleSeconds) * 100
}

func (stat procStat) startedAt(bootTime time.Time, clockTicks float64) string {
	if stat.startTicks == 0 || clockTicks <= 0 {
		return ""
	}
	return bootTime.Add(time.Duration(float64(stat.startTicks)/clockTicks) * time.Second).UTC().Format(time.RFC3339)
}

func readProcessCommand(pid int) string {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return ""
	}
	command := strings.ReplaceAll(strings.TrimRight(string(data), "\x00"), "\x00", " ")
	return strings.TrimSpace(command)
}

func readSymlink(path string) string {
	target, err := os.Readlink(path)
	if err != nil {
		return ""
	}
	return target
}

func readProcessFDInfo(pid int, socketPorts map[string][]ProcessPortInfo) (uint64, []ProcessPortInfo) {
	seen := map[string]struct{}{}
	ports := []ProcessPortInfo{}
	count, _ := visitProcessSockets(pid, func(inode string) bool {
		for _, port := range socketPorts[inode] {
			key := fmt.Sprintf("%s/%s/%d", port.Protocol, port.Address, port.Port)
			if _, exists := seen[key]; exists {
				continue
			}
			seen[key] = struct{}{}
			ports = append(ports, port)
		}
		return false
	})

	sort.Slice(ports, func(i, j int) bool {
		if ports[i].Port != ports[j].Port {
			return ports[i].Port < ports[j].Port
		}
		if ports[i].Protocol != ports[j].Protocol {
			return ports[i].Protocol < ports[j].Protocol
		}
		return ports[i].Address < ports[j].Address
	})
	return count, ports
}

// Stop as soon as the requested socket is found. A process may close a
// descriptor between ReadDir and Readlink, even if the process stays alive.
func visitProcessSockets(pid int, visit func(string) bool) (uint64, error) {
	dir := fmt.Sprintf("/proc/%d/fd", pid)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, err
	}
	for _, entry := range entries {
		target, err := os.Readlink(dir + "/" + entry.Name())
		if err != nil && !os.IsNotExist(err) {
			return uint64(len(entries)), err
		}
		if inode, ok := socketInode(target); ok && visit(inode) {
			break
		}
	}
	return uint64(len(entries)), nil
}

func socketInode(target string) (string, bool) {
	if !strings.HasPrefix(target, "socket:[") || !strings.HasSuffix(target, "]") {
		return "", false
	}
	inode := strings.TrimSuffix(strings.TrimPrefix(target, "socket:["), "]")
	return inode, inode != ""
}

func collectSocketPorts() map[string][]ProcessPortInfo {
	ports := map[string][]ProcessPortInfo{}
	readSocketPortFile(ports, "/proc/net/tcp", "tcp", false)
	readSocketPortFile(ports, "/proc/net/tcp6", "tcp", true)
	readSocketPortFile(ports, "/proc/net/udp", "udp", false)
	readSocketPortFile(ports, "/proc/net/udp6", "udp", true)
	return ports
}

func readSocketPortFile(ports map[string][]ProcessPortInfo, path string, protocol string, ipv6 bool) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()

	scanner := bufio.NewScanner(file)
	if scanner.Scan() {
		// header
	}
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 10 {
			continue
		}
		if protocol == "tcp" && fields[3] != "0A" {
			continue
		}
		address, port, ok := parseSocketAddress(fields[1], ipv6)
		if !ok || port == 0 {
			continue
		}
		inode := fields[9]
		ports[inode] = append(ports[inode], ProcessPortInfo{
			Protocol: protocol,
			Address:  address,
			Port:     port,
		})
	}
	return scanner.Err()
}

func parseSocketAddress(value string, ipv6 bool) (string, uint16, bool) {
	addressHex, portHex, ok := strings.Cut(value, ":")
	if !ok {
		return "", 0, false
	}
	portValue, err := strconv.ParseUint(portHex, 16, 16)
	if err != nil {
		return "", 0, false
	}
	if ipv6 {
		return formatIPv6ProcAddress(addressHex), uint16(portValue), true
	}
	return formatIPv4ProcAddress(addressHex), uint16(portValue), true
}

func formatIPv4ProcAddress(value string) string {
	if len(value) != 8 {
		return value
	}
	parts := make([]string, 0, 4)
	for index := 6; index >= 0; index -= 2 {
		part, err := strconv.ParseUint(value[index:index+2], 16, 8)
		if err != nil {
			return value
		}
		parts = append(parts, strconv.FormatUint(part, 10))
	}
	return strings.Join(parts, ".")
}

func formatIPv6ProcAddress(value string) string {
	if len(value) != 32 {
		return value
	}
	groups := make([]string, 0, 8)
	for index := 0; index < 32; index += 8 {
		chunk := value[index : index+8]
		for offset := 6; offset >= 0; offset -= 2 {
			groups = append(groups, chunk[offset:offset+2])
		}
	}
	return strings.Join([]string{
		groups[0] + groups[1],
		groups[2] + groups[3],
		groups[4] + groups[5],
		groups[6] + groups[7],
		groups[8] + groups[9],
		groups[10] + groups[11],
		groups[12] + groups[13],
		groups[14] + groups[15],
	}, ":")
}

func readProcessIO(pid int) (uint64, uint64) {
	values := readKeyValueFile(fmt.Sprintf("/proc/%d/io", pid), ":")
	return parseUint(values["read_bytes"]), parseUint(values["write_bytes"])
}

func readFirstNonEmptyLine(path string) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()

	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		if value := strings.TrimSpace(scanner.Text()); value != "" {
			return value
		}
	}
	return ""
}

func usernameForUID(uidFields []string, cache map[string]string) string {
	if len(uidFields) == 0 {
		return ""
	}
	uid := uidFields[0]
	if cached, exists := cache[uid]; exists {
		return cached
	}
	if userInfo, err := user.LookupId(uid); err == nil {
		cache[uid] = userInfo.Username
		return userInfo.Username
	}
	cache[uid] = uid
	return uid
}

func killProcessFromArgs(args []string) {
	pid := 0
	signal := syscall.SIGTERM
	for index := 0; index < len(args); index++ {
		switch args[index] {
		case "--pid":
			index++
			if index >= len(args) {
				fail(2, "missing --pid value")
			}
			parsed, err := strconv.Atoi(args[index])
			if err != nil || parsed <= 0 {
				fail(2, "invalid pid")
			}
			pid = parsed
		case "--signal":
			index++
			if index >= len(args) {
				fail(2, "missing --signal value")
			}
			signal = parseSignal(args[index])
		case "--json":
		default:
			fail(2, "unknown process-kill option: "+args[index])
		}
	}
	if pid <= 0 {
		fail(2, "missing --pid")
	}

	process, err := os.FindProcess(pid)
	if err != nil {
		fail(1, err.Error())
	}
	if err := process.Signal(signal); err != nil {
		fail(1, err.Error())
	}
	writeJSON(map[string]any{"ok": true, "pid": pid, "signal": int(signal)})
}

func parseSignal(value string) syscall.Signal {
	normalized := strings.TrimPrefix(strings.ToUpper(strings.TrimSpace(value)), "SIG")
	switch normalized {
	case "TERM", "15":
		return syscall.SIGTERM
	case "KILL", "9":
		return syscall.SIGKILL
	case "INT", "2":
		return syscall.SIGINT
	case "HUP", "1":
		return syscall.SIGHUP
	default:
		fail(2, "unsupported signal: "+value)
		return syscall.SIGTERM
	}
}
