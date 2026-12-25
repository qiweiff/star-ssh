package main

import (
	"archive/zip"
	"bufio"
	"bytes"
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
	"time"
)

const xrayServiceName = "star-ssh-xray"
const maxXrayFile = 64 << 20
const maxXrayConfig = 512 << 10

var (
	xrayPath    = regexp.MustCompile(`^/[A-Za-z0-9_./-]+$`)
	xrayRelease = regexp.MustCompile(`^release-([0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5})-[0-9]+$`)
	xrayUpload  = regexp.MustCompile(`^upload-[a-f0-9]{32}\.zip$`)
)

type storeStatus struct {
	Arch       string `json:"arch"`
	Dir        string `json:"dir"`
	Version    string `json:"version"`
	State      string `json:"state"`
	Configured bool   `json:"configured"`
	Boot       bool   `json:"boot"`
	Blocked    string `json:"blocked,omitempty"`
	External   bool   `json:"external"`
}

// Only fixed application operations are accepted. No catalog text is interpreted
// by the service manager or a shell.
func storeCommand(args []string, input io.Reader) (any, error) {
	if len(args) != 1 && !(len(args) == 5 && args[0] == "install") {
		return nil, errors.New("无效的应用商店操作")
	}
	action := args[0]
	root := remoteDataDir()
	st := storeStatus{Arch: runtime.GOARCH, Dir: filepath.Join(root, dataLayout.Persistent.Apps, "xray"), State: "stopped"}
	switch {
	case os.Geteuid() != 0:
		st.Blocked = "管理 Xray-core 需要 root 权限"
	case hostServices.kind != systemd:
		st.Blocked = "需要运行中的 systemd"
	case !xrayPath.MatchString(st.Dir):
		st.Blocked = "Xray 安装路径仅支持英文、数字、点、下划线和短横线"
	}
	if st.Blocked != "" {
		if action == "status" {
			return st, nil
		}
		return nil, errors.New(st.Blocked)
	}
	create := action == "prepare"
	base, err := managedDataDirectory(root, dataLayout.Persistent.Apps, create)
	if err == nil {
		st.Dir = filepath.Join(base, "xray")
		if !xrayPath.MatchString(st.Dir) {
			return nil, errors.New("不支持的应用数据路径")
		}
		err = privateProgramDirectory(st.Dir, create)
	}
	if err != nil && !(action == "status" && errors.Is(err, os.ErrNotExist)) {
		return nil, err
	}
	if err == nil {
		info, err := os.Lstat(st.Dir)
		if err != nil || info.Mode().Perm() != 0700 {
			return nil, errors.New("Xray 目录必须为私有目录（0700）")
		}
		if action != "status" {
			lock, err := lockConfigFile(filepath.Join(st.Dir, ".lock"))
			if err != nil {
				return nil, err
			}
			defer lock.Close()
		}
	}
	dir := st.Dir
	svc := xrayService(dir)
	current, err := os.Readlink(filepath.Join(dir, "active"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if current != "" {
		match := xrayRelease.FindStringSubmatch(current)
		if match == nil {
			return nil, errors.New("不受支持的 Xray 安装记录")
		}
		if err := privateProgramDirectory(filepath.Join(dir, current), false); err != nil {
			return nil, err
		}
		st.Version = match[1]
	}
	unit, _, err := readRegularFile(hostServices.path(svc))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	properties, showErr := serviceCommand("systemctl", "show", "--property=FragmentPath,DropInPaths,LoadState", svc.name+".service")
	if showErr != nil {
		return nil, errors.New("无法核对 Xray 系统服务，请检查 systemd")
	}
	if (err == nil && string(unit) != svc.customUnit) || !ownXrayUnit(properties, hostServices.path(svc), err == nil) {
		st.External = true
		st.Blocked = "检测到其他服务定义或不同的数据目录，请先核对 star-ssh-xray.service"
	} else if current == "" && externalXray() {
		st.External = true
		st.Blocked = "检测到外部安装的 Xray，保留现有服务和配置"
	}
	config := filepath.Join(dir, "config.json")
	if info, e := os.Lstat(config); e == nil {
		if !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Mode().Perm()&0022 != 0 {
			return nil, errors.New("配置文件不安全")
		}
		st.Configured = true
	} else if !errors.Is(e, os.ErrNotExist) {
		return nil, e
	}
	if st.Blocked != "" {
		if action == "status" {
			return st, nil
		}
		return nil, errors.New(st.Blocked)
	}
	if current != "" {
		st.State, err = hostServices.state(svc)
		if err != nil {
			return nil, err
		}
		st.Boot = hostServices.enabled(svc)
	}
	if action == "status" || action == "prepare" {
		return st, nil
	}
	if st.State == "starting" || st.State == "stopping" {
		return nil, errors.New("服务正在切换状态，请稍后操作")
	}
	if st.State == "running" && !st.Configured && action == "install" {
		return nil, errors.New("运行中的 Xray 已缺少配置，请先停止服务并修复配置")
	}
	if action == "install" && len(args) == 5 {
		if args[4] != st.Version+"@"+st.State {
			return nil, errors.New("Xray 版本或运行状态已改变，请刷新并重新确认")
		}
		err = st.install(svc, current, args[1], args[2], args[3])
		return map[string]bool{"ok": err == nil}, err
	}
	if current == "" {
		return nil, errors.New("尚未安装 Xray-core")
	}
	active := filepath.Join(dir, "active")
	switch action {
	case "config":
		if st.State == "running" {
			return nil, errors.New("请先停止服务，再修改配置")
		}
		data, e := io.ReadAll(io.LimitReader(input, maxXrayConfig+1))
		if e != nil || len(data) > maxXrayConfig || !json.Valid(data) || !bytes.HasPrefix(bytes.TrimSpace(data), []byte("{")) {
			return nil, errors.New("请提供不超过 512 KiB 的 JSON 对象")
		}
		staged, e := stageFile(dir, data)
		if e != nil {
			return nil, e
		}
		defer os.Remove(staged)
		if e = os.Chmod(staged, 0644); e != nil {
			return nil, e
		}
		if e = checkXray(active, staged, st.Version); e != nil {
			return nil, e
		}
		err = os.Rename(staged, config)
	case "read":
		data, _, e := readRegularFile(config)
		if e != nil {
			return nil, e
		}
		return map[string]string{"text": string(data)}, nil
	case "start", "enable":
		if !st.Configured {
			return nil, errors.New("请先导入并校验配置")
		}
		if err = checkXray(active, config, st.Version); err == nil {
			if action == "enable" {
				err = hostServices.setBoot(svc, true)
			} else {
				err = startXray(svc)
			}
		}
	case "disable":
		err = hostServices.setBoot(svc, false)
	case "stop":
		err = hostServices.stop(svc)
	case "logs":
		text, e := serviceCommand("journalctl", "--no-pager", "--quiet", "-n", "100", "-u", svc.name+".service")
		if len(text) > 65536 {
			text = text[len(text)-65536:]
		}
		return map[string]string{"text": text}, e
	case "uninstall":
		if st.State == "running" {
			return nil, errors.New("请先停止服务，再卸载")
		}
		if err = hostServices.remove(svc); err == nil {
			if err = os.Remove(active); err == nil {
				err = os.RemoveAll(filepath.Join(dir, current))
			}
		}
	default:
		return nil, errors.New("未知的应用操作")
	}
	return map[string]bool{"ok": err == nil}, err
}

// A transient, vendor-supplied or overridden unit must not inherit the
// privileges or lifecycle controls of the store's own service.
func ownXrayUnit(properties, expected string, exists bool) bool {
	p := make(map[string]string)
	for _, line := range strings.Split(properties, "\n") {
		k, value, ok := strings.Cut(line, "=")
		if ok {
			p[k] = value
		}
	}
	if _, ok := p["DropInPaths"]; !ok || p["DropInPaths"] != "" {
		return false
	}
	if p["LoadState"] == "not-found" {
		return p["FragmentPath"] == ""
	}
	return exists && p["LoadState"] == "loaded" && p["FragmentPath"] == expected
}

func externalXray() bool {
	if _, err := exec.LookPath("xray"); err == nil {
		return true
	}
	for _, p := range []string{"/usr/bin/xray", "/usr/local/bin/xray", "/etc/xray", "/usr/local/etc/xray", "/etc/systemd/system/xray.service", "/usr/lib/systemd/system/xray.service", "/run/systemd/system/xray.service"} {
		if _, err := os.Lstat(p); !errors.Is(err, os.ErrNotExist) {
			return true
		}
	}
	return false
}

func (st storeStatus) install(svc managedService, current, file, version, digest string) error {
	if !xrayUpload.MatchString(file) || !xrayRelease.MatchString("release-"+version+"-0") {
		return errors.New("无效的安装包或版本")
	}
	path := filepath.Join(st.Dir, file)
	defer os.Remove(path)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxXrayFile {
		return errors.New("无效的上传文件")
	}
	data, err := os.ReadFile(path)
	if err != nil || nginxDigest(data) != digest {
		return errors.New("安装包传输校验失败")
	}
	stage, err := os.MkdirTemp(st.Dir, "release-"+version+"-")
	if err != nil {
		return err
	}
	defer func() {
		// Do not remove a release once it is the active target, even if recovery failed.
		target, e := os.Readlink(filepath.Join(st.Dir, "active"))
		if errors.Is(e, os.ErrNotExist) || (e == nil && target != filepath.Base(stage)) {
			_ = os.RemoveAll(stage)
		}
	}()
	if err = extractXray(data, stage, st.Arch); err != nil {
		return err
	}
	config := ""
	if st.Configured {
		config = filepath.Join(st.Dir, "config.json")
	}
	if err = checkXray(stage, config, version); err != nil {
		return err
	}
	// Publish the recoverable installation record before creating a system
	// unit. An interrupted first install can then be uninstalled or retried.
	if err = switchXray(st.Dir, filepath.Base(stage)); err != nil {
		return err
	}
	if err = hostServices.prepare(svc); err != nil {
		if current != "" {
			return errors.Join(err, switchXray(st.Dir, current))
		}
		path := hostServices.path(svc)
		if content, _, e := readRegularFile(path); e == nil && string(content) == svc.customUnit {
			if e = os.Remove(path); e != nil {
				return errors.Join(err, e)
			}
			_, _ = serviceCommand("systemctl", "daemon-reload")
		}
		return errors.Join(err, os.Remove(filepath.Join(st.Dir, "active")))
	}
	if st.State == "running" {
		if err = startXray(svc); err != nil {
			if e := switchXray(st.Dir, current); e != nil {
				return errors.Join(err, e)
			}
			if e := startXray(svc); e != nil {
				return fmt.Errorf("升级失败，旧版本已恢复但重启失败: %w", e)
			}
			return fmt.Errorf("升级失败，已恢复旧版本: %w", err)
		}
	}
	if current != "" {
		return os.RemoveAll(filepath.Join(st.Dir, current))
	}
	return nil
}

func switchXray(dir, target string) error {
	tmp := filepath.Join(dir, ".next")
	if err := os.Remove(tmp); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.Symlink(target, tmp); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, "active"))
}

func extractXray(data []byte, dir, arch string) error {
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return errors.New("无效的 Xray 压缩包")
	}
	files := map[string]os.FileMode{"xray": 0755, "geoip.dat": 0644, "geosite.dat": 0644}
	for _, f := range z.File {
		mode, ok := files[f.Name]
		if !ok {
			continue
		}
		if mode == 0 || !f.Mode().IsRegular() || f.UncompressedSize64 > maxXrayFile || f.UncompressedSize64 == 0 {
			return errors.New("安装包内容异常")
		}
		reader, e := f.Open()
		if e != nil {
			return e
		}
		stream := bufio.NewReader(reader)
		if f.Name == "xray" {
			content, _ := stream.Peek(20)
			machine := map[string]byte{"amd64": 62, "arm64": 183}[arch]
			if len(content) < 20 || !bytes.HasPrefix(content, []byte("\x7fELF\x02\x01")) || machine == 0 || content[18] != machine || content[19] != 0 {
				reader.Close()
				return errors.New("Xray 与服务器架构不匹配")
			}
		}
		output, e := os.OpenFile(filepath.Join(dir, f.Name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if e != nil {
			reader.Close()
			return e
		}
		written, e := io.Copy(output, io.LimitReader(stream, maxXrayFile+1))
		if errors.Join(e, output.Close(), reader.Close()) != nil || written > maxXrayFile {
			return errors.New("安装包解压失败")
		}
		// The SSH login's umask may be 0077. The dynamic service user must
		// still be able to use the validated files inside its private mount.
		if e = os.Chmod(filepath.Join(dir, f.Name), mode); e != nil {
			return e
		}
		files[f.Name] = 0
	}
	for _, v := range files {
		if v != 0 {
			return errors.New("安装包缺少程序或地理数据")
		}
	}
	return os.Chmod(dir, 0755)
}

func startXray(s managedService) error {
	if err := hostServices.restart(s); err != nil {
		return err
	}
	time.Sleep(1200 * time.Millisecond)
	if state, err := hostServices.state(s); err != nil || state != "running" {
		return errors.New("服务启动失败，请检查应用日志")
	}
	return nil
}

// RuntimeDirectory is private to the dynamic user. Config and binaries live
// under the root-only app directory and are mounted read-only inside the unit.
func xrayProperties(run, bin, config string) []string {
	props := []string{"DynamicUser=yes", "NoNewPrivileges=yes", "PrivateTmp=yes", "ProtectHome=yes", "ProtectSystem=strict", "CapabilityBoundingSet=", "RuntimeDirectory=" + run, "RuntimeDirectoryMode=0700", "BindReadOnlyPaths=" + bin + ":/run/" + run + "/app", "Environment=XRAY_LOCATION_ASSET=/run/" + run + "/app"}
	if config != "" {
		props = append(props, "BindReadOnlyPaths="+config+":/run/"+run+"/config.json")
	}
	return props
}

func xrayService(dir string) managedService {
	props := xrayProperties(xrayServiceName, filepath.Join(dir, "active"), filepath.Join(dir, "config.json"))
	unit := "[Unit]\nDescription=StarSSH managed Xray-core\nAfter=network-online.target\n\n[Service]\nType=exec\n" + strings.Join(props, "\n") + "\nExecStart=/run/star-ssh-xray/app/xray run -c /run/star-ssh-xray/config.json\n\n[Install]\nWantedBy=multi-user.target\n"
	return managedService{name: xrayServiceName, customUnit: unit}
}

func checkXray(bin, config, version string) error {
	const run = "star-ssh-xray-check"
	args := []string{"--wait", "--quiet", "--collect", "--pipe", "--property=PrivateNetwork=yes"}
	for _, p := range xrayProperties(run, bin, config) {
		args = append(args, "--property="+p)
	}
	args = append(args, "/usr/bin/env", "/run/"+run+"/app/xray")
	result, err := serviceCommand("systemd-run", append(args, "version")...)
	if err != nil || !strings.HasPrefix(result, "Xray "+version+" ") {
		return errors.New("Xray 版本校验失败，请检查 systemd 隔离环境和安装包")
	}
	if config != "" {
		if _, err = serviceCommand("systemd-run", append(args, "run", "-test", "-c", "/run/"+run+"/config.json")...); err != nil {
			return errors.New("Xray 配置校验失败，原配置未修改。请检查 JSON 字段与所选版本是否兼容")
		}
	}
	return nil
}
