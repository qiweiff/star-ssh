package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"
)

type dockerPlatform struct {
	distro, codename, arch string
}

func currentDockerPlatform() (dockerPlatform, string) {
	release := readKeyValueFile("/etc/os-release", "=")
	return dockerPlatform{release["ID"], release["VERSION_CODENAME"], runtime.GOARCH}, release["PRETTY_NAME"]
}

var dockerCodename = regexp.MustCompile("^[a-z]{2,32}$")

func (p dockerPlatform) supported() bool {
	return (p.distro == "debian" || p.distro == "ubuntu") && dockerCodename.MatchString(p.codename) && (p.arch == "amd64" || p.arch == "arm64")
}

type dockerEngineStatus struct {
	local    bool
	State    string `json:"state"`
	Version  string `json:"version"`
	Compose  string `json:"compose"`
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
	Blocked  string `json:"blocked,omitempty"`
	Action   string `json:"action,omitempty"`
}

func dockerProbe(name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	return dockerProbeContext(ctx, name, args...)
}

func dockerProbeContext(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C", "DOCKER_CLI_HINTS=false")
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if e, ok := err.(*exec.ExitError); ok {
		return string(e.Stderr), err
	}
	return strings.TrimSpace(string(out)), err
}

func dockerPackageBlock(p dockerPlatform, composeOnly bool) string {
	if os.Geteuid() != 0 {
		return "安装需要 root 权限，请使用有权限的账号重新连接。"
	}
	if !p.supported() {
		return "目前支持在 Debian 和 Ubuntu 的 amd64、arm64 服务器上通过官方 APT 源安装。"
	}
	if state, err := dockerProbe("systemctl", "show", "--property=SystemState", "--value"); err != nil || state == "" || state == "offline" {
		return "安装需要运行中的 systemd。"
	}
	arch, err := dockerProbe("dpkg", "--print-architecture")
	if err != nil || arch != p.arch {
		return "无法确认服务器的 APT 架构。"
	}
	if _, err := exec.LookPath("apt-get"); err != nil {
		return "未找到 apt-get。"
	}
	if _, err := os.Stat("/etc/ssl/certs/ca-certificates.crt"); err != nil {
		return "请先安装 ca-certificates，以便安全访问 Docker 官方源。"
	}
	if composeOnly {
		status, err := dockerProbe("dpkg-query", "-W", "-f=${db:Status-Status}", "docker-ce")
		if err != nil || status != "installed" {
			return "请使用现有 Docker 的安装来源补装 Compose 插件。"
		}
		return ""
	}
	// Refuse to replace a different runtime, including hosts where only the CLI is missing.
	if _, err := exec.LookPath("dockerd"); err == nil {
		return "检测到已有 dockerd，请先检查 Docker 命令和 PATH。"
	}
	packages, err := dockerProbe("dpkg-query", "-W", "-f=${Package} ${db:Status-Status}\\n")
	if err != nil {
		return "无法检查系统已安装的软件包。"
	}
	return dockerConflict(packages)
}

func dockerConflict(packages string) string {
	for _, line := range strings.Split(packages, "\n") {
		pkg, state, _ := strings.Cut(line, " ")
		if state == "config-files" || state == "not-installed" {
			continue
		}
		switch pkg {
		case "docker.io", "docker-ce", "docker-ce-cli", "docker-compose", "docker-compose-v2", "docker-doc", "docker-buildx", "podman-docker", "containerd", "containerd.io", "runc":
			return fmt.Sprintf("检测到已有软件包 %s。请先核对现有容器环境，StarSSH 不会自动替换或移除它。", pkg)
		}
	}
	return ""
}

func localDockerSocket(endpoint string) bool {
	return endpoint == "unix:///var/run/docker.sock" || endpoint == "unix:///run/docker.sock"
}

func dockerDefaultContext() bool {
	if name := os.Getenv("DOCKER_CONTEXT"); name != "" && name != "default" {
		return false
	}
	if host := os.Getenv("DOCKER_HOST"); host != "" {
		return localDockerSocket(host)
	}
	if os.Getenv("DOCKER_CONTEXT") == "default" {
		return true
	}
	dir := os.Getenv("DOCKER_CONFIG")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return false
		}
		dir = filepath.Join(home, ".docker")
	}
	file, err := os.Open(filepath.Join(dir, "config.json"))
	if os.IsNotExist(err) {
		return true
	}
	if err != nil {
		return false
	}
	defer file.Close()
	var config struct {
		CurrentContext string `json:"currentContext"`
	}
	return json.NewDecoder(io.LimitReader(file, 1<<20)).Decode(&config) == nil && (config.CurrentContext == "" || config.CurrentContext == "default")
}

func inspectDockerEngine() (dockerEngineStatus, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 24*time.Second)
	defer cancel()
	return inspectDockerEngineContext(ctx)
}

// The first CLI and plugin invocations after package installation can be
// substantially slower than a warm status check. Share the caller's budget.
func inspectDockerEngineContext(ctx context.Context) (dockerEngineStatus, error) {
	p, platform := currentDockerPlatform()
	s := dockerEngineStatus{State: "missing", Platform: platform, Arch: p.arch}
	if _, err := exec.LookPath("docker"); err != nil {
		if !errors.Is(err, exec.ErrNotFound) {
			return s, err
		}
		if !dockerDefaultContext() {
			s.Blocked = "当前 Docker 上下文未指向本机默认服务，请先检查 DOCKER_HOST 和 DOCKER_CONTEXT。"
			return s, nil
		}
		s.Blocked = dockerPackageBlock(p, false)
		if s.Blocked == "" {
			s.Action = "install"
		}
		return s, nil
	}
	// Probing an inactive socket can itself start Docker. Check the unit first,
	// and only offer system service controls for the local default socket.
	endpoint, _ := dockerProbeContext(ctx, "docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
	if ctx.Err() != nil {
		return s, errors.New("检查 Docker 上下文超时，请重试")
	}
	if host := os.Getenv("DOCKER_HOST"); host != "" && os.Getenv("DOCKER_CONTEXT") == "" {
		endpoint = host
	}
	s.local = localDockerSocket(endpoint)
	if s.local {
		unit, err := dockerProbeContext(ctx, "systemctl", "show", "docker.service", "-p", "LoadState", "-p", "ActiveState")
		if ctx.Err() != nil {
			return s, errors.New("检查 Docker 服务状态超时，请重试")
		}
		if err != nil {
			if _, statErr := os.Stat("/run/systemd/system"); statErr == nil {
				return s, errors.New("无法读取 docker.service 状态，请检查 systemd 后重试")
			}
		}
		if err == nil && strings.Contains(unit, "LoadState=loaded") &&
			(strings.Contains(unit, "ActiveState=inactive") || strings.Contains(unit, "ActiveState=failed")) {
			s.State = "stopped"
			if os.Geteuid() == 0 {
				s.Action = "start"
			} else {
				s.Blocked = "请联系管理员启动 Docker 服务。"
			}
			return s, nil
		}
	}
	version, err := dockerProbeContext(ctx, "docker", "version", "--format", "{{.Server.Version}}")
	if ctx.Err() != nil {
		return s, errors.New("检测 Docker 引擎超时，请重试")
	}
	if err != nil || version == "" {
		s.State = "unreachable"
		s.Blocked = "已检测到 Docker 命令，但无法连接到引擎。请检查当前 Docker 上下文和服务状态。"
		if strings.Contains(strings.ToLower(version), "permission denied") {
			s.State = "permission"
			s.Blocked = "当前 SSH 账号无法访问 Docker。请使用已有 Docker 权限的账号连接，或联系管理员授权后重新登录。"
		}
		return s, nil
	}
	s.State = "running"
	s.Version = strings.TrimPrefix(version, "v")
	compose, err := dockerProbeContext(ctx, "docker", "compose", "version", "--short")
	if ctx.Err() != nil {
		return s, errors.New("检测 Compose 插件超时，请重试")
	}
	if err == nil && compose != "" {
		s.Compose = strings.TrimPrefix(compose, "v")
	} else if !s.local {
		s.Blocked = "请为当前 Docker 客户端安装 Compose 插件。"
	} else {
		s.Blocked = dockerPackageBlock(p, true)
		if s.Blocked == "" {
			s.Action = "compose"
		}
	}
	return s, nil
}

type dockerEngineRequest struct {
	Action   string   `json:"action"`
	Version  string   `json:"version"`
	DataRoot string   `json:"dataRoot"`
	Mirrors  []string `json:"mirrors"`
	Boot     bool     `json:"boot"`
}

func readDockerRequest(in io.Reader) (dockerEngineRequest, error) {
	var r dockerEngineRequest
	b, err := io.ReadAll(io.LimitReader(in, 8193))
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if err != nil || len(b) > 8192 || d.Decode(&r) != nil || d.Decode(new(any)) != io.EOF {
		return r, errors.New("无效的 Docker 安装请求")
	}
	switch r.Action {
	case "install":
		if r.Version != "" && !dockerVersionPattern.MatchString(r.Version) {
			return r, errors.New("无效的 Docker 版本")
		}
		return r, r.validateConfig()
	case "start", "compose":
		if r.Version == "" && r.DataRoot == "" && len(r.Mirrors) == 0 && !r.Boot {
			return r, nil
		}
	}
	return r, errors.New("无效的 Docker 操作")
}

func engineProgress(percent int, label string) {
	data, _ := json.Marshal(map[string]any{"percent": percent, "label": label})
	fmt.Fprintf(os.Stderr, "starssh-progress:%s\n", data)
}

func applyDockerEngine(in io.Reader) (dockerEngineStatus, error) {
	var s dockerEngineStatus
	r, err := readDockerRequest(in)
	if err != nil {
		return s, err
	}
	if os.Geteuid() != 0 {
		return s, errors.New("需要 root 权限")
	}
	lock, err := os.OpenFile("/run/star-ssh-docker.lock", os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return s, err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return s, errors.New("已有 Docker 操作正在执行，请稍后重试")
	}
	engineProgress(5, "检查 Docker 环境")
	s, err = inspectDockerEngine()
	if err != nil {
		return s, err
	}
	if s.Action != r.Action {
		if s.Blocked != "" {
			return s, errors.New(s.Blocked)
		}
		return s, errors.New("Docker 状态已改变，请重新检测")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
	defer cancel()
	if r.Action != "start" {
		p, _ := currentDockerPlatform()
		if err := installDockerPackages(ctx, p, r); err != nil {
			return s, err
		}
	}
	if r.Action == "install" {
		verb := "disable"
		if r.Boot {
			verb = "enable"
		}
		engineProgress(82, "设置 Docker 开机启动策略")
		if err := dockerSystemCommand(ctx, "systemctl", verb, "docker.service", "docker.socket"); err != nil {
			return s, err
		}
	}
	if r.Action != "compose" {
		engineProgress(90, "启动 Docker 服务")
		if err := dockerSystemCommand(ctx, "systemctl", "start", "docker.service"); err != nil {
			return s, err
		}
	}
	engineProgress(96, "验证 Docker Engine 和 Compose")
	verify, stop := context.WithTimeout(context.Background(), 90*time.Second)
	defer stop()
	s, err = inspectDockerEngineContext(verify)
	if err != nil {
		return s, err
	}
	if s.State != "running" || !s.local {
		return s, errors.New("Docker 尚未就绪，请检查 docker.service 日志后重新检测")
	}
	if r.Action == "install" && r.Version != "" && s.Version != r.Version {
		return s, errors.New("实际运行的 Docker 版本与所选版本不同，请检查服务和安装来源")
	}
	if r.Action != "start" && s.Compose == "" {
		return s, errors.New("Docker 已运行，但 Compose 插件不可用，请检查插件安装情况")
	}
	if r.Action == "install" {
		if _, err := dockerProbeContext(verify, "docker", "buildx", "version"); err != nil {
			return s, errors.New("Docker 已运行，但 Buildx 插件不可用")
		}
	}
	engineProgress(100, "验证完成")
	return s, nil
}
