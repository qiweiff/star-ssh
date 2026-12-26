package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

type nginxTarget struct {
	Platform   string `json:"platform"`
	Repository string `json:"repository"`
}

func currentNginxTarget() nginxTarget {
	return nginxTarget{"linux-" + runtime.GOARCH, nginxRepository(readKeyValueFile("/etc/os-release", "="))}
}

// Do not guess a distribution from ID_LIKE. Packages use the target's dynamic loader and libraries.
func nginxRepository(osInfo map[string]string) string {
	version := osInfo["VERSION_ID"]
	major, _, _ := strings.Cut(version, ".")
	switch id := osInfo["ID"]; id {
	case "ubuntu", "debian":
		if code := osInfo["VERSION_CODENAME"]; regexp.MustCompile(`^[a-z]+$`).MatchString(code) {
			return id + "/" + code
		}
	case "rhel", "centos", "rocky", "almalinux", "ol":
		if regexp.MustCompile(`^\d+$`).MatchString(major) {
			return "centos/" + major
		}
	case "amzn", "sles":
		if regexp.MustCompile(`^\d+$`).MatchString(major) {
			return id + "/" + major
		}
	case "alpine":
		parts := strings.Split(version, ".")
		if len(parts) >= 2 && regexp.MustCompile(`^\d+\.\d+$`).MatchString(strings.Join(parts[:2], ".")) {
			return "alpine/v" + strings.Join(parts[:2], ".")
		}
	}
	return ""
}

func nginxDigest(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }

func installSiteCertsNginx(upload, source, version, digest string) (NginxStatus, error) {
	// Never consume or remove the system's nginx executable, even on a malformed invocation.
	if !regexp.MustCompile(`^/var/lib/star-ssh/site-certs/nginx-install-[0-9a-f]{32}$`).MatchString(upload) {
		return NginxStatus{}, errors.New("无效的 Nginx 上传路径")
	}
	defer os.Remove(upload)
	info, err := os.Lstat(upload)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 64<<20 {
		return NginxStatus{}, errors.New("Nginx 安装文件不存在或超出大小限制")
	}
	data, err := os.ReadFile(upload)
	if err != nil || nginxDigest(data) != digest {
		return NginxStatus{}, errors.New("Nginx 传输校验失败，请重新下载")
	}
	switch source {
	case "stable", "mainline":
		data, err = officialNginxBinary(currentNginxTarget(), data, version)
		if err != nil {
			return NginxStatus{}, err
		}
	case "bundled", "starssh":
	default:
		return NginxStatus{}, errors.New("未知的 Nginx 安装来源")
	}
	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return NginxStatus{}, err
	}
	defer lock.Close()
	if err := installManagedNginx(paths, data, version, source); err != nil {
		return NginxStatus{}, err
	}
	return siteCertsNginxStatus()
}

func installManagedNginx(paths nginxPaths, data []byte, version, source string) error {
	dir := filepath.Dir(paths.bin)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	staged, err := stageFile(dir, data)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	if err := os.Chmod(staged, 0700); err != nil {
		return err
	}
	actual, err := nginxVersion(staged)
	if err != nil {
		return fmt.Errorf("无法运行所选 Nginx，请检查服务器依赖或选择内置版：%w", err)
	}
	if actual != "nginx/"+version {
		return errors.New("下载的程序与所选 Nginx 版本不一致，已取消安装")
	}
	pid, running := readRunningNginxPID(paths.pid)
	if running && !isNginxExecutable(paths, pid) {
		return errors.New("无法确认正在运行的 Nginx 归属，已取消安装")
	}
	// Validate with the same prefix, snippets, sites and certificates before any stop.
	// Save the generated files too, so a failed switch can restore the previous layout.
	files := []websiteFileChange{}
	for _, path := range []string{paths.conf, paths.mimeTypes, acmeChallengeIncludePath(), paths.bin + ".source"} {
		snapshot, err := readWebsiteFile(path)
		if errors.Is(err, os.ErrNotExist) {
			snapshot = websiteFileChange{path: path, mode: 0600}
		} else if err != nil {
			return err
		}
		files = append(files, snapshot)
	}
	restore := func(cause error) error {
		for _, file := range files {
			cause = errors.Join(cause, file.write(file.before))
		}
		return cause
	}
	if err := syncNginxBaseConfig(paths); err != nil {
		return restore(err)
	}
	if err := testNginxConfigFile(staged, paths.root, paths.conf); err != nil {
		return restore(fmt.Errorf("新版本不兼容当前配置，未切换：%w", err))
	}
	return swapManagedNginx(paths, staged, source, running, restore)
}

// Keep the old inode until the new master starts. Never change the system nginx unit.
func swapManagedNginx(paths nginxPaths, staged, source string, running bool, restore func(error) error) error {
	// An instance launched by hand must stay independent even on a systemd host.
	managed := false
	if running {
		if err := checkNginxPorts(paths, configuredNginxListeners(paths.confD)); err != nil {
			return restore(err)
		}
		state, err := hostServices.state(nginxService(paths))
		if err != nil {
			return restore(err)
		}
		if state == "starting" || state == "stopping" {
			return restore(errors.New("Nginx 正在启动或停止，请稍后再试"))
		}
		managed = state == "running"
	}
	backup := staged + ".previous"
	previous := false
	if st, err := os.Lstat(paths.bin); err == nil {
		if !st.Mode().IsRegular() {
			return restore(errors.New("StarSSH 的 Nginx 路径不是普通文件，已取消安装"))
		}
		if err := os.Link(paths.bin, backup); err != nil {
			return restore(err)
		}
		previous = true
	} else if !os.IsNotExist(err) {
		return restore(err)
	}

	stop := stopNginxProcess
	if managed {
		stop = stopManagedNginx
	}
	start := func() error {
		if !running {
			return nil
		}
		var err error
		if managed {
			err = startNginxService(paths, false)
		} else {
			err = runNginx(paths)
		}
		if err != nil {
			return err
		}
		return waitForManagedNginx(paths)
	}
	if running {
		if err := stop(paths); err != nil {
			os.Remove(backup)
			return restore(err)
		}
	}
	err := os.Rename(staged, paths.bin)
	if err == nil {
		err = writeAtomicFile(paths.bin+".source", []byte(source), 0600)
	}
	if err == nil {
		err = start()
	}
	if err == nil {
		if previous {
			os.Remove(backup)
		}
		return nil
	}
	if running {
		if _, live := readRunningNginxPID(paths.pid); managed || live {
			if stopErr := stop(paths); stopErr != nil {
				return errors.Join(err, stopErr, fmt.Errorf("请检查备份 %s", backup))
			}
		}
	}
	if previous {
		if rollbackErr := os.Rename(backup, paths.bin); rollbackErr != nil {
			return restore(errors.Join(err, rollbackErr, fmt.Errorf("旧版保留在 %s", backup)))
		}
	} else {
		os.Remove(paths.bin)
	}
	err = restore(err)
	if startErr := start(); startErr != nil {
		return errors.Join(err, fmt.Errorf("恢复原服务失败：%w", startErr))
	}
	return fmt.Errorf("安装未完成，已撤销切换：%w", err)
}

// A successful launcher exit alone does not guarantee the daemon survived forking.
func waitForManagedNginx(paths nginxPaths) error {
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if pid, live := readRunningNginxPID(paths.pid); live && isNginxExecutable(paths, pid) {
			time.Sleep(150 * time.Millisecond)
			if current, stillLive := readRunningNginxPID(paths.pid); stillLive && current == pid && isNginxExecutable(paths, current) {
				return nil
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	return errors.New("未检测到所选 Nginx 的主进程，请检查错误日志")
}
