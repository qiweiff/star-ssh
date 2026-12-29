package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
)

type DockerDashboard struct {
	ContainerTotal   int `json:"containerTotal"`
	ContainerRunning int `json:"containerRunning"`
	ImageCount       int `json:"imageCount"`
	ComposeCount     int `json:"composeCount"`
	NetworkCount     int `json:"networkCount"`
	VolumeCount      int `json:"volumeCount"`
}

func handleDocker(args []string) {
	if len(args) < 1 {
		fail(2, "usage: star-ssh-helper docker <subcommand> [--json]")
	}

	var value any
	var err error
	switch args[0] {
	case "engine-status":
		value, err = inspectDockerEngine()
	case "engine-versions":
		value, err = dockerEngineVersions()
	case "engine-apply":
		value, err = applyDockerEngine(os.Stdin)
	case "dashboard":
		value, err = dockerDashboard()
	case "container-list":
		value, err = dockerContainerList(args[1:])
	case "container-inspect":
		value, err = dockerContainerInspect(requiredArg(args, 1, "container-inspect <name>"))
	case "container-logs":
		value, err = dockerContainerLogs(args[1:])
	case "container-control":
		value, err = dockerContainerControl(args[1:])
	case "container-delete":
		value, err = dockerContainerDelete(args[1:])
	case "container-run":
		value, err = dockerContainerRun(requiredArg(args, 1, "container-run <json>"))
	case "image-list":
		value, err = dockerImageList()
	case "image-delete":
		value, err = dockerImageDelete(args[1:])
	case "image-prune":
		value, err = dockerPrune("image")
	case "compose-list":
		value, err = dockerComposeList()
	case "compose-ps":
		value, err = dockerComposePs(args[1:])
	case "compose-control":
		value, err = dockerComposeControl(args[1:])
	case "compose-logs":
		value, err = dockerComposeLogs(args[1:])
	case "system-df":
		value, err = dockerSystemDf()
	case "prune":
		value, err = dockerPrune(dockerFlagValue(args[1:], "--kind", ""))
	case "network-list":
		value, err = dockerNetworkList()
	case "network-inspect":
		value, err = dockerNetworkInspect(requiredArg(args, 1, "network-inspect <name>"))
	case "network-create":
		value, err = dockerNetworkCreate(requiredArg(args, 1, "network-create <json>"))
	case "network-delete":
		value, err = dockerNetworkDelete(requiredArg(args, 1, "network-delete <name>"))
	case "network-connect":
		value, err = dockerNetworkAttach(args[1:], "connect")
	case "network-disconnect":
		value, err = dockerNetworkAttach(args[1:], "disconnect")
	case "volume-list":
		value, err = dockerVolumeList()
	case "volume-inspect":
		value, err = dockerVolumeInspect(requiredArg(args, 1, "volume-inspect <name>"))
	case "volume-create":
		value, err = dockerVolumeCreate(args[1:])
	case "volume-delete":
		value, err = dockerVolumeDelete(requiredArg(args, 1, "volume-delete <name>"))
	default:
		fail(2, "unknown docker command: "+args[0])
	}
	writeDockerResult(value, err)
}

type dockerCallResult[T any] struct {
	value T
	err   error
}

func asyncDockerCall[T any](call func() (T, error)) <-chan dockerCallResult[T] {
	result := make(chan dockerCallResult[T], 1)
	go func() {
		value, err := call()
		result <- dockerCallResult[T]{value: value, err: err}
	}()
	return result
}

func dockerDashboard() (DockerDashboard, error) {
	containerDone := asyncDockerCall(func() (string, error) {
		return dockerOutput("ps", "-a", "--format", "{{.State}}")
	})
	imageDone := asyncDockerCall(func() (string, error) {
		return dockerOutput("images", "-q")
	})
	composeDone := asyncDockerCall(dockerComposeList)
	networkDone := asyncDockerCall(dockerNetworkList)
	volumeDone := asyncDockerCall(dockerVolumeList)

	containerResult := <-containerDone
	if containerResult.err != nil {
		return DockerDashboard{}, containerResult.err
	}
	containerTotal := 0
	containerRunning := 0
	for _, line := range nonEmptyLines(containerResult.value) {
		containerTotal++
		if strings.EqualFold(strings.TrimSpace(line), "running") {
			containerRunning++
		}
	}

	imageResult := <-imageDone
	if imageResult.err != nil {
		return DockerDashboard{}, imageResult.err
	}
	imageCount := len(nonEmptyLines(imageResult.value))

	composeResult := <-composeDone
	composeCount := 0
	if composeResult.err == nil {
		composeCount = len(composeResult.value)
	}

	networkResult := <-networkDone
	networkCount := 0
	if networkResult.err == nil {
		networkCount = len(networkResult.value)
	}

	volumeResult := <-volumeDone
	volumeCount := 0
	if volumeResult.err == nil {
		volumeCount = len(volumeResult.value)
	}

	return DockerDashboard{
		ContainerTotal:   containerTotal,
		ContainerRunning: containerRunning,
		ImageCount:       imageCount,
		ComposeCount:     composeCount,
		NetworkCount:     networkCount,
		VolumeCount:      volumeCount,
	}, nil
}

func dockerOutput(args ...string) (string, error) {
	return dockerOutputContext(context.Background(), args...)
}

func dockerOutputWithTimeout(timeout time.Duration, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return dockerOutputContext(ctx, args...)
}

func dockerOutputContext(ctx context.Context, args ...string) (string, error) {
	if _, err := exec.LookPath("docker"); err != nil {
		return "", fmt.Errorf("DOCKER_NOT_INSTALLED: docker executable not found in PATH")
	}
	command := exec.CommandContext(ctx, "docker", args...)
	if _, bounded := ctx.Deadline(); bounded {
		command.WaitDelay = time.Second
	}
	command.Env = append(os.Environ(), "DOCKER_CLI_HINTS=false", "COMPOSE_ANSI=never", "NO_COLOR=1")
	var stdout, stderr bytes.Buffer
	command.Stdout = &stdout
	command.Stderr = &stderr
	err := command.Run()
	output := stdout.String()
	if ctx.Err() != nil {
		return output, fmt.Errorf("docker %s timed out", strings.Join(args, " "))
	}
	if err != nil {
		message := strings.TrimSpace(strings.TrimSpace(output) + "\n" + strings.TrimSpace(stderr.String()))
		lower := strings.ToLower(message)
		if strings.Contains(lower, "permission denied") {
			return output, fmt.Errorf("DOCKER_PERMISSION_DENIED: %s", message)
		}
		if strings.Contains(lower, "cannot connect") || strings.Contains(lower, "is the docker daemon running") {
			return output, fmt.Errorf("DOCKER_DAEMON_UNAVAILABLE: %s", message)
		}
		return output, fmt.Errorf("docker %s failed: %s", strings.Join(args, " "), message)
	}
	return output, nil
}

func writeDockerResult(value any, err error) {
	if err != nil {
		writeJSON(map[string]any{"error": err.Error()})
		os.Exit(1)
	}
	writeJSON(value)
}

func requiredArg(args []string, index int, usage string) string {
	if index >= len(args) || strings.HasPrefix(args[index], "--") {
		fail(2, "usage: star-ssh-helper docker "+usage)
	}
	return args[index]
}

func dockerFlagValue(args []string, name string, fallback string) string {
	for index := 0; index < len(args)-1; index++ {
		if args[index] == name {
			return args[index+1]
		}
	}
	return fallback
}

func hasFlag(args []string, name string) bool {
	for _, arg := range args {
		if arg == name {
			return true
		}
	}
	return false
}

func dockerActionResult(output string, err error) (map[string]any, error) {
	return map[string]any{"ok": err == nil, "output": strings.TrimSpace(output)}, err
}
