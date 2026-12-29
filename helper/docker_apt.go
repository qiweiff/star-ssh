package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	dockerKey        = "/etc/apt/keyrings/starssh-docker.asc"
	dockerSource     = "/etc/apt/sources.list.d/starssh-docker.sources"
	dockerDaemonFile = "/etc/docker/daemon.json"
	// Docker's Debian and Ubuntu signing key. Review rotations before trusting a new key.
	dockerKeySHA256 = "1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570"
)

var dockerVersionPattern = regexp.MustCompile(`^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$`)
var dockerPackageVersion = regexp.MustCompile(`^[0-9]+:([0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4})-[a-zA-Z0-9.+~_-]+$`)

func (p dockerPlatform) base() string { return "https://download.docker.com/linux/" + p.distro }

func fetchDockerFile(address string, limit int64) ([]byte, error) {
	client := &http.Client{Timeout: 25 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Get(address)
	if err != nil {
		return nil, fmt.Errorf("无法访问 Docker 官方源：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("Docker 官方源返回 %s，请检查系统版本和服务器网络", resp.Status)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || int64(len(b)) > limit {
		return nil, errors.New("读取 Docker 官方源失败")
	}
	return b, nil
}

// The picker is read-only. APT authenticates packages and resolves the exact
// distro-specific versions again on the server after the user confirms.
func dockerEngineVersions() ([]string, error) {
	p, _ := currentDockerPlatform()
	if !p.supported() {
		return nil, errors.New("该系统暂不支持自动安装")
	}
	b, err := fetchDockerFile(p.base()+"/dists/"+p.codename+"/stable/binary-"+p.arch+"/Packages.gz", 4<<20)
	if err != nil {
		return nil, err
	}
	reader, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	data, err := io.ReadAll(io.LimitReader(reader, (16<<20)+1))
	if err != nil || len(data) > 16<<20 {
		return nil, errors.New("Docker 版本索引无效")
	}
	return dockerVersionsFromIndex(string(data))
}

func dockerVersionsFromIndex(data string) ([]string, error) {
	versions := map[string]int{}
	for _, entry := range strings.Split(data, "\n\n") {
		if !strings.HasPrefix(entry, "Package: docker-ce\n") {
			continue
		}
		for _, line := range strings.Split(entry, "\n") {
			v, ok := strings.CutPrefix(line, "Version: ")
			if !ok {
				continue
			}
			if m := dockerPackageVersion.FindStringSubmatch(v); m != nil {
				rank := 0
				for _, part := range strings.Split(m[1], ".") {
					n, _ := strconv.Atoi(part)
					rank = rank*10000 + n
				}
				versions[m[1]] = rank
			}
		}
	}
	var list []string
	for v := range versions {
		list = append(list, v)
	}
	if len(list) == 0 {
		return nil, errors.New("当前发行版没有可用的 Docker 稳定版")
	}
	slices.SortFunc(list, func(a, b string) int { return versions[b] - versions[a] })
	return list, nil
}

func (r dockerEngineRequest) validateConfig() error {
	if root := r.DataRoot; root != "" {
		if !filepath.IsAbs(root) || filepath.Clean(root) != root || root == "/" || len(root) > 512 || strings.ContainsAny(root, "\x00\r\n") {
			return errors.New("数据目录必须是规范的绝对路径")
		}
	}
	if len(r.Mirrors) > 8 {
		return errors.New("最多可配置 8 个镜像加速地址")
	}
	for _, mirror := range r.Mirrors {
		u, err := url.Parse(mirror)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || (u.Path != "" && u.Path != "/") || strings.ContainsAny(mirror, "?#") || len(mirror) > 512 {
			return errors.New("镜像加速地址应为 HTTPS 站点，不含账号、路径或参数")
		}
	}
	return nil
}

// Do not allow a writable parent or a symlink to redirect a root daemon's data.
func checkDockerRoot(root string) error {
	if root == "" {
		return nil
	}
	for path := root; path != "/"; path = filepath.Dir(path) {
		st, err := os.Lstat(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if !st.IsDir() || st.Mode().Perm()&0022 != 0 || st.Sys().(*syscall.Stat_t).Uid != 0 {
			return fmt.Errorf("%s 必须是 root 所有且其他用户不可写的真实目录", path)
		}
		if path == root {
			dir, err := os.Open(path)
			if err != nil {
				return err
			}
			_, err = dir.Readdirnames(1)
			dir.Close()
			if err != io.EOF {
				return errors.New("请选择空目录，不会迁移或覆盖原有数据")
			}
		}
	}
	return nil
}

// Roll back only files created by this invocation, and only while both their
// identity and contents are unchanged. Remove a source before its key.
type dockerNewFile struct {
	path string
	info os.FileInfo
	data []byte
}

type dockerNewFiles []dockerNewFile

func (files dockerNewFiles) rollback() error {
	for i := len(files) - 1; i >= 0; i-- {
		f := files[i]
		st, err := os.Lstat(f.path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if !os.SameFile(f.info, st) {
			return fmt.Errorf("%s 已被替换，保留当前文件", f.path)
		}
		data, _, err := readRegularFile(f.path)
		if err != nil {
			return err
		}
		if !bytes.Equal(f.data, data) {
			return fmt.Errorf("%s 已被修改，保留当前文件", f.path)
		}
		if err := os.Remove(f.path); err != nil {
			return err
		}
	}
	return nil
}

func (files *dockerNewFiles) create(path string, data []byte, mode os.FileMode) error {
	parent := filepath.Dir(path)
	if err := os.MkdirAll(parent, 0755); err != nil {
		return err
	}
	staged, err := stageFile(parent, data)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	if err := os.Chmod(staged, mode); err != nil {
		return err
	}
	info, err := os.Lstat(staged)
	if err != nil {
		return err
	}
	// An existing or concurrently created file always wins.
	if err := os.Link(staged, path); err != nil {
		return fmt.Errorf("无法新建 %s，不会覆盖已有文件：%w", path, err)
	}
	*files = append(*files, dockerNewFile{path, info, data})
	return nil
}

func ensureDockerSource(p dockerPlatform, files *dockerNewFiles) error {
	paths, err := filepath.Glob("/etc/apt/sources.list.d/*")
	if err != nil {
		return err
	}
	for _, path := range append(paths, "/etc/apt/sources.list") {
		if !strings.HasSuffix(path, ".list") && !strings.HasSuffix(path, ".sources") {
			continue
		}
		b, err := os.ReadFile(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		for _, line := range strings.Split(string(b), "\n") {
			line, _, _ = strings.Cut(line, "#")
			if strings.Contains(line, p.base()) {
				return nil
			}
		}
	}
	if _, err := fetchDockerFile(p.base()+"/dists/"+p.codename+"/InRelease", 1<<20); err != nil {
		return err
	}
	key, err := fetchDockerFile(p.base()+"/gpg", 64<<10)
	if err != nil {
		return err
	}
	if fmt.Sprintf("%x", sha256.Sum256(key)) != dockerKeySHA256 {
		return errors.New("Docker 官方签名公钥不匹配，已停止安装")
	}
	if b, _, err := readRegularFile(dockerKey); err == nil {
		if !bytes.Equal(b, key) {
			return errors.New("已有 Docker 密钥文件不匹配")
		}
	} else if os.IsNotExist(err) {
		if err := files.create(dockerKey, key, 0644); err != nil {
			return err
		}
	} else {
		return err
	}
	source := fmt.Sprintf("Types: deb\nURIs: %s\nSuites: %s\nComponents: stable\nArchitectures: %s\nSigned-By: %s\n", p.base(), p.codename, p.arch, dockerKey)
	return files.create(dockerSource, []byte(source), 0644)
}

func dockerAptPackages(p dockerPlatform, version, index string, composeOnly bool) ([]string, error) {
	names := []string{"docker-compose-plugin"}
	if !composeOnly {
		names = append(names, "docker-ce", "docker-ce-cli", "containerd.io", "docker-buildx-plugin")
	}
	var packages []string
	// madison lists each package newest first. Never pass raw user input to apt.
	for _, name := range names {
		found := ""
		for _, line := range strings.Split(index, "\n") {
			fields := strings.Split(line, "|")
			if len(fields) != 3 || strings.TrimSpace(fields[0]) != name {
				continue
			}
			origin := strings.Fields(fields[2])
			if len(origin) < 3 || strings.TrimSuffix(origin[0], "/") != p.base() || origin[1] != p.codename+"/stable" || origin[2] != p.arch {
				continue
			}
			v := strings.TrimSpace(fields[1])
			if name == "docker-ce" || name == "docker-ce-cli" {
				m := dockerPackageVersion.FindStringSubmatch(v)
				if m == nil || (version != "" && m[1] != version) {
					continue
				}
				version = m[1]
			}
			found = v
			break
		}
		if found == "" {
			return nil, fmt.Errorf("Docker 官方稳定源中未找到匹配的 %s，请刷新版本或检查 APT 源", name)
		}
		packages = append(packages, name+"="+found)
	}
	return packages, nil
}

func installDockerPackages(ctx context.Context, p dockerPlatform, r dockerEngineRequest) (result error) {
	config := map[string]any{}
	if r.DataRoot != "" {
		if err := checkDockerRoot(r.DataRoot); err != nil {
			return err
		}
		config["data-root"] = r.DataRoot
	}
	if len(r.Mirrors) > 0 {
		config["registry-mirrors"] = r.Mirrors
	}
	if len(config) > 0 {
		if _, err := os.Lstat(dockerDaemonFile); !os.IsNotExist(err) {
			return errors.New("已有 daemon.json，请清空自定义设置以保留原配置")
		}
	}
	engineProgress(12, "检查 Docker 官方 APT 源和签名密钥")
	var created dockerNewFiles
	defer func() {
		if result != nil {
			result = errors.Join(result, created.rollback())
		}
	}()
	if err := ensureDockerSource(p, &created); err != nil {
		return err
	}
	engineProgress(22, "更新 APT 软件包索引")
	if err := dockerSystemCommand(ctx, "apt-get", "-o", "Acquire::Retries=2", "-o", "APT::Update::Error-Mode=any", "update"); err != nil {
		return err
	}
	engineProgress(36, "核对稳定版和软件包依赖")
	// Building a cold APT cache is part of installation, not a quick status probe.
	index, err := dockerProbeContext(ctx, "apt-cache", "madison", "docker-ce", "docker-ce-cli", "containerd.io", "docker-buildx-plugin", "docker-compose-plugin")
	if err != nil {
		return fmt.Errorf("读取 Docker 软件包版本失败：%w", err)
	}
	packages, err := dockerAptPackages(p, r.Version, index, r.Action == "compose")
	if err != nil {
		return err
	}
	args := append([]string{"--no-remove", "--no-upgrade", "--no-install-recommends", "-y", "install"}, packages...)
	engineProgress(42, "从官方源下载软件包")
	if err := dockerSystemCommand(ctx, "apt-get", append([]string{"--download-only"}, args...)...); err != nil {
		return err
	}
	current, err := inspectDockerEngine()
	if err != nil {
		return err
	}
	if current.Action != r.Action {
		return errors.New("下载期间 Docker 环境发生变化，请重新检测")
	}
	if len(config) > 0 {
		if err := checkDockerRoot(r.DataRoot); err != nil {
			return err
		}
		data, err := json.MarshalIndent(config, "", "  ")
		if err != nil {
			return err
		}
		if err := created.create(dockerDaemonFile, data, 0644); err != nil {
			return err
		}
	}
	// Once dpkg can have started, packages may depend on these files.
	created = nil
	engineProgress(62, "安装已校验的软件包")
	return dockerSystemCommand(ctx, "apt-get", args...)
}

var dockerPackageLog = regexp.MustCompile(`^(Get:[0-9]+ .* |Unpacking |Setting up )(docker-ce(?:-cli)?|containerd\.io|docker-buildx-plugin|docker-compose-plugin) `)
var dockerCommandURL = regexp.MustCompile(`(?i)https?://[^\s]+`)

func dockerSystemCommand(ctx context.Context, name string, args ...string) error {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C", "DEBIAN_FRONTEND=noninteractive", "NEEDRESTART_MODE=l")
	cmd.WaitDelay = 3 * time.Second
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.Stderr = cmd.Stdout
	if err := cmd.Start(); err != nil {
		return err
	}
	stopClose := context.AfterFunc(ctx, func() { _ = pipe.Close() })
	defer stopClose()
	// Report only known package names. APT output can include private repositories.
	var tail string
	scanner := bufio.NewScanner(pipe)
	for scanner.Scan() {
		line := scanner.Text()
		if match := dockerPackageLog.FindStringSubmatch(line); match != nil {
			switch match[1] {
			case "Unpacking ":
				engineProgress(64, "解包 "+match[2])
			case "Setting up ":
				engineProgress(74, "配置 "+match[2])
			default:
				engineProgress(46, "下载 "+match[2])
			}
		}
		tail += dockerCommandURL.ReplaceAllString(line, "[软件源]") + "\n"
		if len(tail) > 900 {
			tail = tail[len(tail)-900:]
		}
	}
	if scanner.Err() != nil {
		_, _ = io.Copy(io.Discard, pipe)
	}
	err = cmd.Wait()
	if ctx.Err() != nil {
		return errors.New("Docker 操作超时，请重新检测服务器状态")
	}
	if err != nil {
		return fmt.Errorf("%s 执行失败：%w %s", name, err, strings.TrimSpace(tail))
	}
	return nil
}
