package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const nginxConfTemplate = `# star-ssh managed - do not edit manually
user %s;
worker_processes  1;

error_log  logs/error.log;
pid        run/nginx.pid;

events {
    worker_connections  1024;
}

http {
    include       mime.types;
    default_type  application/octet-stream;

    access_log  logs/access.log;
    client_body_temp_path client_body_temp;
    proxy_temp_path proxy_temp;
    fastcgi_temp_path fastcgi_temp;
    uwsgi_temp_path uwsgi_temp;
    scgi_temp_path scgi_temp;
    sendfile    on;
    keepalive_timeout  65;

    include conf.d/*.conf;
}
`

type NginxStatus struct {
	Target           nginxTarget `json:"target"`
	Source           string      `json:"source,omitempty"`
	Installed        bool        `json:"installed"`
	Version          *string     `json:"version,omitempty"`
	RootPath         string      `json:"rootPath,omitempty"`
	BinPath          string      `json:"binPath,omitempty"`
	ConfigPath       string      `json:"configPath,omitempty"`
	Running          bool        `json:"running"`
	PID              *int        `json:"pid,omitempty"`
	Ports            []uint16    `json:"ports"`
	ListenerWarning  string      `json:"listenerWarning,omitempty"`
	PortsUnavailable bool        `json:"portsUnavailable,omitempty"`
	Uptime           *string     `json:"uptime,omitempty"`
	ErrorLog         *string     `json:"errorLog,omitempty"`
	BootEnabled      bool        `json:"bootEnabled"`
	BootMethod       *string     `json:"bootMethod,omitempty"`
}

type nginxPaths struct {
	root          string
	bin           string
	conf          string
	confD         string
	logs          string
	run           string
	pid           string
	mimeTypes     string
	dockerRuntime string
}

func handleSiteCertsNginx(args []string) {
	if len(args) == 0 {
		fail(2, "usage: star-ssh-helper site-certs nginx <install|status|start|stop|restart|reload|validate-reload|upstream|enable-boot|disable-boot|uninstall>")
	}

	switch args[0] {
	case "install":
		nginxBin := flagValue(args[1:], "--nginx-bin")
		if nginxBin == "" {
			fail(2, "missing --nginx-bin")
		}
		status, err := installSiteCertsNginx(nginxBin, flagValue(args, "--source"), flagValue(args, "--version"), flagValue(args, "--sha256"))
		writeSiteCertsResult(status, err)
	case "status":
		status, err := siteCertsNginxStatus()
		writeSiteCertsResult(status, err)
	case "start", "stop", "restart", "reload", "validate-reload":
		paths := mustNginxPaths()
		if nginxService(paths).invokedByInit() {
			err := nginxProcessCommand(paths, args[0])
			if err != nil {
				fail(1, err.Error())
			}
			return
		}
		status, err := controlSiteCertsNginx(args[0])
		writeSiteCertsResult(status, err)
	case "upstream":
		handleNginxUpstream(args[1:])
	case "enable-boot":
		status, err := setNginxBoot(true)
		writeSiteCertsResult(status, err)
	case "disable-boot":
		status, err := setNginxBoot(false)
		writeSiteCertsResult(status, err)
	case "uninstall":
		status, err := uninstallSiteCertsNginx()
		writeSiteCertsResult(status, err)
	default:
		fail(2, "unknown site-certs nginx command: "+args[0])
	}
}

func renderNginxConf() string {
	currentUser, err := user.Current()
	if err != nil || currentUser.Username == "" {
		return fmt.Sprintf(nginxConfTemplate, "nobody")
	}
	name := currentUser.Username
	if strings.Contains(name, `\`) {
		parts := strings.Split(name, `\`)
		name = parts[len(parts)-1]
	}
	return fmt.Sprintf(nginxConfTemplate, name)
}

func controlSiteCertsNginx(action string) (NginxStatus, error) {
	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return NginxStatus{}, err
	}
	defer lock.Close()

	return controlNginxLocked(paths, action)
}

func controlNginxLocked(paths nginxPaths, action string) (NginxStatus, error) {
	if _, err := os.Stat(paths.bin); err != nil {
		return siteCertsNginxStatus()
	}
	if action == "start" || action == "restart" || action == "reload" || action == "validate-reload" {
		if err := syncNginxBaseConfig(paths); err != nil {
			status, statusErr := siteCertsNginxStatus()
			if statusErr != nil {
				return status, statusErr
			}
			return status, err
		}
	}

	var err error
	switch action {
	case "start":
		if err = testNginxConfig(paths); err == nil {
			err = ensureNginxRunningOrReloaded(paths)
		}
	case "stop":
		err = stopManagedNginx(paths)
	case "restart":
		if err = testNginxConfig(paths); err == nil {
			err = startNginxService(paths, true)
		}
	case "reload":
		err = signalNginx(paths, "reload")
	case "validate-reload":
		err = testNginxConfig(paths)
		if err == nil {
			if _, running := readRunningNginxPID(paths.pid); running {
				err = signalNginx(paths, "reload")
			}
		}
	default:
		err = fmt.Errorf("unknown nginx action: %s", action)
	}
	status, statusErr := siteCertsNginxStatus()
	if err != nil {
		return status, err
	}
	return status, statusErr
}

func syncNginxBaseConfig(paths nginxPaths) error {
	if err := os.MkdirAll(paths.confD, 0o700); err != nil {
		return fmt.Errorf("create nginx conf.d: %w", err)
	}
	for _, dir := range []string{filepath.Dir(paths.bin), paths.logs, paths.run} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("create nginx directory: %w", err)
		}
	}
	if err := os.WriteFile(paths.conf, []byte(renderNginxConf()), 0o600); err != nil {
		return fmt.Errorf("write nginx.conf: %w", err)
	}
	if err := os.WriteFile(paths.mimeTypes, []byte(defaultMimeTypes), 0o600); err != nil {
		return fmt.Errorf("write mime.types: %w", err)
	}
	return writeAcmeChallengeSnippet()
}

func uninstallSiteCertsNginx() (NginxStatus, error) {
	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return NginxStatus{}, err
	}
	defer lock.Close()
	if err := stopDockerWebsiteService(); err != nil {
		return NginxStatus{}, err
	}

	if err := hostServices.remove(nginxService(paths)); err != nil {
		return NginxStatus{}, err
	}
	if err := stopNginxProcess(paths); err != nil {
		return NginxStatus{}, err
	}
	if err := os.RemoveAll(paths.root); err != nil {
		status, statusErr := siteCertsNginxStatus()
		if statusErr != nil {
			return status, statusErr
		}
		return status, err
	}
	return siteCertsNginxStatus()
}

func siteCertsNginxStatus() (NginxStatus, error) {
	paths := mustNginxPaths()
	status := NginxStatus{
		Target:     currentNginxTarget(),
		RootPath:   paths.root,
		BinPath:    paths.bin,
		ConfigPath: paths.conf,
		Ports:      []uint16{},
	}
	if hostServices.kind != "" {
		status.BootMethod = &hostServices.kind
		status.BootEnabled = hostServices.enabled(nginxService(paths))
	}
	if _, err := os.Stat(paths.bin); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return status, nil
		}
		return status, err
	}
	status.Installed = true
	if b, err := os.ReadFile(paths.bin + ".source"); err == nil {
		status.Source = strings.TrimSpace(string(b))
	}
	if version, err := nginxVersion(paths.bin); err == nil && version != "" {
		status.Version = &version
	}
	pid, running := readRunningNginxPID(paths.pid)
	if running && !isNginxExecutable(paths, pid) {
		status.ListenerWarning = fmt.Sprintf("无法确认 PID %d 属于 StarSSH 的 Nginx，请检查 PID 文件。", pid)
	} else if running {
		status.Running = true
		status.PID = &pid
	}
	if status.ListenerWarning == "" {
		wanted := configuredNginxListeners(paths.confD)
		if running || len(wanted) > 0 {
			if listeners, err := readNginxListeners(pid); err != nil {
				status.PortsUnavailable = true
			} else {
				status.Ports = listeners.ports()
				if err := listeners.conflict(wanted); err != nil {
					status.ListenerWarning = err.Error()
				}
			}
		}
	}
	if errorLog := tailFile(paths.logs+"/error.log", 4096); errorLog != "" {
		status.ErrorLog = &errorLog
	}
	return status, nil
}

func nginxService(paths nginxPaths) managedService {
	return managedService{
		name: "star-ssh-nginx", description: "StarSSH isolated Nginx",
		start: "site-certs nginx start", stop: "site-certs nginx stop", reload: "site-certs nginx reload",
		pidFile: paths.pid,
	}
}

func setNginxBoot(enabled bool) (NginxStatus, error) {
	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return NginxStatus{}, err
	}
	defer lock.Close()
	if enabled {
		if _, err := os.Stat(paths.bin); err != nil {
			return NginxStatus{}, fmt.Errorf("无法启用 Nginx 开机启动: %w", err)
		}
	}
	if err := hostServices.setBoot(nginxService(paths), enabled); err != nil {
		return NginxStatus{}, err
	}
	return siteCertsNginxStatus()
}

// A manager callback must not acquire the configuration lock held by its caller.
func nginxProcessCommand(paths nginxPaths, action string) error {
	switch action {
	case "start":
		if err := checkNginxPorts(paths, configuredNginxListeners(paths.confD)); err != nil {
			return err
		}
		if pid, running := readRunningNginxPID(paths.pid); running && isNginxExecutable(paths, pid) {
			// An independently launched master must release its listening sockets
			// before init can launch and track its own process.
			if err := testNginxConfig(paths); err != nil {
				return err
			}
			if err := stopNginxProcess(paths); err != nil {
				return err
			}
		}
		return runNginx(paths)
	case "stop":
		return stopNginxProcess(paths)
	case "reload":
		return signalNginx(paths, "reload")
	default:
		return fmt.Errorf("unknown Nginx process action: %s", action)
	}
}

func isNginxExecutable(paths nginxPaths, pid int) bool {
	binary, err := os.Stat(paths.bin)
	if err != nil {
		return false
	}
	process, err := os.Stat(fmt.Sprintf("/proc/%d/exe", pid))
	return err == nil && os.SameFile(process, binary)
}

func ensureNginxRunningOrReloaded(paths nginxPaths) error {
	if _, running := readRunningNginxPID(paths.pid); running {
		return signalNginx(paths, "reload")
	}
	return startNginxService(paths, false)
}

func startNginxService(paths nginxPaths, restart bool) error {
	// Check before asking init to stop a working instance. The service
	// manager may only report a generic failure if another process races us.
	wanted := configuredNginxListeners(paths.confD)
	if err := checkNginxPorts(paths, wanted); err != nil {
		return err
	}
	start := hostServices.start
	if restart {
		start = hostServices.restart
	}
	logStart := nginxLogSize(paths)
	if err := start(nginxService(paths)); err != nil {
		return nginxFailure(paths, wanted, logStart, err)
	}
	return nil
}

func stopManagedNginx(paths nginxPaths) error {
	if err := hostServices.stop(nginxService(paths)); err != nil {
		return err
	}
	// The bundled Nginx can also have been started from a shell.
	return stopNginxProcess(paths)
}

func stopNginxProcess(paths nginxPaths) error {
	pid, running := readRunningNginxPID(paths.pid)
	if !running || !isNginxExecutable(paths, pid) {
		return nil
	}
	if err := signalNginx(paths, "stop"); err != nil {
		return err
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		if _, running := readRunningNginxPID(paths.pid); !running {
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("等待 Nginx 停止超时")
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func mustNginxPaths() nginxPaths {
	return nginxPathsForRoot(filepath.Join(remoteDataDir(), dataLayout.Persistent.Nginx))
}

func nginxPathsForRoot(root string) nginxPaths {
	return nginxPaths{
		root:          root,
		bin:           filepath.Join(root, "sbin", "nginx"),
		conf:          filepath.Join(root, "conf", "nginx.conf"),
		confD:         filepath.Join(root, "conf", "conf.d"),
		logs:          filepath.Join(root, "logs"),
		run:           filepath.Join(root, "run"),
		pid:           filepath.Join(root, "run", "nginx.pid"),
		mimeTypes:     filepath.Join(root, "conf", "mime.types"),
		dockerRuntime: dockerWebsiteRuntime,
	}
}

func lockNginxConfig(paths nginxPaths) (*os.File, error) {
	dir := filepath.Dir(paths.root)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create Nginx config lock directory: %w", err)
	}
	// Keep the lock outside the instance directory so uninstall can remove it safely.
	return lockConfigFile(filepath.Join(dir, dataLayout.Runtime.NginxConfigLock))
}

func lockConfigFile(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open config lock %s: %w", path, err)
	}
	for {
		err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX)
		if err == nil {
			return file, nil
		}
		if !errors.Is(err, syscall.EINTR) {
			file.Close()
			return nil, fmt.Errorf("acquire config lock %s: %w", path, err)
		}
	}
}

func runNginx(paths nginxPaths) error {
	return runNginxConfig(paths.bin, paths.root, paths.conf)
}

func runNginxConfig(binPath string, rootPath string, configPath string) error {
	command := exec.Command(binPath, "-e", "stderr", "-p", rootPath+"/", "-c", configPath)
	output, err := command.CombinedOutput()
	if err != nil {
		return fmt.Errorf("start nginx: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

func signalNginx(paths nginxPaths, signal string) error {
	if signal == "reload" {
		return reloadNginx(paths)
	}
	if _, running := readRunningNginxPID(paths.pid); !running {
		return nil
	}
	return signalNginxConfig(paths.bin, paths.root, paths.conf, signal)
}

var reloadNginx = reloadManagedNginx

func reloadManagedNginx(paths nginxPaths) error {
	pid, running := readRunningNginxPID(paths.pid)
	if !running || !isNginxExecutable(paths, pid) {
		return errors.New("未检测到 StarSSH 的 Nginx 主进程，请先启动 Nginx")
	}
	wanted := configuredNginxListeners(paths.confD)
	if err := checkNginxPorts(paths, wanted); err != nil {
		return err
	}
	// nginx -s only acknowledges delivery of SIGHUP. On a bind failure the
	// master keeps its previous workers and configuration indefinitely.
	before, err := nginxChildren(pid)
	if err != nil {
		return fmt.Errorf("无法读取 Nginx 工作进程：%w", err)
	}
	logStart := nginxLogSize(paths)
	if err := signalNginxConfig(paths.bin, paths.root, paths.conf, "reload"); err != nil {
		return err
	}
	for deadline := time.Now().Add(4 * time.Second); time.Now().Before(deadline); {
		time.Sleep(50 * time.Millisecond)
		if current, live := readRunningNginxPID(paths.pid); !live || current != pid {
			return errors.New("Nginx 主进程在重载时退出，请检查错误日志")
		}
		children, err := nginxChildren(pid)
		if err != nil {
			return fmt.Errorf("无法确认 Nginx 重载结果：%w", err)
		}
		for child := range children {
			if !before[child] {
				return verifyNginxListeners(pid, wanted)
			}
		}
	}
	return nginxFailure(paths, wanted, logStart, errors.New("Nginx 重载超时，未检测到新的工作进程，请检查 Nginx 错误日志"))
}

func nginxChildren(pid int) (map[int]bool, error) {
	children := map[int]bool{}
	add := func(name string) {
		if child, err := strconv.Atoi(name); err == nil {
			if stat, ok := readProcStat(child); ok && stat.ppid == pid && stat.state != "Z" {
				children[child] = true
			}
		}
	}
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/task/%d/children", pid, pid))
	if os.IsNotExist(err) {
		// Some Linux kernels are built without CONFIG_PROC_CHILDREN.
		entries, err := os.ReadDir("/proc")
		if err != nil {
			return nil, err
		}
		for _, entry := range entries {
			add(entry.Name())
		}
	} else if err != nil {
		return nil, err
	} else {
		for _, name := range strings.Fields(string(data)) {
			add(name)
		}
	}
	return children, nil
}

func signalNginxConfig(binPath string, rootPath string, configPath string, signal string) error {
	command := exec.Command(binPath, "-e", "stderr", "-p", rootPath+"/", "-c", configPath, "-s", signal)
	output, err := command.CombinedOutput()
	if err != nil {
		return fmt.Errorf("nginx -s %s: %w: %s", signal, err, strings.TrimSpace(string(output)))
	}
	return nil
}

func readRunningNginxPID(pidPath string) (int, bool) {
	data, err := os.ReadFile(pidPath)
	if err != nil {
		return 0, false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 {
		return 0, false
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		return 0, false
	}
	if err := process.Signal(syscall.Signal(0)); err != nil {
		return 0, false
	}
	return pid, true
}

func nginxVersion(binPath string) (string, error) {
	output, err := exec.Command(binPath, "-v").CombinedOutput()
	if err != nil {
		detail, _, _ := strings.Cut(strings.TrimSpace(string(output)), "\n")
		if detail != "" {
			return "", fmt.Errorf("%w: %.500s", err, strings.ReplaceAll(detail, binPath, "nginx"))
		}
		return "", err
	}
	return strings.TrimSpace(strings.TrimPrefix(string(output), "nginx version:")), nil
}

func flagValue(args []string, name string) string {
	for index := 0; index < len(args); index++ {
		if args[index] == name && index+1 < len(args) {
			return args[index+1]
		}
	}
	return ""
}

func tailFile(path string, limit int64) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() == 0 {
		return ""
	}
	offset := info.Size() - limit
	if offset < 0 {
		offset = 0
	}
	if _, err := file.Seek(offset, 0); err != nil {
		return ""
	}
	data, err := io.ReadAll(file)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func writeSiteCertsResult(value any, err error) {
	if err != nil {
		fail(1, err.Error())
	}
	writeJSON(value)
}

const defaultMimeTypes = `types {
    text/html html htm;
    text/css css;
    application/javascript js;
    application/json json;
    image/png png;
    image/jpeg jpeg jpg;
    image/gif gif;
    image/svg+xml svg;
    text/plain txt;
}
`
