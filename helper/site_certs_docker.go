package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	dockerWebsiteMode          = "docker"
	dockerWebsiteSocket        = "/var/run/docker.sock"
	dockerWebsiteRuntime       = "/run/star-ssh-nginx-docker"
	dockerWebsiteCheckInterval = 60 * time.Second
)

var dockerWebsiteName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)

type dockerWebsiteNetwork struct {
	NetworkID         string
	IPAddress         string
	GlobalIPv6Address string
}

type dockerWebsiteNetworks struct {
	Networks   map[string]dockerWebsiteNetwork
	SandboxKey string
}

type dockerWebsiteContainer struct {
	Name  string
	State struct {
		Running bool
		Pid     int
	}
	Config          struct{ ExposedPorts map[string]json.RawMessage }
	NetworkSettings dockerWebsiteNetworks
}

func dockerWebsiteClient(socket string) *http.Client {
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	return &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socket)
		},
		MaxIdleConns:    2,
		IdleConnTimeout: 15 * time.Second,
	}}
}

func dockerWebsiteGet(ctx context.Context, client *http.Client, path string, result any) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	response, err := dockerWebsiteRequest(ctx, client, path)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	return json.NewDecoder(response.Body).Decode(result)
}

func dockerWebsiteRequest(ctx context.Context, client *http.Client, path string) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker"+path, nil)
	if err != nil {
		return nil, err
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		return nil, fmt.Errorf("Docker %s: HTTP %d", request.URL.Path, response.StatusCode)
	}
	return response, nil
}

func parseDockerWebsiteTarget(target string) (string, string, error) {
	name, port, explicit := strings.Cut(strings.TrimSpace(target), ":")
	if !dockerWebsiteName.MatchString(name) {
		return "", "", fmt.Errorf("请输入有效的 Docker 容器名")
	}
	if !explicit || port == "" {
		return "", "", fmt.Errorf("请选择或输入容器内部端口，格式为 容器名:内部端口")
	}
	number, err := strconv.ParseUint(port, 10, 16)
	if err != nil || number == 0 {
		return "", "", fmt.Errorf("Docker 容器内部端口必须在 1–65535 之间")
	}
	return name, strconv.FormatUint(number, 10), nil
}

func inspectDockerWebsiteContainer(ctx context.Context, client *http.Client, name string) (dockerWebsiteContainer, error) {
	var container dockerWebsiteContainer
	if !dockerWebsiteName.MatchString(name) {
		return container, fmt.Errorf("请输入有效的 Docker 容器名")
	}
	if err := dockerWebsiteGet(ctx, client, "/containers/"+url.PathEscape(name)+"/json", &container); err != nil {
		return container, fmt.Errorf("无法查询本机 Docker 容器 %s: %w", name, err)
	}
	if container.Name != "/"+name || !container.State.Running {
		return container, fmt.Errorf("找不到正在运行的 Docker 容器 %s，请使用完整容器名", name)
	}
	return container, nil
}

func resolveDockerWebsite(ctx context.Context, client *http.Client, target, network string) (string, string, string, error) {
	name, port, err := parseDockerWebsiteTarget(target)
	if err != nil {
		return "", "", "", err
	}
	container, err := inspectDockerWebsiteContainer(ctx, client, name)
	if err != nil {
		return "", "", "", err
	}

	var chosenNetwork, address string
	for networkName, endpoint := range container.NetworkSettings.Networks {
		if network != "" && network != networkName {
			continue
		}
		candidate := endpoint.address(port)
		if candidate == "" || endpoint.NetworkID == "" {
			continue
		}
		var detail struct{ Driver string }
		if err := dockerWebsiteGet(ctx, client, "/networks/"+url.PathEscape(endpoint.NetworkID), &detail); err != nil {
			return "", "", "", fmt.Errorf("无法查询 Docker 网络 %s: %w", networkName, err)
		}
		if detail.Driver != "bridge" {
			continue
		}
		if chosenNetwork != "" {
			return "", "", "", fmt.Errorf("容器连接了多个桥接网络，请填写 Docker 网络名称")
		}
		chosenNetwork, address = networkName, candidate
	}
	if address == "" {
		return "", "", "", fmt.Errorf("容器在所选 Docker 桥接网络中没有可用地址")
	}
	return name + ":" + port, chosenNetwork, address, nil
}

func (network dockerWebsiteNetwork) address(port string) string {
	if ip := network.ip(); ip.IsValid() {
		return net.JoinHostPort(ip.String(), port)
	}
	return ""
}

func (network dockerWebsiteNetwork) ip() netip.Addr {
	for _, raw := range []string{network.IPAddress, network.GlobalIPv6Address} {
		if ip, err := netip.ParseAddr(raw); err == nil && ip.IsGlobalUnicast() && ip.Zone() == "" {
			return ip.Unmap()
		}
	}
	return netip.Addr{}
}

func probeDockerWebsite(ctx context.Context, address string) bool {
	return probeWebsiteAddress(ctx, address, 500*time.Millisecond).Reachable
}

func (record WebsiteRecord) usesDockerBackend() bool {
	return record.Type == "proxy" && record.BackendMode == dockerWebsiteMode
}

func dockerWebsiteUpstream(name string) string {
	hash := sha256.Sum256([]byte(name))
	return fmt.Sprintf("_star_ssh_docker_%x", hash[:16])
}

func dockerWebsiteAddressFile(runtime, name string) string {
	return filepath.Join(runtime, dockerWebsiteUpstream(name), "backend.inc")
}

func renderDockerWebsiteUpstream(runtime, name string) string {
	upstream := dockerWebsiteUpstream(name)
	include := filepath.Join(runtime, upstream, "*.inc")
	return fmt.Sprintf("upstream %s {\n    server 127.0.0.1:1 down;\n    include %s;\n}\n\n", upstream, nginxQuote(include))
}

func dockerWebsiteServer(address string) []byte {
	return []byte("    server " + address + ";\n")
}

var dockerWebsiteService = managedService{
	name: "star-ssh-nginx-docker", description: "StarSSH Docker website backend sync",
	start: "site-certs website watch-docker", after: "docker", enableOnStart: true,
}

func startDockerWebsiteService() error {
	return hostServices.start(dockerWebsiteService)
}

func stopDockerWebsiteService() error {
	return hostServices.remove(dockerWebsiteService)
}

func dockerWebsiteRecords(paths nginxPaths) ([]WebsiteRecord, error) {
	records, err := readWebsiteRecords(filepath.Join(filepath.Dir(paths.root), dataLayout.Persistent.Websites))
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(records, func(record WebsiteRecord) bool { return !record.usesDockerBackend() }), nil
}

func removeDockerWebsiteBinding(paths nginxPaths, name string) error {
	addressPath := dockerWebsiteAddressFile(paths.dockerRuntime, name)
	removeErr := writeOptionalFile(addressPath, nil)
	_ = os.Remove(filepath.Dir(addressPath))
	return errors.Join(removeErr, stopUnusedDockerWebsiteService(paths))
}

func stopUnusedDockerWebsiteService(paths nginxPaths) error {
	records, err := dockerWebsiteRecords(paths)
	if err == nil && len(records) == 0 {
		err = stopDockerWebsiteService()
	}
	return err
}

func watchDockerWebsites(paths nginxPaths) error {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	client := dockerWebsiteClient(dockerWebsiteSocket)
	defer client.CloseIdleConnections()
	wake := make(chan struct{}, 1)
	go watchDockerWebsiteEvents(ctx, client, wake, dockerWebsiteEventFilter(paths))
	ticker := time.NewTicker(dockerWebsiteCheckInterval)
	defer ticker.Stop()
	initial := true
	retryDelay := 2 * time.Second
	for {
		active, pending, err := syncDockerWebsites(ctx, client, paths, initial)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Docker backend sync: %v\n", err)
		} else if !active {
			return nil
		} else {
			initial = false
		}
		var retry <-chan time.Time
		var timer *time.Timer
		if pending || err != nil {
			timer = time.NewTimer(retryDelay)
			retry = timer.C
		} else {
			retryDelay = 2 * time.Second
		}
		select {
		case <-wake:
			retryDelay = 2 * time.Second
			time.Sleep(250 * time.Millisecond)
			select {
			case <-wake:
			default:
			}
		case <-ticker.C:
		case <-retry:
			retryDelay = min(retryDelay*2, 30*time.Second)
		}
		if timer != nil {
			timer.Stop()
		}
	}
}

type dockerWebsiteEvent struct {
	Type   string
	Action string
	Actor  struct {
		Attributes map[string]string
	}
}

func dockerWebsiteEventFilter(paths nginxPaths) func(dockerWebsiteEvent) bool {
	var lastChange time.Time
	var containers, networks map[string]bool
	stateDir := filepath.Join(filepath.Dir(paths.root), dataLayout.Persistent.Websites)
	return func(event dockerWebsiteEvent) bool {
		info, err := os.Stat(stateDir)
		if err != nil {
			return true
		}
		if !lastChange.Equal(info.ModTime()) {
			records, err := dockerWebsiteRecords(paths)
			if err != nil {
				return true
			}
			containers, networks = make(map[string]bool), make(map[string]bool)
			for _, record := range records {
				name, _, _ := strings.Cut(record.Target, ":")
				containers[name] = true
				networks[record.DockerNetwork] = true
			}
			// Two directory mutations within the filesystem clock tick can share an mtime.
			// Cache the scope only after the observed timestamp is older than that tick.
			lastChange = time.Time{}
			if time.Since(info.ModTime()) >= 2*time.Second {
				lastChange = info.ModTime()
			}
		}
		name := strings.TrimPrefix(event.Actor.Attributes["name"], "/")
		if name == "" || event.Action == "rename" {
			return true // Older event payloads may omit the old name or network name.
		}
		if event.Type == "network" {
			return networks[name]
		}
		return containers[name]
	}
}

func watchDockerWebsiteEvents(ctx context.Context, client *http.Client, wake chan<- struct{}, relevant func(dockerWebsiteEvent) bool) {
	filters := url.Values{"filters": {`{"type":["container","network"],"event":["start","die","stop","destroy","rename","connect","disconnect"]}`}}
	queue := func() {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
	for ctx.Err() == nil {
		response, err := dockerWebsiteRequest(ctx, client, "/events?"+filters.Encode())
		if err == nil {
			queue() // Recheck after connecting so events missed during an outage are recovered.
			decoder := json.NewDecoder(response.Body)
			for {
				var event dockerWebsiteEvent
				if err := decoder.Decode(&event); err != nil {
					break
				}
				if relevant(event) {
					queue()
				}
			}
			response.Body.Close()
			queue()
		}
		select {
		case <-ctx.Done():
		case <-time.After(2 * time.Second):
		}
	}
}

func syncDockerWebsites(ctx context.Context, client *http.Client, paths nginxPaths, initial bool) (bool, bool, error) {
	records, err := dockerWebsiteRecords(paths)
	if err != nil || len(records) == 0 {
		return false, false, err
	}
	addressBySite, err := listDockerWebsiteAddresses(ctx, client, records)
	// Keep watching when Docker restarts. Boot ordering alone cannot ensure its
	// socket is present for the whole lifetime of the service.
	socketMissing := errors.Is(err, os.ErrNotExist)
	if err != nil && !socketMissing {
		return true, false, err
	}
	ready := make(map[string]bool)
	pending := socketMissing
	updates := make([]dockerWebsiteUpdate, 0, len(records))
	for _, record := range records {
		file := dockerWebsiteAddressFile(paths.dockerRuntime, record.Name)
		previous, err := readOptionalFile(file)
		if err != nil {
			return true, false, err
		}
		address := addressBySite[record.Name]
		var desired []byte
		if address != "" {
			desired = dockerWebsiteServer(address)
			if !bytes.Equal(previous, desired) {
				if _, checked := ready[address]; !checked {
					ready[address] = probeDockerWebsite(ctx, address)
				}
				if !ready[address] {
					desired = nil
					pending = true
				}
			}
		}
		if !bytes.Equal(previous, desired) {
			updates = append(updates, dockerWebsiteUpdate{record: record, previous: previous, desired: desired})
		}
	}
	return true, pending, applyDockerWebsiteUpdates(paths, updates, initial)
}

func listDockerWebsiteAddresses(ctx context.Context, client *http.Client, records []WebsiteRecord) (map[string]string, error) {
	type backend struct{ site, network, port string }
	byContainer := make(map[string][]backend)
	for _, record := range records {
		name, port, err := parseDockerWebsiteTarget(record.Target)
		if err != nil {
			return nil, fmt.Errorf("invalid Docker backend target for website %s: %w", record.Name, err)
		}
		byContainer["/"+name] = append(byContainer["/"+name], backend{record.Name, record.DockerNetwork, port})
	}
	names := make([]string, 0, len(byContainer))
	for name := range byContainer {
		names = append(names, "^/?"+regexp.QuoteMeta(strings.TrimPrefix(name, "/"))+"$")
	}
	filters, _ := json.Marshal(map[string][]string{"name": names, "status": {"running"}})
	query := url.Values{"filters": {string(filters)}}
	var containers []struct {
		Names           []string
		NetworkSettings dockerWebsiteNetworks
	}
	if err := dockerWebsiteGet(ctx, client, "/containers/json?"+query.Encode(), &containers); err != nil {
		return nil, err
	}
	addresses := make(map[string]string)
	for _, container := range containers {
		for _, name := range container.Names {
			for _, backend := range byContainer[name] {
				addresses[backend.site] = container.NetworkSettings.Networks[backend.network].address(backend.port)
			}
		}
	}
	return addresses, nil
}

type dockerWebsiteUpdate struct {
	record   WebsiteRecord
	previous []byte
	desired  []byte
}

func applyDockerWebsiteUpdates(paths nginxPaths, updates []dockerWebsiteUpdate, reloadOnStart bool) (result error) {
	if len(updates) == 0 && !reloadOnStart {
		return nil
	}
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return err
	}
	defer lock.Close()
	var written []dockerWebsiteUpdate
	defer func() {
		if result != nil {
			for _, update := range written {
				file := dockerWebsiteAddressFile(paths.dockerRuntime, update.record.Name)
				result = errors.Join(result, writeDockerWebsiteFile(file, update.previous))
			}
		}
	}()
	for _, update := range updates {
		name := update.record.Name
		recordPath := filepath.Join(filepath.Dir(paths.root), dataLayout.Persistent.Websites, name+".json")
		current, err := readWebsiteRecordFile(recordPath)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if !current.usesDockerBackend() || current.Target != update.record.Target || current.DockerNetwork != update.record.DockerNetwork {
			continue
		}
		file := dockerWebsiteAddressFile(paths.dockerRuntime, name)
		data, err := readOptionalFile(file)
		if err != nil {
			return err
		}
		if !bytes.Equal(data, update.previous) {
			continue
		}
		if err := writeDockerWebsiteFile(file, update.desired); err != nil {
			return err
		}
		written = append(written, update)
	}
	if len(written) == 0 && !reloadOnStart {
		return nil
	}
	if _, running := readRunningNginxPID(paths.pid); !running {
		return nil
	}
	if err := testNginxConfig(paths); err != nil {
		return err
	}
	return signalNginx(paths, "reload")
}

func readOptionalFile(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return data, err
}

func writeDockerWebsiteFile(path string, data []byte) error {
	if data != nil {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return err
		}
	}
	return writeOptionalFile(path, data)
}

func writeOptionalFile(path string, data []byte) error {
	if data == nil {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	return restoreNginxUpstream(path, data)
}
