package main

import (
	"context"
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

type dockerWebsitePort struct {
	Port      uint16 `json:"port"`
	Listening bool   `json:"listening"`
}

func dockerWebsitePortsCommand(args []string) ([]dockerWebsitePort, error) {
	client := dockerWebsiteClient(dockerWebsiteSocket)
	defer client.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return discoverDockerWebsitePorts(ctx, client, flagValue(args, "--container"), flagValue(args, "--docker-network"))
}

func discoverDockerWebsitePorts(ctx context.Context, client *http.Client, name, network string) ([]dockerWebsitePort, error) {
	container, err := inspectDockerWebsiteContainer(ctx, client, strings.TrimSpace(name))
	if err != nil {
		return nil, err
	}
	ports := make(map[uint16]bool)
	for value := range container.Config.ExposedPorts {
		port, tcp := strings.CutSuffix(value, "/tcp")
		if number, err := strconv.ParseUint(port, 10, 16); tcp && err == nil && number > 0 {
			ports[uint16(number)] = false
		}
	}
	var addresses []netip.Addr
	for name, endpoint := range container.NetworkSettings.Networks {
		if ip := endpoint.ip(); (network == "" || name == network) && ip.IsValid() {
			addresses = append(addresses, ip)
		}
	}
	if dir := dockerWebsiteProcNetDir(container.State.Pid, container.NetworkSettings.SandboxKey); dir != "" && len(addresses) > 0 {
		for _, port := range dockerWebsiteListeningPorts(dir, addresses) {
			ports[port] = true
		}
	}
	result := make([]dockerWebsitePort, 0, len(ports))
	for port, listening := range ports {
		result = append(result, dockerWebsitePort{port, listening})
	}
	slices.SortFunc(result, func(a, b dockerWebsitePort) int {
		if a.Listening != b.Listening {
			if a.Listening {
				return -1
			}
			return 1
		}
		return int(a.Port) - int(b.Port)
	})
	return result, nil
}

func dockerWebsiteProcNetDir(pid int, sandbox string) string {
	if pid <= 0 || !filepath.IsAbs(sandbox) {
		return ""
	}
	process := fmt.Sprintf("/proc/%d", pid)
	namespace, err := os.Stat(filepath.Join(process, "ns", "net"))
	if err != nil {
		return ""
	}
	// A daemon behind a local proxy can report a PID from a different Linux host.
	if expected, err := os.Stat(sandbox); err == nil && os.SameFile(namespace, expected) {
		return filepath.Join(process, "net")
	}
	return ""
}

func dockerWebsiteListeningPorts(dir string, addresses []netip.Addr) []uint16 {
	sockets := make(map[string][]ProcessPortInfo)
	readSocketPortFile(sockets, filepath.Join(dir, "tcp"), "tcp", false)
	readSocketPortFile(sockets, filepath.Join(dir, "tcp6"), "tcp", true)
	var ports []uint16
	for _, listeners := range sockets {
		for _, socket := range listeners {
			binding, err := netip.ParseAddr(socket.Address)
			if err != nil {
				continue
			}
			binding = binding.Unmap()
			if slices.ContainsFunc(addresses, func(address netip.Addr) bool {
				// An IPv6 wildcard may accept IPv4 too. The TCP probe verifies actual reachability.
				return binding == address || binding.IsUnspecified() && (binding.Is6() || address.Is4())
			}) {
				ports = append(ports, socket.Port)
			}
		}
	}
	return ports
}
