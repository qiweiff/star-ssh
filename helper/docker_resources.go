package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

type DockerImageInfo struct {
	ID       string `json:"id"`
	RepoTag  string `json:"repoTag"`
	Size     string `json:"size"`
	Created  string `json:"created"`
	Dangling bool   `json:"dangling"`
}

type DockerDfRow struct {
	Total       int    `json:"total"`
	Active      int    `json:"active"`
	Size        string `json:"size"`
	Reclaimable string `json:"reclaimable"`
}

type DockerSystemDf struct {
	Images     DockerDfRow `json:"images"`
	Containers DockerDfRow `json:"containers"`
	Volumes    DockerDfRow `json:"volumes"`
}

type DockerNetworkInfo struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Driver string `json:"driver"`
	Scope  string `json:"scope"`
}

type DockerNetworkContainer struct {
	Name        string `json:"name"`
	IPv4Address string `json:"ipv4Address"`
}

type DockerNetworkDetail struct {
	ID         string                   `json:"id"`
	Name       string                   `json:"name"`
	Driver     string                   `json:"driver"`
	Scope      string                   `json:"scope"`
	Subnet     string                   `json:"subnet,omitempty"`
	Gateway    string                   `json:"gateway,omitempty"`
	Containers []DockerNetworkContainer `json:"containers"`
}

type DockerNetworkCreateRequest struct {
	Name    string `json:"name"`
	Driver  string `json:"driver,omitempty"`
	Subnet  string `json:"subnet,omitempty"`
	Gateway string `json:"gateway,omitempty"`
}

type DockerVolumeInfo struct {
	Name       string `json:"name"`
	Driver     string `json:"driver"`
	Mountpoint string `json:"mountpoint,omitempty"`
}

type DockerVolumeDetail struct {
	Name       string `json:"name"`
	Driver     string `json:"driver"`
	Mountpoint string `json:"mountpoint"`
	CreatedAt  string `json:"createdAt,omitempty"`
	Scope      string `json:"scope,omitempty"`
}

func dockerImageList() ([]DockerImageInfo, error) {
	output, err := dockerOutput("images", "--format", "{{json .}}")
	if err != nil {
		return nil, err
	}
	images := []DockerImageInfo{}
	for _, row := range dockerObjectLines(output) {
		repository := stringValue(row, "Repository")
		tag := stringValue(row, "Tag")
		repoTag := repository
		if tag != "" && tag != "<none>" {
			repoTag = repository + ":" + tag
		}
		images = append(images, DockerImageInfo{
			ID:       stringValue(row, "ID"),
			RepoTag:  repoTag,
			Size:     stringValue(row, "Size"),
			Created:  dockerFirstNonEmpty(stringValue(row, "CreatedSince"), stringValue(row, "CreatedAt")),
			Dangling: repository == "<none>" || tag == "<none>",
		})
	}
	return images, nil
}

func dockerImageDelete(args []string) (map[string]any, error) {
	ref := requiredArg(args, 0, "image-delete <ref>")
	dockerArgs := []string{"rmi"}
	if hasFlag(args, "--force") {
		dockerArgs = append(dockerArgs, "-f")
	}
	dockerArgs = append(dockerArgs, ref)
	return dockerActionResult(dockerOutput(dockerArgs...))
}

func dockerSystemDf() (DockerSystemDf, error) {
	output, err := dockerOutputWithTimeout(120*time.Second, "system", "df", "--format", "{{json .}}")
	if err != nil {
		return DockerSystemDf{}, err
	}
	result := DockerSystemDf{}
	for _, row := range dockerObjectLines(output) {
		df := DockerDfRow{
			Total:       intValue(row, "TotalCount"),
			Active:      intValue(row, "Active"),
			Size:        stringValue(row, "Size"),
			Reclaimable: stringValue(row, "Reclaimable"),
		}
		switch strings.ToLower(stringValue(row, "Type")) {
		case "images":
			result.Images = df
		case "containers":
			result.Containers = df
		case "local volumes", "volumes":
			result.Volumes = df
		}
	}
	return result, nil
}

func dockerPrune(kind string) (map[string]any, error) {
	var args []string
	switch kind {
	case "container", "containers":
		args = []string{"container", "prune", "-f"}
	case "image", "images":
		args = []string{"image", "prune", "-f"}
	case "volume", "volumes":
		args = []string{"volume", "prune", "-f"}
	case "network", "networks":
		args = []string{"network", "prune", "-f"}
	case "system":
		args = []string{"system", "prune", "-f"}
	default:
		return nil, fmt.Errorf("unsupported prune kind: %s", kind)
	}
	return dockerActionResult(dockerOutput(args...))
}

func dockerNetworkList() ([]DockerNetworkInfo, error) {
	output, err := dockerOutput("network", "ls", "--format", "{{json .}}")
	if err != nil {
		return nil, err
	}
	networks := []DockerNetworkInfo{}
	for _, row := range dockerObjectLines(output) {
		networks = append(networks, DockerNetworkInfo{
			ID:     stringValue(row, "ID"),
			Name:   stringValue(row, "Name"),
			Driver: stringValue(row, "Driver"),
			Scope:  stringValue(row, "Scope"),
		})
	}
	return networks, nil
}

func dockerNetworkInspect(name string) (DockerNetworkDetail, error) {
	output, err := dockerOutput("network", "inspect", name)
	if err != nil {
		return DockerNetworkDetail{}, err
	}
	var items []map[string]any
	if err := json.Unmarshal([]byte(output), &items); err != nil {
		return DockerNetworkDetail{}, err
	}
	if len(items) == 0 {
		return DockerNetworkDetail{}, fmt.Errorf("network not found: %s", name)
	}
	item := items[0]
	ipam := mapValue(item, "IPAM")
	configItems, _ := ipam["Config"].([]any)
	subnet := ""
	gateway := ""
	if len(configItems) > 0 {
		first, _ := configItems[0].(map[string]any)
		subnet = stringValue(first, "Subnet")
		gateway = stringValue(first, "Gateway")
	}
	containers := []DockerNetworkContainer{}
	rawContainers, _ := item["Containers"].(map[string]any)
	for _, raw := range rawContainers {
		row, _ := raw.(map[string]any)
		containers = append(containers, DockerNetworkContainer{
			Name:        stringValue(row, "Name"),
			IPv4Address: stringValue(row, "IPv4Address"),
		})
	}
	return DockerNetworkDetail{
		ID:         stringValue(item, "Id"),
		Name:       stringValue(item, "Name"),
		Driver:     stringValue(item, "Driver"),
		Scope:      stringValue(item, "Scope"),
		Subnet:     subnet,
		Gateway:    gateway,
		Containers: containers,
	}, nil
}

func dockerNetworkCreate(raw string) (map[string]any, error) {
	var request DockerNetworkCreateRequest
	if err := json.Unmarshal([]byte(raw), &request); err != nil {
		return nil, err
	}
	if strings.TrimSpace(request.Name) == "" {
		return nil, fmt.Errorf("network name is required")
	}
	args := []string{"network", "create"}
	if request.Driver != "" {
		args = append(args, "--driver", request.Driver)
	}
	if request.Subnet != "" {
		args = append(args, "--subnet", request.Subnet)
	}
	if request.Gateway != "" {
		args = append(args, "--gateway", request.Gateway)
	}
	args = append(args, request.Name)
	output, err := dockerOutput(args...)
	return map[string]any{"ok": err == nil, "id": strings.TrimSpace(output), "output": strings.TrimSpace(output)}, err
}

func dockerNetworkDelete(name string) (map[string]any, error) {
	return dockerActionResult(dockerOutput("network", "rm", name))
}

func dockerNetworkAttach(args []string, action string) (map[string]any, error) {
	network := requiredArg(args, 0, "network-"+action+" <network> --container <name>")
	container := dockerFlagValue(args[1:], "--container", "")
	if container == "" {
		return nil, fmt.Errorf("container is required")
	}
	return dockerActionResult(dockerOutput("network", action, network, container))
}

func dockerVolumeList() ([]DockerVolumeInfo, error) {
	output, err := dockerOutput("volume", "ls", "--format", "{{json .}}")
	if err != nil {
		return nil, err
	}
	volumes := []DockerVolumeInfo{}
	for _, row := range dockerObjectLines(output) {
		volumes = append(volumes, DockerVolumeInfo{
			Name:       stringValue(row, "Name"),
			Driver:     stringValue(row, "Driver"),
			Mountpoint: stringValue(row, "Mountpoint"),
		})
	}
	return volumes, nil
}

func dockerVolumeInspect(name string) (DockerVolumeDetail, error) {
	output, err := dockerOutput("volume", "inspect", name)
	if err != nil {
		return DockerVolumeDetail{}, err
	}
	var items []map[string]any
	if err := json.Unmarshal([]byte(output), &items); err != nil {
		return DockerVolumeDetail{}, err
	}
	if len(items) == 0 {
		return DockerVolumeDetail{}, fmt.Errorf("volume not found: %s", name)
	}
	item := items[0]
	return DockerVolumeDetail{
		Name:       stringValue(item, "Name"),
		Driver:     stringValue(item, "Driver"),
		Mountpoint: stringValue(item, "Mountpoint"),
		CreatedAt:  stringValue(item, "CreatedAt"),
		Scope:      stringValue(item, "Scope"),
	}, nil
}

func dockerVolumeCreate(args []string) (map[string]any, error) {
	name := requiredArg(args, 0, "volume-create <name>")
	driver := dockerFlagValue(args, "--driver", "")
	dockerArgs := []string{"volume", "create"}
	if driver != "" {
		dockerArgs = append(dockerArgs, "--driver", driver)
	}
	dockerArgs = append(dockerArgs, name)
	output, err := dockerOutput(dockerArgs...)
	return map[string]any{"ok": err == nil, "name": strings.TrimSpace(output), "output": strings.TrimSpace(output)}, err
}

func dockerVolumeDelete(name string) (map[string]any, error) {
	return dockerActionResult(dockerOutput("volume", "rm", name))
}
