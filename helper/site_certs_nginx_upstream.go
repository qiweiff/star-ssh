package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const (
	unconfiguredUpstreamRevision = "absent"
	managedUpstreamPrefix        = "# star-ssh managed upstream\n# revision: "
	managedUpstreamFilePrefix    = "_star-ssh-upstream-"
	roundRobinUpstreamAlgorithm  = "round_robin"
	nginxSiteInclude             = "include conf.d/*.conf;"
)

var (
	nginxUpstreamName = regexp.MustCompile("^[a-z][a-z0-9_-]{0,62}$")
	upstreamDNSLabel  = regexp.MustCompile("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$")
)

type nginxUpstreamState struct {
	Name      string   `json:"name"`
	Exists    bool     `json:"exists"`
	Revision  string   `json:"revision"`
	Algorithm string   `json:"algorithm"`
	Servers   []string `json:"servers"`
}

type nginxUpstreamApplyResult struct {
	Previous        nginxUpstreamState `json:"previous"`
	Current         nginxUpstreamState `json:"current"`
	NginxPID        int                `json:"nginxPid"`
	ReloadRequested bool               `json:"reloadRequested"`
}

type nginxUpstreamOptions struct {
	name             string
	algorithm        string
	servers          []string
	expectedRevision string
	allowStopped     bool
}

func handleNginxUpstream(args []string) {
	if len(args) == 0 || !slices.Contains([]string{"list", "status", "apply", "delete"}, args[0]) {
		fail(2, "usage: star-ssh-helper site-certs nginx upstream <list|status|apply|delete> [--name NAME] [--algorithm METHOD] [--server HOST:PORT[,WEIGHT] ...] [--expected-revision REVISION] [--allow-stopped]")
	}
	options, err := parseNginxUpstreamOptions(args[0], args[1:])
	if err != nil {
		fail(2, err.Error())
	}
	paths := mustNginxPaths()
	switch args[0] {
	case "list":
		states, err := listNginxUpstreams(paths)
		writeSiteCertsResult(states, err)
	case "status":
		state, err := nginxUpstreamStatus(paths, options.name)
		writeSiteCertsResult(state, err)
	case "apply":
		result, err := applyNginxUpstream(paths, options)
		writeSiteCertsResult(result, err)
	case "delete":
		result, err := deleteNginxUpstream(paths, options)
		writeSiteCertsResult(result, err)
	}
}

func parseNginxUpstreamOptions(action string, args []string) (nginxUpstreamOptions, error) {
	var options nginxUpstreamOptions
	flags := flag.NewFlagSet("nginx upstream "+action, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.Bool("json", false, "emit JSON")
	if action != "list" {
		flags.StringVar(&options.name, "name", "", "managed upstream name")
	}
	if action == "apply" || action == "delete" {
		flags.StringVar(&options.expectedRevision, "expected-revision", "", "current revision or absent")
	}
	if action == "apply" {
		flags.BoolVar(&options.allowStopped, "allow-stopped", false, "validate and save even when Nginx is stopped")
		flags.StringVar(&options.algorithm, "algorithm", "", "round_robin, least_conn, or ip_hash")
		flags.Func("server", "backend HOST:PORT with optional ,WEIGHT (repeat for multiple backends)", func(value string) error {
			server, err := normalizeUpstreamNode(value)
			if err != nil {
				return err
			}
			if hasUpstreamNode(options.servers, server) {
				return fmt.Errorf("duplicate upstream server %q", server)
			}
			options.servers = append(options.servers, server)
			return nil
		})
	}
	if err := flags.Parse(args); err != nil {
		return options, err
	}
	if flags.NArg() != 0 {
		return options, fmt.Errorf("unexpected argument %q", flags.Arg(0))
	}
	if action != "list" && !nginxUpstreamName.MatchString(options.name) {
		return options, fmt.Errorf("--name must start with a lowercase letter and contain at most 63 lowercase letters, digits, underscores or hyphens")
	}
	if action == "apply" && len(options.servers) == 0 {
		return options, fmt.Errorf("apply requires at least one --server")
	}
	if options.algorithm != "" && !isUpstreamAlgorithm(options.algorithm) {
		return options, fmt.Errorf("unknown upstream algorithm %q", options.algorithm)
	}
	return options, nil
}

func isUpstreamAlgorithm(algorithm string) bool {
	return algorithm == roundRobinUpstreamAlgorithm || algorithm == "least_conn" || algorithm == "ip_hash"
}

func normalizeUpstreamNode(value string) (string, error) {
	address, weight, weighted := strings.Cut(value, ",")
	server, err := normalizeUpstreamServer(strings.TrimSpace(address))
	if err != nil || !weighted {
		return server, err
	}
	n, err := strconv.ParseUint(strings.TrimSpace(weight), 10, 16)
	if err != nil || n == 0 {
		return "", fmt.Errorf("invalid upstream weight %q", weight)
	}
	if n == 1 {
		return server, nil
	}
	return server + "," + strconv.FormatUint(n, 10), nil
}

func hasUpstreamNode(servers []string, candidate string) bool {
	address, _, _ := strings.Cut(candidate, ",")
	return slices.ContainsFunc(servers, func(server string) bool {
		existing, _, _ := strings.Cut(server, ",")
		return existing == address
	})
}

func normalizeUpstreamServer(value string) (string, error) {
	host, portText, err := net.SplitHostPort(value)
	if err != nil {
		return "", fmt.Errorf("expected a backend address in HOST:PORT form: %w", err)
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil || port == 0 {
		return "", fmt.Errorf("invalid upstream port %q", portText)
	}
	if ip, err := netip.ParseAddr(host); err == nil && ip.Zone() == "" {
		return net.JoinHostPort(ip.Unmap().String(), strconv.FormatUint(port, 10)), nil
	}
	host = strings.ToLower(host)
	dnsName := strings.TrimSuffix(host, ".")
	if len(dnsName) > 253 {
		return "", fmt.Errorf("invalid upstream hostname %q", host)
	}
	for _, label := range strings.Split(dnsName, ".") {
		if !upstreamDNSLabel.MatchString(label) {
			return "", fmt.Errorf("invalid upstream hostname %q", host)
		}
	}
	return net.JoinHostPort(host, strconv.FormatUint(port, 10)), nil
}

func nginxUpstreamConfigPath(paths nginxPaths, name string) string {
	// Website IDs cannot start with an underscore.
	return filepath.Join(paths.confD, managedUpstreamFilePrefix+name+".conf")
}

func listNginxUpstreams(paths nginxPaths) ([]nginxUpstreamState, error) {
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	states := []nginxUpstreamState{}
	entries, err := os.ReadDir(paths.confD)
	if errors.Is(err, os.ErrNotExist) {
		return states, nil
	}
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		stem, hasPrefix := strings.CutPrefix(entry.Name(), managedUpstreamFilePrefix)
		name, hasSuffix := strings.CutSuffix(stem, ".conf")
		if !hasPrefix || !hasSuffix || !nginxUpstreamName.MatchString(name) {
			continue
		}
		state, _, err := readNginxUpstream(nginxUpstreamConfigPath(paths, name), name)
		if err != nil {
			return nil, err
		}
		if state.Exists {
			states = append(states, state)
		}
	}
	return states, nil
}

func nginxUpstreamStatus(paths nginxPaths, name string) (nginxUpstreamState, error) {
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return nginxUpstreamState{}, err
	}
	defer lock.Close()

	state, _, err := readNginxUpstream(nginxUpstreamConfigPath(paths, name), name)
	return state, err
}

func readNginxUpstream(path, name string) (nginxUpstreamState, []byte, error) {
	state := nginxUpstreamState{Name: name, Revision: unconfiguredUpstreamRevision, Algorithm: roundRobinUpstreamAlgorithm, Servers: []string{}}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return state, nil, nil
	}
	if err != nil {
		return state, nil, err
	}
	if !info.Mode().IsRegular() {
		return state, nil, fmt.Errorf("upstream config %s is not a regular file", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return state, nil, err
	}

	header, ok := strings.CutPrefix(string(data), managedUpstreamPrefix)
	revision, body, hasRevision := strings.Cut(header, "\n")
	serverBlock, hasBlock := strings.CutPrefix(body, "upstream "+name+" {\n")
	serverBlock, hasEnd := strings.CutSuffix(serverBlock, "\n}\n")
	revisionBytes, revisionErr := hex.DecodeString(revision)
	if !ok || !hasRevision || !hasBlock || !hasEnd || revisionErr != nil || len(revisionBytes) != 16 {
		return state, nil, fmt.Errorf("upstream config %s was not generated by the helper", path)
	}
	lines := strings.Split(serverBlock, "\n")
	if len(lines) > 1 && (lines[0] == "    least_conn;" || lines[0] == "    ip_hash;") {
		state.Algorithm = strings.TrimSuffix(strings.TrimSpace(lines[0]), ";")
		lines = lines[1:]
	}
	for _, line := range lines {
		server := strings.TrimSuffix(strings.TrimPrefix(line, "    server "), ";")
		normalized, err := normalizeUpstreamNode(strings.Replace(server, " weight=", ",", 1))
		if err != nil || line != renderUpstreamNode(normalized) || hasUpstreamNode(state.Servers, normalized) {
			return state, nil, fmt.Errorf("upstream config %s contains an unmanaged server entry", path)
		}
		state.Servers = append(state.Servers, normalized)
	}
	state.Exists = true
	state.Revision = revision
	return state, data, nil
}

func renderUpstreamNode(server string) string {
	return "    server " + strings.Replace(server, ",", " weight=", 1) + ";"
}

func renderNginxUpstream(state nginxUpstreamState) []byte {
	var config strings.Builder
	fmt.Fprintf(&config, "%s%s\nupstream %s {\n", managedUpstreamPrefix, state.Revision, state.Name)
	if state.Algorithm != "" && state.Algorithm != roundRobinUpstreamAlgorithm {
		fmt.Fprintf(&config, "    %s;\n", state.Algorithm)
	}
	for _, server := range state.Servers {
		config.WriteString(renderUpstreamNode(server) + "\n")
	}
	config.WriteString("}\n")
	return []byte(config.String())
}

func applyNginxUpstream(paths nginxPaths, options nginxUpstreamOptions) (nginxUpstreamApplyResult, error) {
	var result nginxUpstreamApplyResult
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return result, err
	}
	defer lock.Close()

	pid, running := readRunningNginxPID(paths.pid)
	if !running && !options.allowStopped {
		return result, fmt.Errorf("StarSSH Nginx is not running (PID file: %s)", paths.pid)
	}
	path := nginxUpstreamConfigPath(paths, options.name)
	previous, original, err := readNginxUpstream(path, options.name)
	if err != nil {
		return result, err
	}
	if options.expectedRevision != "" && options.expectedRevision != previous.Revision {
		return result, fmt.Errorf("upstream revision conflict: expected %s, found %s", options.expectedRevision, previous.Revision)
	}
	current := previous
	algorithm := options.algorithm
	if algorithm == "" {
		algorithm = previous.Algorithm
	}
	changed := algorithm != previous.Algorithm || !slices.Equal(previous.Servers, options.servers)
	if changed {
		var revision [16]byte
		if _, err := rand.Read(revision[:]); err != nil {
			return result, fmt.Errorf("generate upstream revision: %w", err)
		}
		current = nginxUpstreamState{
			Name: options.name, Exists: true,
			Revision: hex.EncodeToString(revision[:]), Algorithm: algorithm, Servers: options.servers,
		}
		if err := publishNginxUpstream(paths, path, renderNginxUpstream(current)); err != nil {
			return result, err
		}
	} else if err := testNginxConfig(paths); err != nil {
		return result, err
	}

	// Re-request a reload on retries. An earlier process may have stopped after publishing the file.
	if running {
		if err := signalNginx(paths, "reload"); err != nil {
			if changed {
				if restoreErr := restoreNginxUpstream(path, original); restoreErr != nil {
					return result, errors.Join(err, fmt.Errorf("restore previous upstream config: %w", restoreErr))
				}
			}
			return result, err
		}
	}
	return nginxUpstreamApplyResult{
		Previous: previous, Current: current, NginxPID: pid, ReloadRequested: running,
	}, nil
}

func deleteNginxUpstream(paths nginxPaths, options nginxUpstreamOptions) (nginxUpstreamApplyResult, error) {
	var result nginxUpstreamApplyResult
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return result, err
	}
	defer lock.Close()

	path := nginxUpstreamConfigPath(paths, options.name)
	previous, original, err := readNginxUpstream(path, options.name)
	if err != nil {
		return result, err
	}
	if options.expectedRevision != "" && options.expectedRevision != previous.Revision {
		return result, fmt.Errorf("upstream revision conflict: expected %s, found %s", options.expectedRevision, previous.Revision)
	}
	if !previous.Exists {
		return nginxUpstreamApplyResult{Previous: previous, Current: previous}, nil
	}
	websites, err := readWebsiteRecords(filepath.Join(filepath.Dir(paths.root), dataLayout.Persistent.Websites))
	if err != nil {
		return result, err
	}
	for _, website := range websites {
		target, _, _ := strings.Cut(strings.TrimPrefix(website.Target, "http://"), "/")
		if website.Type == "proxy" && strings.EqualFold(target, options.name) {
			return result, fmt.Errorf("网站 %s 正在使用负载均衡组 %s，请先修改网站的后端地址", website.Name, options.name)
		}
	}
	if err := testNginxUpstreamCandidate(paths, path, ""); err != nil {
		return result, err
	}
	if err := os.Remove(path); err != nil {
		return result, err
	}
	pid, running := readRunningNginxPID(paths.pid)
	if running {
		if err := signalNginx(paths, "reload"); err != nil {
			if restoreErr := restoreNginxUpstream(path, original); restoreErr != nil {
				return result, errors.Join(err, fmt.Errorf("restore previous upstream config: %w", restoreErr))
			}
			return result, err
		}
	}
	return nginxUpstreamApplyResult{
		Previous: previous,
		Current: nginxUpstreamState{
			Name: options.name, Revision: unconfiguredUpstreamRevision, Algorithm: roundRobinUpstreamAlgorithm, Servers: []string{},
		},
		NginxPID: pid, ReloadRequested: running,
	}, nil
}

func publishNginxUpstream(paths nginxPaths, path string, data []byte) error {
	candidate, err := stageFile(paths.confD, data)
	if err != nil {
		return fmt.Errorf("stage upstream config: %w", err)
	}
	defer os.Remove(candidate)

	if err := testNginxUpstreamCandidate(paths, path, candidate); err != nil {
		return err
	}
	if err := os.Rename(candidate, path); err != nil {
		return fmt.Errorf("publish upstream config: %w", err)
	}
	return nil
}

// Validate the candidate alongside the existing sites before exposing it to any reload.
func testNginxUpstreamCandidate(paths nginxPaths, path, candidate string) error {
	base, err := os.ReadFile(paths.conf)
	if err != nil {
		return err
	}
	before, after, ok := strings.Cut(string(base), nginxSiteInclude)
	if !ok {
		return fmt.Errorf("StarSSH Nginx config is missing %q", nginxSiteInclude)
	}
	entries, err := os.ReadDir(paths.confD)
	if err != nil {
		return err
	}
	var configs []string
	if candidate != "" {
		configs = append(configs, path)
	}
	for _, entry := range entries {
		file := filepath.Join(paths.confD, entry.Name())
		if file != path && !strings.HasPrefix(entry.Name(), ".") && strings.HasSuffix(entry.Name(), ".conf") {
			configs = append(configs, file)
		}
	}
	slices.Sort(configs)
	if candidate == "" {
		name := strings.TrimSuffix(strings.TrimPrefix(filepath.Base(path), managedUpstreamFilePrefix), ".conf")
		if err := checkUpstreamProxyReferences(paths.conf, base, configs, name); err != nil {
			return err
		}
	}
	var includes strings.Builder
	for _, file := range configs {
		if file == path {
			file = candidate
		}
		fmt.Fprintf(&includes, "include %s;\n", nginxQuote(file))
	}
	checkConfig, err := stageFile(filepath.Dir(paths.conf), []byte(before+includes.String()+after))
	if err != nil {
		return fmt.Errorf("stage Nginx config for validation: %w", err)
	}
	defer os.Remove(checkConfig)
	return testNginxConfigFile(paths.bin, paths.root, checkConfig)
}

func checkUpstreamProxyReferences(mainPath string, main []byte, configs []string, name string) error {
	reference := regexp.MustCompile(`(?mi)(?:^|[;{}])\s*proxy_pass\s+["']?https?://` + regexp.QuoteMeta(name) + `(?:/|[;"'\s])`)
	if reference.Match(main) {
		return fmt.Errorf("配置 %s 正在引用负载均衡组 %s", mainPath, name)
	}
	for _, path := range configs {
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if reference.Match(data) {
			return fmt.Errorf("配置 %s 正在引用负载均衡组 %s", path, name)
		}
	}
	return nil
}

func restoreNginxUpstream(path string, original []byte) error {
	if original == nil {
		return os.Remove(path)
	}
	file, err := stageFile(filepath.Dir(path), original)
	if err != nil {
		return err
	}
	defer os.Remove(file)
	return os.Rename(file, path)
}
