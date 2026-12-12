package main

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"
)

type DockerPort struct {
	Host      string `json:"host"`
	Container string `json:"container"`
}

type DockerContainerInfo struct {
	ID             string       `json:"id"`
	Name           string       `json:"name"`
	Image          string       `json:"image"`
	State          string       `json:"state"`
	Status         string       `json:"status"`
	Ports          []DockerPort `json:"ports"`
	Networks       []DockerNet  `json:"networks"`
	CPUPercent     float64      `json:"cpuPercent"`
	MemUsage       string       `json:"memUsage"`
	MemLimit       string       `json:"memLimit"`
	CreatedAt      string       `json:"createdAt"`
	ComposeProject string       `json:"composeProject,omitempty"`
	ComposeService string       `json:"composeService,omitempty"`
}

type DockerContainerDetail struct {
	ID            string        `json:"id"`
	Name          string        `json:"name"`
	Image         string        `json:"image"`
	State         string        `json:"state"`
	Platform      string        `json:"platform"`
	RestartPolicy string        `json:"restartPolicy"`
	Hostname      string        `json:"hostname,omitempty"`
	NetworkMode   string        `json:"networkMode,omitempty"`
	Entrypoint    []string      `json:"entrypoint,omitempty"`
	Cmd           []string      `json:"cmd,omitempty"`
	Env           []string      `json:"env"`
	WorkingDir    string        `json:"workingDir"`
	Networks      []DockerNet   `json:"networks"`
	Mounts        []DockerMount `json:"mounts"`
	Ports         []DockerPort  `json:"ports"`
}

type DockerNet struct {
	Name    string `json:"name"`
	IP      string `json:"ip"`
	Gateway string `json:"gateway"`
}

type DockerMount struct {
	Type        string `json:"type"`
	Source      string `json:"source"`
	Destination string `json:"destination"`
	Mode        string `json:"mode"`
}

type DockerContainerCreateRequest struct {
	Image         string   `json:"image"`
	Name          string   `json:"name,omitempty"`
	Ports         []string `json:"ports"`
	Env           []string `json:"env"`
	Volumes       []string `json:"volumes"`
	RestartPolicy string   `json:"restartPolicy"`
	Command       []string `json:"command,omitempty"`
	Entrypoint    string   `json:"entrypoint,omitempty"`
	WorkingDir    string   `json:"workingDir,omitempty"`
	Network       string   `json:"network,omitempty"`
	Hostname      string   `json:"hostname,omitempty"`
	Cpus          string   `json:"cpus,omitempty"`
	Memory        string   `json:"memory,omitempty"`
}

func dockerContainerList(args []string) ([]DockerContainerInfo, error) {
	var statsDone <-chan dockerCallResult[map[string]dockerStat]
	if !hasFlag(args, "--no-stats") {
		statsDone = asyncDockerCall(dockerStatsByName)
	}
	output, err := dockerOutput("ps", "-a", "--format", "{{json .}}")
	var stats map[string]dockerStat
	if statsDone != nil {
		result := <-statsDone
		if result.err == nil {
			stats = result.value
		}
	}
	if err != nil {
		return nil, err
	}
	containers := []DockerContainerInfo{}
	for _, row := range dockerObjectLines(output) {
		name := stringValue(row, "Names")
		stat := stats[name]
		labels := stringValue(row, "Labels")
		containers = append(containers, DockerContainerInfo{
			ID:             stringValue(row, "ID"),
			Name:           name,
			Image:          stringValue(row, "Image"),
			State:          normalizeContainerState(stringValue(row, "State")),
			Status:         stringValue(row, "Status"),
			Ports:          nonNilSlice(parseDockerPorts(stringValue(row, "Ports"))),
			Networks:       nonNilSlice(parseNetworkNames(stringValue(row, "Networks"))),
			CPUPercent:     stat.cpu,
			MemUsage:       stat.memUsage,
			MemLimit:       stat.memLimit,
			CreatedAt:      parseDockerCreatedAt(stringValue(row, "CreatedAt")),
			ComposeProject: labelValue(labels, "com.docker.compose.project"),
			ComposeService: labelValue(labels, "com.docker.compose.service"),
		})
	}
	return containers, nil
}

func dockerContainerInspect(name string) (DockerContainerDetail, error) {
	output, err := dockerOutput("inspect", name)
	if err != nil {
		return DockerContainerDetail{}, err
	}
	var items []map[string]any
	if err := json.Unmarshal([]byte(output), &items); err != nil {
		return DockerContainerDetail{}, err
	}
	if len(items) == 0 {
		return DockerContainerDetail{}, fmt.Errorf("container not found: %s", name)
	}
	item := items[0]
	config := mapValue(item, "Config")
	hostConfig := mapValue(item, "HostConfig")
	state := mapValue(item, "State")
	networkSettings := mapValue(item, "NetworkSettings")
	return DockerContainerDetail{
		ID:            stringValue(item, "Id"),
		Name:          strings.TrimPrefix(stringValue(item, "Name"), "/"),
		Image:         dockerFirstNonEmpty(stringValue(config, "Image"), stringValue(item, "Image")),
		State:         normalizeContainerState(stringValue(state, "Status")),
		Platform:      stringValue(item, "Platform"),
		RestartPolicy: restartPolicy(hostConfig),
		Hostname:      stringValue(config, "Hostname"),
		NetworkMode:   stringValue(hostConfig, "NetworkMode"),
		Entrypoint:    stringSlice(config["Entrypoint"]),
		Cmd:           stringSlice(config["Cmd"]),
		Env:           nonNilSlice(stringSlice(config["Env"])),
		WorkingDir:    stringValue(config, "WorkingDir"),
		Networks:      nonNilSlice(inspectNetworks(networkSettings)),
		Mounts:        nonNilSlice(inspectMounts(item["Mounts"])),
		Ports:         nonNilSlice(inspectPorts(networkSettings)),
	}, nil
}

func dockerContainerLogs(args []string) (map[string]string, error) {
	name := requiredArg(args, 0, "container-logs <name> --tail N")
	tail := dockerFlagValue(args[1:], "--tail", "200")
	output, err := dockerOutput("logs", "--tail", tail, name)
	return map[string]string{"logs": output}, err
}

func dockerContainerControl(args []string) (map[string]any, error) {
	name := requiredArg(args, 0, "container-control <name> --action <action>")
	action := dockerFlagValue(args[1:], "--action", "")
	allowed := map[string]bool{"start": true, "stop": true, "restart": true, "kill": true, "pause": true, "unpause": true}
	if !allowed[action] {
		return nil, fmt.Errorf("unsupported container action: %s", action)
	}
	return dockerActionResult(dockerOutput(action, name))
}

func dockerContainerDelete(args []string) (map[string]any, error) {
	name := requiredArg(args, 0, "container-delete <name>")
	dockerArgs := []string{"rm"}
	if hasFlag(args[1:], "--force") {
		dockerArgs = append(dockerArgs, "-f")
	}
	dockerArgs = append(dockerArgs, name)
	return dockerActionResult(dockerOutput(dockerArgs...))
}

func dockerContainerRun(raw string) (map[string]any, error) {
	var request DockerContainerCreateRequest
	if err := json.Unmarshal([]byte(raw), &request); err != nil {
		return nil, err
	}
	if strings.TrimSpace(request.Image) == "" {
		return nil, fmt.Errorf("image is required")
	}
	args := []string{"run", "-d"}
	if request.Name != "" {
		args = append(args, "--name", request.Name)
	}
	if request.Hostname != "" {
		args = append(args, "--hostname", request.Hostname)
	}
	if request.Network != "" {
		args = append(args, "--network", request.Network)
	}
	if request.WorkingDir != "" {
		args = append(args, "-w", request.WorkingDir)
	}
	if request.Entrypoint != "" {
		args = append(args, "--entrypoint", request.Entrypoint)
	}
	if request.Cpus != "" {
		args = append(args, "--cpus", request.Cpus)
	}
	if request.Memory != "" {
		args = append(args, "--memory", request.Memory)
	}
	for _, port := range request.Ports {
		if strings.TrimSpace(port) != "" {
			args = append(args, "-p", port)
		}
	}
	for _, env := range request.Env {
		if strings.TrimSpace(env) != "" {
			args = append(args, "-e", env)
		}
	}
	for _, volume := range request.Volumes {
		if strings.TrimSpace(volume) != "" {
			args = append(args, "-v", volume)
		}
	}
	if request.RestartPolicy != "" && request.RestartPolicy != "no" {
		args = append(args, "--restart", request.RestartPolicy)
	}
	args = append(args, request.Image)
	for _, part := range request.Command {
		if strings.TrimSpace(part) != "" {
			args = append(args, part)
		}
	}
	output, err := dockerOutput(args...)
	return map[string]any{"ok": err == nil, "id": strings.TrimSpace(output), "output": strings.TrimSpace(output)}, err
}

type dockerStat struct {
	cpu      float64
	memUsage string
	memLimit string
}

func dockerStatsByName() (map[string]dockerStat, error) {
	output, err := dockerOutput("stats", "--no-stream", "--format", "{{json .}}")
	if err != nil {
		return map[string]dockerStat{}, err
	}
	stats := map[string]dockerStat{}
	for _, line := range nonEmptyLines(output) {
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			continue
		}
		usage, limit := splitMemory(stringValue(row, "MemUsage"))
		stats[stringValue(row, "Name")] = dockerStat{
			cpu:      parsePercent(stringValue(row, "CPUPerc")),
			memUsage: usage,
			memLimit: limit,
		}
	}
	return stats, nil
}

func parseDockerPorts(value string) []DockerPort {
	ports := []DockerPort{}
	for _, part := range strings.Split(value, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		if host, container, ok := strings.Cut(part, "->"); ok {
			ports = append(ports, DockerPort{Host: host, Container: container})
		} else {
			ports = append(ports, DockerPort{Container: part})
		}
	}
	return ports
}

func parseNetworkNames(value string) []DockerNet {
	networks := []DockerNet{}
	for _, part := range strings.Split(value, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		networks = append(networks, DockerNet{Name: part})
	}
	return networks
}

func labelValue(labels string, key string) string {
	prefix := key + "="
	for _, part := range strings.Split(labels, ",") {
		part = strings.TrimSpace(part)
		if strings.HasPrefix(part, prefix) {
			return strings.TrimPrefix(part, prefix)
		}
	}
	return ""
}

func inspectPorts(networkSettings map[string]any) []DockerPort {
	rawPorts, _ := networkSettings["Ports"].(map[string]any)
	ports := []DockerPort{}
	for container, bindings := range rawPorts {
		items, ok := bindings.([]any)
		if !ok || len(items) == 0 {
			ports = append(ports, DockerPort{Container: container})
			continue
		}
		for _, item := range items {
			binding, _ := item.(map[string]any)
			host := strings.Trim(strings.Join([]string{stringValue(binding, "HostIp"), stringValue(binding, "HostPort")}, ":"), ":")
			ports = append(ports, DockerPort{Host: host, Container: container})
		}
	}
	return ports
}

func inspectNetworks(networkSettings map[string]any) []DockerNet {
	rawNetworks, _ := networkSettings["Networks"].(map[string]any)
	networks := []DockerNet{}
	for name, raw := range rawNetworks {
		row, _ := raw.(map[string]any)
		networks = append(networks, DockerNet{
			Name:    name,
			IP:      stringValue(row, "IPAddress"),
			Gateway: stringValue(row, "Gateway"),
		})
	}
	return networks
}

func inspectMounts(value any) []DockerMount {
	items, _ := value.([]any)
	mounts := []DockerMount{}
	for _, item := range items {
		row, _ := item.(map[string]any)
		mounts = append(mounts, DockerMount{
			Type:        stringValue(row, "Type"),
			Source:      stringValue(row, "Source"),
			Destination: stringValue(row, "Destination"),
			Mode:        dockerFirstNonEmpty(stringValue(row, "Mode"), stringValue(row, "RW")),
		})
	}
	return mounts
}

func restartPolicy(hostConfig map[string]any) string {
	policy := mapValue(hostConfig, "RestartPolicy")
	return dockerFirstNonEmpty(stringValue(policy, "Name"), "no")
}

func parsePercent(value string) float64 {
	value = strings.TrimSuffix(strings.TrimSpace(value), "%")
	parsed, _ := strconv.ParseFloat(value, 64)
	return parsed
}

func splitMemory(value string) (string, string) {
	before, after, ok := strings.Cut(value, "/")
	if !ok {
		return strings.TrimSpace(value), ""
	}
	return strings.TrimSpace(before), strings.TrimSpace(after)
}

func parseDockerCreatedAt(value string) string {
	if value == "" {
		return ""
	}
	for _, layout := range []string{"2006-01-02 15:04:05 -0700 MST", time.RFC3339Nano, time.RFC3339} {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed.UTC().Format(time.RFC3339)
		}
	}
	return value
}

func normalizeContainerState(value string) string {
	switch strings.ToLower(value) {
	case "running", "paused", "restarting", "exited", "dead", "created":
		return strings.ToLower(value)
	default:
		return dockerFirstNonEmpty(strings.ToLower(value), "created")
	}
}
