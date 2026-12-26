package main

import (
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"unicode"
)

// Only use the configuration to identify intended binds. A failed reload can
// leave the master serving an entirely different set of sockets.
func configuredNginxListeners(confD string) []netip.AddrPort {
	files, _ := os.ReadDir(confD)
	var listeners []netip.AddrPort
	for _, file := range files {
		if file.IsDir() || !strings.HasSuffix(file.Name(), ".conf") || strings.HasPrefix(file.Name(), ".") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(confD, file.Name()))
		if err != nil {
			continue
		}
		var words []string
		var blocks []string
		for _, word := range nginxReferenceToken.FindAllString(string(data), -1) {
			switch word {
			case "{":
				if len(words) > 0 {
					blocks = append(blocks, words[0])
				}
				words = words[:0]
			case "}":
				if len(blocks) > 0 {
					blocks = blocks[:len(blocks)-1]
				}
				words = words[:0]
			case ";":
				if len(blocks) > 0 && blocks[len(blocks)-1] == "server" {
					if endpoint := nginxTCPBind(words); endpoint.IsValid() {
						listeners = append(listeners, endpoint)
					}
				}
				words = words[:0]
			default:
				if word[0] != '#' {
					words = append(words, word)
				}
			}
		}
	}
	return listeners
}

func nginxTCPBind(words []string) netip.AddrPort {
	if len(words) < 2 || words[0] != "listen" || slices.Contains(words, "quic") || slices.Contains(words, "reuseport") {
		return netip.AddrPort{}
	}
	value := strings.TrimPrefix(strings.Trim(words[1], "'\""), "*:")
	if port, err := strconv.ParseUint(value, 10, 16); err == nil && port > 0 {
		return netip.AddrPortFrom(netip.IPv4Unspecified(), uint16(port))
	}
	endpoint, err := netip.ParseAddrPort(value)
	if err != nil {
		return netip.AddrPort{}
	}
	return netip.AddrPortFrom(endpoint.Addr().Unmap(), endpoint.Port())
}

type nginxListeners struct {
	owned map[netip.AddrPort]bool
	other map[netip.AddrPort]string // listening socket inode
}

// The master holds the listening descriptors across worker generations.
// Inherited descriptors in its workers refer to the same socket inodes.
func readNginxListeners(pid int) (nginxListeners, error) {
	listeners := nginxListeners{map[netip.AddrPort]bool{}, map[netip.AddrPort]string{}}
	sockets := map[string][]ProcessPortInfo{}
	if err := readSocketPortFile(sockets, "/proc/net/tcp", "tcp", false); err != nil {
		return listeners, err
	}
	if err := readSocketPortFile(sockets, "/proc/net/tcp6", "tcp", true); err != nil && !os.IsNotExist(err) {
		return listeners, err
	}
	owned := map[string]bool{}
	if pid > 0 {
		_, err := visitProcessSockets(pid, func(inode string) bool {
			owned[inode] = true
			return false
		})
		if err != nil {
			return listeners, err
		}
	}
	for inode, ports := range sockets {
		for _, port := range ports {
			addr, err := netip.ParseAddr(port.Address)
			if err != nil {
				continue
			}
			endpoint := netip.AddrPortFrom(addr.Unmap(), port.Port)
			if owned[inode] {
				listeners.owned[endpoint] = true
			} else {
				listeners.other[endpoint] = inode
			}
		}
	}
	return listeners, nil
}

func (l nginxListeners) ports() []uint16 {
	ports := make([]uint16, 0, len(l.owned))
	for endpoint := range l.owned {
		ports = append(ports, endpoint.Port())
	}
	slices.Sort(ports)
	return slices.Compact(ports)
}

func (l nginxListeners) serves(bind netip.AddrPort) bool {
	wildcard := netip.IPv4Unspecified()
	if bind.Addr().Is6() {
		wildcard = netip.IPv6Unspecified()
	}
	return l.owned[bind] || l.owned[netip.AddrPortFrom(wildcard, bind.Port())]
}

func verifyNginxListeners(pid int, wanted []netip.AddrPort) error {
	if len(wanted) == 0 {
		return nil
	}
	listeners, err := readNginxListeners(pid)
	if err != nil {
		// Worker turnover is still observable when socket details are restricted.
		return nil
	}
	if err := listeners.conflict(wanted); err != nil {
		return err
	}
	for _, bind := range wanted {
		if !listeners.serves(bind) {
			return fmt.Errorf("Nginx 重载后未监听 %s，请检查 Nginx 错误日志", bind)
		}
	}
	return nil
}

func (l nginxListeners) conflict(wanted []netip.AddrPort) error {
	for _, bind := range wanted {
		if l.serves(bind) {
			continue
		}
		var wildcard6 string
		for endpoint, inode := range l.other {
			if endpoint.Port() != bind.Port() {
				continue
			}
			addr := endpoint.Addr()
			if addr.Is4() != bind.Addr().Is4() {
				if addr.Is6() && addr.IsUnspecified() {
					wildcard6 = inode
				}
				continue
			}
			if addr == bind.Addr() || addr.IsUnspecified() || bind.Addr().IsUnspecified() {
				return nginxPortInUse(bind.Port(), inode)
			}
		}
		if wildcard6 != "" && !l.ownsIPv4Port(bind.Port()) && ipv4BindInUse(bind) {
			return nginxPortInUse(bind.Port(), wildcard6)
		}
	}
	return nil
}

func (l nginxListeners) ownsIPv4Port(port uint16) bool {
	for endpoint := range l.owned {
		if endpoint.Addr().Is4() && endpoint.Port() == port {
			return true
		}
	}
	return false
}

// /proc/net/tcp6 doesn't indicate whether [::] accepts IPv4. Only in this
// ambiguous case ask the kernel, without ever listening or accepting traffic.
func ipv4BindInUse(bind netip.AddrPort) bool {
	fd, err := syscall.Socket(syscall.AF_INET, syscall.SOCK_STREAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return false
	}
	defer syscall.Close(fd)
	if syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_REUSEADDR, 1) != nil {
		return false
	}
	return syscall.Bind(fd, &syscall.SockaddrInet4{Port: int(bind.Port()), Addr: bind.Addr().As4()}) == syscall.EADDRINUSE
}

// Only scan other processes after finding a conflicting socket. Never expose
// command lines, which can contain credentials.
func nginxPortInUse(port uint16, inode string) error {
	entries, _ := os.ReadDir("/proc")
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		found := false
		_, _ = visitProcessSockets(pid, func(candidate string) bool {
			found = candidate == inode
			return found
		})
		if found {
			stat, _ := readProcStat(pid)
			name := strings.Map(func(r rune) rune {
				if !unicode.IsPrint(r) {
					return -1
				}
				return r
			}, stat.comm)
			if strings.TrimSpace(name) == "" {
				name = "进程"
			}
			return fmt.Errorf("端口 %d 已被 %s（PID %d）占用，StarSSH 的 Nginx 无法监听。请释放端口或更换监听端口。", port, name, pid)
		}
	}
	return fmt.Errorf("端口 %d 已被占用，无法读取占用进程，请检查服务器上的监听服务和当前账号权限。", port)
}

func checkNginxPorts(paths nginxPaths, wanted []netip.AddrPort) error {
	if len(wanted) == 0 {
		return nil
	}
	pid, running := readRunningNginxPID(paths.pid)
	if running && !isNginxExecutable(paths, pid) {
		return fmt.Errorf("无法确认 PID %d 属于 StarSSH 的 Nginx，请检查 PID 文件", pid)
	}
	listeners, err := readNginxListeners(pid)
	if err != nil {
		// A restricted /proc should not prevent running Nginx.
		return nil
	}
	return listeners.conflict(wanted)
}

func nginxLogSize(paths nginxPaths) int64 {
	if info, err := os.Stat(filepath.Join(paths.logs, "error.log")); err == nil {
		return info.Size()
	}
	return 0
}

// A custom include or a hostname can hide the bind address from the config
// precheck. Only consider errors written during this operation, and confirm
// that the socket still exists before naming an owner.
func nginxFailure(paths nginxPaths, wanted []netip.AddrPort, logStart int64, cause error) error {
	if added := nginxLogSize(paths) - logStart; added > 0 {
		log := tailFile(filepath.Join(paths.logs, "error.log"), min(added, 8192))
		for _, line := range strings.Split(log, "\n") {
			_, rest, found := strings.Cut(line, "bind() to ")
			if !found {
				continue
			}
			address, _, inUse := strings.Cut(rest, " failed (98:")
			if bind, err := netip.ParseAddrPort(address); inUse && err == nil {
				wanted = append(wanted, bind)
			}
		}
	}
	if conflict := checkNginxPorts(paths, wanted); conflict != nil {
		return conflict
	}
	return cause
}
