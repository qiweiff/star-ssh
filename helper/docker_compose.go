package main

import (
	"fmt"
	"strconv"
	"strings"
)

type DockerComposeProject struct {
	Name        string                 `json:"name"`
	Status      string                 `json:"status"`
	RawStatus   string                 `json:"rawStatus,omitempty"`
	ConfigFiles string                 `json:"configFiles"`
	Services    []DockerComposeService `json:"services"`
}

type DockerComposeService struct {
	Name      string   `json:"name"`
	Container string   `json:"container,omitempty"`
	Image     string   `json:"image"`
	Status    string   `json:"status"`
	Ports     []string `json:"ports"`
}

func dockerComposeList() ([]DockerComposeProject, error) {
	output, err := dockerOutput("compose", "ls", "--all", "--format", "json")
	if err != nil {
		return nil, err
	}
	var rows []map[string]any
	if err := parseJSONRows(output, &rows); err != nil {
		return nil, err
	}
	projects := []DockerComposeProject{}
	for _, row := range rows {
		files := dockerFirstNonEmpty(stringValue(row, "ConfigFiles"), stringValue(row, "configFiles"))
		rawStatus := dockerFirstNonEmpty(stringValue(row, "Status"), stringValue(row, "status"))
		projects = append(projects, DockerComposeProject{
			Name:        dockerFirstNonEmpty(stringValue(row, "Name"), stringValue(row, "name")),
			Status:      normalizeComposeStatus(rawStatus),
			RawStatus:   rawStatus,
			ConfigFiles: files,
			Services:    []DockerComposeService{},
		})
	}
	return projects, nil
}

func dockerComposePs(args []string) ([]DockerComposeService, error) {
	files, project := composeTarget(args, "compose-ps")
	return dockerComposeServices(files, project)
}

func dockerComposeServices(configFiles string, project string) ([]DockerComposeService, error) {
	if strings.TrimSpace(project) != "" {
		return dockerComposeServicesByProject(project)
	}
	args := composeCommandArgs("", configFiles, true)
	args = append(args, "ps", "-a", "--format", "json")
	output, err := dockerOutput(args...)
	if err != nil {
		return nil, err
	}
	return dockerComposeServicesFromRows(output, true)
}

func dockerComposeServicesByProject(project string) ([]DockerComposeService, error) {
	output, err := dockerOutput(
		"ps",
		"-a",
		"--filter",
		"label=com.docker.compose.project="+project,
		"--format",
		"{{json .}}",
	)
	if err != nil {
		return nil, err
	}
	return dockerComposeServicesFromRows(output, false)
}

func dockerComposeServicesFromRows(output string, composeFormat bool) ([]DockerComposeService, error) {
	var rows []map[string]any
	if err := parseJSONRows(output, &rows); err != nil {
		return nil, err
	}
	services := []DockerComposeService{}
	for _, row := range rows {
		labels := dockerFirstNonEmpty(stringValue(row, "Labels"), stringValue(row, "Label"))
		container := dockerFirstNonEmpty(stringValue(row, "Names"), stringValue(row, "Name"))
		serviceName := stringValue(row, "Service")
		if serviceName == "" {
			serviceName = labelValue(labels, "com.docker.compose.service")
		}
		ports := composeServicePorts(row)
		if !composeFormat {
			ports = nonNilSlice(splitPorts(stringValue(row, "Ports")))
		}
		services = append(services, DockerComposeService{
			Name:      dockerFirstNonEmpty(serviceName, container),
			Container: container,
			Image:     stringValue(row, "Image"),
			Status:    dockerFirstNonEmpty(stringValue(row, "State"), stringValue(row, "Status")),
			Ports:     ports,
		})
	}
	return services, nil
}

func dockerComposeControl(args []string) (map[string]any, error) {
	files, project := composeTarget(args, "compose-control")
	action := dockerFlagValue(args, "--action", "")
	service := strings.TrimSpace(dockerFlagValue(args, "--service", ""))
	dockerArgs, err := dockerComposeControlArgs(files, project, action, service)
	if err != nil {
		return nil, err
	}
	output, err := dockerOutput(dockerArgs...)
	return map[string]any{"ok": err == nil, "output": output}, err
}

func dockerComposeControlArgs(files string, project string, action string, service string) ([]string, error) {
	allowed := map[string]bool{
		"up": true, "down": true, "restart": true, "stop": true, "kill": true,
		"pause": true, "unpause": true, "recreate": true,
	}
	if !allowed[action] {
		return nil, fmt.Errorf("unsupported compose action: %s", action)
	}
	needFiles := action == "up" || action == "recreate"
	dockerArgs := composeCommandArgs(project, files, needFiles)
	switch action {
	case "up":
		dockerArgs = append(dockerArgs, "up", "-d")
	case "recreate":
		dockerArgs = append(dockerArgs, "up", "-d", "--force-recreate")
	default:
		dockerArgs = append(dockerArgs, action)
	}
	if service != "" {
		if action == "down" {
			return nil, fmt.Errorf("compose down does not support a single service")
		}
		dockerArgs = append(dockerArgs, service)
	}
	return dockerArgs, nil
}

func dockerComposeLogs(args []string) (map[string]string, error) {
	files, project := composeTarget(args, "compose-logs")
	tail := dockerFlagValue(args, "--tail", "500")
	dockerArgs := composeCommandArgs(project, files, false)
	dockerArgs = append(dockerArgs, "logs", "--tail", tail)
	output, err := dockerOutput(dockerArgs...)
	return map[string]string{"logs": output}, err
}

func composeTarget(args []string, usage string) (string, string) {
	files := ""
	if len(args) > 0 && !strings.HasPrefix(args[0], "--") {
		files = args[0]
	}
	project := dockerFlagValue(args, "--project", "")
	if files == "" && project == "" {
		fail(2, "usage: star-ssh-helper docker "+usage+" [<file>] [--project <name>]")
	}
	return files, project
}

func composeCommandArgs(project string, configFiles string, includeFiles bool) []string {
	args := []string{"compose"}
	if strings.TrimSpace(project) != "" {
		args = append(args, "-p", project)
	}
	if includeFiles || strings.TrimSpace(project) == "" {
		for _, file := range strings.Split(configFiles, ",") {
			file = strings.TrimSpace(file)
			if file != "" {
				args = append(args, "-f", file)
			}
		}
	}
	return args
}

func composeServicePorts(row map[string]any) []string {
	if items, ok := row["Publishers"].([]any); ok {
		ports := []string{}
		for _, item := range items {
			binding, _ := item.(map[string]any)
			if binding == nil {
				continue
			}
			published := intValue(binding, "PublishedPort")
			target := intValue(binding, "TargetPort")
			protocol := stringValue(binding, "Protocol")
			url := stringValue(binding, "URL")
			if published == 0 && target == 0 {
				continue
			}
			container := strconv.Itoa(target)
			if protocol != "" {
				container += "/" + protocol
			}
			if published == 0 {
				ports = append(ports, container)
				continue
			}
			host := strconv.Itoa(published)
			if url != "" && url != "0.0.0.0" && url != "::" {
				host = url + ":" + host
			}
			ports = append(ports, host+":"+container)
		}
		return nonNilSlice(ports)
	}
	return nonNilSlice(splitPorts(dockerFirstNonEmpty(stringValue(row, "Publishers"), stringValue(row, "Ports"))))
}

func normalizeComposeStatus(value string) string {
	lower := strings.ToLower(value)
	switch {
	case strings.Contains(lower, "restart"):
		return "restarting"
	case strings.Contains(lower, "running"):
		return "running"
	case strings.Contains(lower, "paused"):
		return "paused"
	case strings.Contains(lower, "exited"), strings.Contains(lower, "stopped"):
		return "stopped"
	case lower == "":
		return ""
	default:
		return "partial"
	}
}

func splitPorts(value string) []string {
	if value == "" || value == "[]" {
		return []string{}
	}
	value = strings.Trim(value, "[]")
	ports := []string{}
	for _, part := range strings.Split(value, ",") {
		part = strings.Trim(strings.TrimSpace(part), "\"")
		if part != "" {
			ports = append(ports, part)
		}
	}
	return ports
}
