package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const maxStoreFile = 64 << 20
const maxStoreConfig = 512 << 10

// Never forward systemd-run diagnostics verbatim. They can include paths
// and user configuration. A missing system bus is not a version mismatch.
func storeValidationError(output string, err, fallback error) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return errors.New("systemd-run 校验超时，请检查服务器状态")
	}
	if err != nil && (strings.Contains(output, "Failed to connect to bus") ||
		strings.Contains(output, "Failed to connect to system scope bus")) {
		return errors.New("systemd-run 无法连接 D-Bus 系统总线，请检查 dbus 服务")
	}
	return fallback
}

var (
	storePath    = regexp.MustCompile(`^/[A-Za-z0-9_./-]+$`)
	storeRelease = regexp.MustCompile(`^release-([0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5})-[0-9]+$`)
)

// A transient, vendor-supplied or overridden unit must not inherit the
// privileges or lifecycle controls of the store's own service.
func ownStoreUnit(properties, expected string, exists bool) bool {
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

func switchStoreRelease(dir, target string) error {
	tmp := filepath.Join(dir, ".next")
	if err := os.Remove(tmp); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.Symlink(target, tmp); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, "active"))
}

func restartStoreService(s managedService) error {
	if err := hostServices.restart(s); err != nil {
		return err
	}
	time.Sleep(1200 * time.Millisecond)
	if state, err := hostServices.state(s); err != nil || state != "running" {
		return errors.New("服务启动失败，请检查应用日志")
	}
	return nil
}

// Each service and offline verifier gets a separate private runtime directory.
// Only its own configuration is mounted, even for multi-service packages.
func storeProperties(run, bin, config string) []string {
	props := []string{"DynamicUser=yes", "NoNewPrivileges=yes", "PrivateTmp=yes", "ProtectHome=yes", "ProtectSystem=strict", "CapabilityBoundingSet=", "RuntimeDirectory=" + run, "RuntimeDirectoryMode=0700", "BindReadOnlyPaths=" + bin + ":/run/" + run + "/app"}
	if config != "" {
		props = append(props, "BindReadOnlyPaths="+config+":/run/"+run+"/config.json")
	}
	return props
}

// An adapter supplies the application-specific checks. The store owns all
// service operations, version changes and the configuration transaction.
type storeAdapter struct {
	service  func(dir, id string) storeService
	extract  func(data []byte, dir, version, arch string) error
	external func() bool
	lock     func(action string) (io.Closer, error)
}

type storeService struct {
	id       string
	unit     managedService
	config   string
	initial  func() ([]byte, error)
	validate func([]byte) error
	check    func(bin, config, version string) (storeAttachments, error)
}

// Optional companion files (e.g. certificate copies) are published only on
// commit. The returned undo function restores the exact previous files.
type storeAttachments func() (func() error, error)

func (a storeAttachments) deploy() (func() error, error) {
	if a == nil {
		return func() error { return nil }, nil
	}
	return a()
}

var errStoreChanged = errors.New("配置、版本或运行状态已改变，请重新读取后再操作")

func (a storeAdapter) command(spec storeSpec, st storeStatus, req storeRequest, input io.Reader) (any, error) {
	blocked := func(reason string) (any, error) {
		if req.action != "status" {
			return nil, errors.New(reason)
		}
		st.Blocked = reason
		return st, nil
	}
	if hostServices.kind != systemd {
		return blocked("需要运行中的 systemd")
	}
	if !storePath.MatchString(st.Dir) {
		return blocked("安装路径仅支持英文、数字、点、下划线和短横线")
	}
	active := filepath.Join(st.Dir, "active")
	current, err := currentStoreRelease(active)
	if err != nil {
		return nil, err
	}
	if current != "" {
		match := storeRelease.FindStringSubmatch(current)
		if match == nil {
			return nil, errors.New("无法识别应用安装记录")
		}
		if err = privateProgramDirectory(filepath.Join(st.Dir, current), false); err != nil {
			return nil, err
		}
		st.Version = match[1]
	} else if a.external != nil && a.external() {
		st.External = true
		return blocked("检测到外部安装，保留现有服务和配置")
	}
	services := make([]storeService, 0, len(spec.Services))
	for _, name := range spec.Services {
		svc := a.service(st.Dir, name)
		if svc.id != name || svc.unit.name != "star-ssh-"+name {
			return nil, errors.New("应用服务定义不匹配")
		}
		ok, e := svc.owned()
		if e != nil {
			return nil, e
		}
		if !ok {
			st.External = true
			return blocked("检测到其他服务定义或不同的数据目录，请核对 " + svc.unit.name + ".service")
		}
		state, e := hostServices.state(svc.unit)
		if e != nil {
			return nil, e
		}
		configured, e := hasStoreConfig(svc.config)
		if e != nil {
			return nil, e
		}
		st.Services[name] = storeServiceStatus{State: state, Configured: configured, Boot: current != "" && hostServices.enabled(svc.unit)}
		services = append(services, svc)
	}
	st.State = storePackageState(st.Services)
	if req.action == "status" {
		return st, nil
	}
	if req.service == "" {
		if err = st.allowPackageAction(spec, req); err != nil {
			return nil, err
		}
		if req.action == "prepare" {
			return st, nil
		}
	}
	if current == "" && req.action != "install" {
		return nil, errors.New("尚未安装应用")
	}
	if a.lock != nil {
		lock, e := a.lock(req.action)
		if e != nil {
			return nil, e
		}
		if lock != nil {
			defer lock.Close()
		}
	}
	switch req.action {
	case "install":
		err = a.install(spec, st, services, current, req.params[0], req.params[1], req.params[2])
	case "uninstall":
		// Waiting for a package-specific lock may have allowed an operator
		// to start a service or replace its definition. Check all siblings
		// again before removing the first unit.
		for _, svc := range services {
			if err = svc.unchanged(active, current, st.Services[svc.id].State); err != nil {
				return nil, err
			}
		}
		for _, svc := range services {
			if err = hostServices.remove(svc.unit); err != nil {
				return nil, err
			}
		}
		if err = os.Remove(active); err == nil {
			err = os.RemoveAll(filepath.Join(st.Dir, current))
		}
	default:
		for _, svc := range services {
			if svc.id == req.service {
				return svc.run(st, current, req, input)
			}
		}
		return nil, errors.New("未找到应用服务")
	}
	return map[string]bool{"ok": err == nil}, err
}

func currentStoreRelease(active string) (string, error) {
	current, err := os.Readlink(active)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	return current, err
}

// Transitions block package operations even if a sibling is already running.
func storePackageState(services map[string]storeServiceStatus) string {
	priority := map[string]int{"stopped": 0, "failed": 1, "running": 2, "starting": 3, "stopping": 4}
	state := "stopped"
	for _, s := range services {
		if priority[s.State] > priority[state] {
			state = s.State
		}
	}
	return state
}

func (st storeStatus) allowPackageAction(spec storeSpec, req storeRequest) error {
	if req.action == "install" && req.params[3] != st.Version+"@"+st.State {
		return errStoreChanged
	}
	for _, name := range spec.Services {
		service := st.Services[name]
		switch service.State {
		case "stopped", "failed":
		case "running":
			if req.action == "uninstall" || !spec.LiveUpgrade || len(spec.Services) != 1 || st.Version == "" {
				return fmt.Errorf("请先停止 %s，再切换版本或卸载", name)
			}
			if !service.Configured {
				return errors.New("运行中缺少原配置，请先停止服务")
			}
		default:
			return errors.New("服务正在切换状态，请稍后操作")
		}
	}
	return nil
}

func (s storeService) owned() (bool, error) {
	path := hostServices.path(s.unit)
	unit, _, err := readRegularFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	properties, e := serviceCommand("systemctl", "show", "--property=FragmentPath,DropInPaths,LoadState", s.unit.name+".service")
	if e != nil {
		return false, errors.New("无法核对 " + s.unit.name + " 系统服务，请检查 systemd")
	}
	return (err != nil || string(unit) == s.unit.customUnit) && ownStoreUnit(properties, path, err == nil), nil
}

var storeLogColor = regexp.MustCompile(`\x1b\[[0-9;]*m`)

func (s storeService) unchanged(active, current, state string) error {
	// Direct systemctl calls and manual edits are not serialized by the app lock.
	if ok, err := s.owned(); err != nil || !ok {
		return errStoreChanged
	}
	next, err := hostServices.state(s.unit)
	target, e := currentStoreRelease(active)
	if err != nil || next != state || e != nil || target != current {
		return errStoreChanged
	}
	return nil
}

func (s storeService) run(st storeStatus, current string, req storeRequest, input io.Reader) (any, error) {
	info := st.Services[s.id]
	if req.action == "logs" {
		text, err := serviceCommand("journalctl", "--no-pager", "--quiet", "-n", "100", "-u", s.unit.name+".service")
		if err != nil {
			return nil, errors.New("无法读取 " + s.id + " 日志")
		}
		if len(text) > 65536 {
			text = text[len(text)-65536:]
		}
		return map[string]string{"text": storeLogColor.ReplaceAllString(text, "")}, nil
	}
	if info.State == "starting" || info.State == "stopping" {
		return nil, errors.New("服务正在切换状态，请稍后操作")
	}
	active := filepath.Join(st.Dir, "active")
	guard := func() error { return s.unchanged(active, current, info.State) }
	restart := func() error { return restartStoreService(s.unit) }
	var err error
	switch req.action {
	case "read", "validate", "apply":
		return s.configure(st, req, input, guard, restart)
	case "start", "restart", "enable":
		if !info.Configured {
			return nil, errors.New("请先保存 " + s.id + " 配置")
		}
		if (req.action == "start" && info.State == "running") || (req.action == "restart" && info.State != "running") {
			return nil, errStoreChanged
		}
		before, e := s.snapshot(st)
		if e != nil {
			return nil, e
		}
		files, e := s.check(active, s.config, st.Version)
		if e != nil {
			return nil, e
		}
		if e = guard(); e != nil {
			return nil, e
		}
		if now, e := s.snapshot(st); e != nil || now.Revision != before.Revision {
			return nil, errStoreChanged
		}
		restore, e := files.deploy()
		if e != nil {
			return nil, e
		}
		if req.action == "enable" {
			err = hostServices.setBoot(s.unit, true)
		} else {
			err = restart()
		}
		if err != nil {
			return nil, errors.Join(err, restore())
		}
	case "disable":
		err = hostServices.setBoot(s.unit, false)
	case "stop":
		err = hostServices.stop(s.unit)
	default:
		return nil, errors.New("不支持的服务操作")
	}
	return map[string]bool{"ok": err == nil}, err
}
