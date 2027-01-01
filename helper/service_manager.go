package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Commands are fixed helper arguments owned by the service definition.
// A forking service supplies a PID file and stop/reload commands. A foreground
// worker is supervised unless it is allowed to finish on its own.
type managedService struct {
	customUnit          string
	name, description   string
	start, stop, reload string
	pidFile, after      string
	enableOnStart       bool
	runToCompletion     bool
}

type serviceManager struct {
	kind, root string
}

const (
	systemd = "systemd"
	openRC  = "openrc"
)

var hostServices = detectServiceManager("/")

// A unit's own lifecycle command controls the process directly. An ordinary
// caller of the same CLI asks init to perform the operation.
func (s managedService) invokedByInit() bool {
	if os.Getenv("RC_SVCNAME") == s.name {
		return true
	}
	// OpenRC's start-stop-daemon clears RC_* before exec and records the
	// foreground launcher's PID in the service's own pidfile.
	if s.runToCompletion {
		pid, _ := os.ReadFile(s.openRCPIDFile())
		if strings.TrimSpace(string(pid)) == strconv.Itoa(os.Getpid()) {
			return true
		}
	}
	cgroups, _ := os.ReadFile("/proc/self/cgroup")
	for _, entry := range strings.Split(string(cgroups), "\n") {
		if strings.Contains(entry+"/", "/"+s.name+".service/") {
			return true
		}
	}
	return false
}

func detectServiceManager(root string) serviceManager {
	manager := serviceManager{root: root}
	// OpenRC also runs on systems whose PID 1 is BusyBox init.
	initName, _ := os.ReadFile(filepath.Join(root, "proc/1/comm"))
	systemRuntime, _ := os.Stat(filepath.Join(root, "run/systemd/system"))
	if strings.TrimSpace(string(initName)) == "systemd" && systemRuntime != nil && systemRuntime.IsDir() {
		if _, err := exec.LookPath("systemctl"); err == nil {
			manager.kind = systemd
			return manager
		}
	}
	if info, err := os.Stat(filepath.Join(root, "run/openrc/softlevel")); err == nil && info.Mode().IsRegular() {
		_, serviceErr := exec.LookPath("rc-service")
		_, updateErr := exec.LookPath("rc-update")
		if serviceErr == nil && updateErr == nil {
			manager.kind = openRC
		}
	}
	return manager
}

func (m serviceManager) path(s managedService) string {
	if m.kind == openRC {
		return filepath.Join(m.root, "etc/init.d", s.name)
	}
	return filepath.Join(m.root, "etc/systemd/system", s.name+".service")
}

func serviceCommand(name string, args ...string) (string, error) {
	timeout := 8 * time.Second
	// Mutating systemd operations can wait for a manager reload or service stop.
	if name == "systemctl" && len(args) > 0 {
		switch args[0] {
		case "start", "stop", "restart", "enable", "disable", "daemon-reload":
			timeout = 30 * time.Second
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.WaitDelay = time.Second
	output, err := cmd.CombinedOutput()
	result := strings.TrimSpace(string(output))
	if err != nil {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		return result, fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, result)
	}
	return result, nil
}

func (m serviceManager) prepare(s managedService) error {
	if m.kind == "" {
		return errors.New("当前环境没有运行可用的 systemd 或 OpenRC 服务管理器")
	}
	if strings.ContainsAny(s.pidFile, "\r\n") {
		return errors.New("服务 PID 文件路径包含换行符")
	}
	path := m.path(s)
	var content string
	var mode os.FileMode
	if m.kind == openRC {
		content, mode = s.openRCScript(), 0o755
	} else {
		content, mode = s.systemdUnit(), 0o644
	}
	current, currentMode, err := readRegularFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if currentMode != mode || !bytes.Equal(current, []byte(content)) {
		if err := writeAtomicFile(path, []byte(content), mode); err != nil {
			return fmt.Errorf("写入系统服务 %s（需要 root 权限）: %w", s.name, err)
		}
	} else if m.kind == systemd {
		// A previous invocation may have written the unit but missed the reload.
		reload, err := serviceCommand("systemctl", "show", "--property=NeedDaemonReload", "--value", s.name+".service")
		if err == nil && reload == "no" {
			return nil
		}
	}
	if m.kind == systemd {
		_, err = serviceCommand("systemctl", "daemon-reload")
		return err
	}
	return nil
}

func (m serviceManager) control(s managedService, action string) error {
	if m.kind == openRC {
		_, err := serviceCommand("rc-service", s.name, action)
		return err
	}
	_, err := serviceCommand("systemctl", action, s.name+".service")
	return err
}

func (m serviceManager) start(s managedService) error {
	if err := m.prepare(s); err != nil {
		return err
	}
	action := "start"
	if m.kind == openRC && (s.pidFile != "" || s.runToCompletion) {
		// OpenRC keeps the started marker when a forking process exits on its
		// own. Restarting a crashed service clears that marker before launch.
		var status *exec.ExitError
		if errors.As(m.control(s, "status"), &status) && status.ExitCode() == 32 {
			action = "restart"
		}
	}
	if !s.enableOnStart || m.enabled(s) {
		return m.control(s, action)
	}
	if err := m.changeBoot(s, true); err != nil {
		return err
	}
	if err := m.control(s, action); err != nil {
		return errors.Join(err, m.changeBoot(s, false))
	}
	return nil
}

func (m serviceManager) restart(s managedService) error {
	if s.enableOnStart {
		// Wait for the previous invocation to finish (including its boot-state
		// updates) before registering and launching the next one.
		if err := m.stop(s); err != nil {
			return err
		}
		return m.start(s)
	}
	if err := m.prepare(s); err != nil {
		return err
	}
	return m.control(s, "restart")
}

func (m serviceManager) installed(s managedService) (bool, error) {
	if m.kind == "" {
		// Cleanup is a no-op on a host where neither definition was installed.
		for _, kind := range []string{systemd, openRC} {
			if _, err := os.Lstat((serviceManager{kind: kind, root: m.root}).path(s)); !errors.Is(err, os.ErrNotExist) {
				if err != nil {
					return false, err
				}
				return false, fmt.Errorf("管理 %s 需要运行中的 systemd 或 OpenRC", s.name)
			}
		}
		return false, nil
	}
	_, err := os.Lstat(m.path(s))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

func (m serviceManager) stop(s managedService) error {
	if exists, err := m.installed(s); err != nil || !exists {
		return err
	}
	if err := m.control(s, "stop"); err != nil {
		return err
	}
	if s.enableOnStart {
		return m.changeBoot(s, false)
	}
	return nil
}

func (m serviceManager) state(s managedService) (string, error) {
	if exists, err := m.installed(s); err != nil || !exists {
		return "stopped", err
	}
	if m.kind == openRC {
		err := m.control(s, "status")
		if err == nil {
			return "running", nil
		}
		var status *exec.ExitError
		if errors.As(err, &status) {
			switch status.ExitCode() {
			case 3, 16, 32: // Stopped, inactive, or a background process that finished.
				return "stopped", nil
			case 8:
				return "starting", nil
			case 4:
				return "stopping", nil
			}
		}
		return "", err
	}
	state, err := serviceCommand("systemctl", "show", "--property=ActiveState", "--value", s.name+".service")
	switch state {
	case "active", "reloading":
		return "running", err
	case "activating":
		return "starting", err
	case "deactivating":
		return "stopping", err
	case "inactive":
		return "stopped", err
	case "failed":
		return "failed", err
	}
	if err != nil {
		return "", err
	}
	return "", fmt.Errorf("无法识别 %s 的服务状态 %q", s.name, state)
}

func (m serviceManager) enabled(s managedService) bool {
	if m.kind == openRC {
		_, err := os.Stat(filepath.Join(m.root, "etc/runlevels/default", s.name))
		return err == nil
	}
	if m.kind == systemd {
		state, _ := serviceCommand("systemctl", "is-enabled", s.name+".service")
		return state == "enabled"
	}
	return false
}

// During an orderly shutdown init stops otherwise healthy services. Preserve
// their boot registration even if the manager is already unavailable.
func (m serviceManager) shuttingDown() bool {
	if m.kind == openRC {
		level, err := os.ReadFile(filepath.Join(m.root, "run/openrc/softlevel"))
		return err != nil || strings.TrimSpace(string(level)) == "shutdown"
	}
	state, _ := serviceCommand("systemctl", "is-system-running")
	switch state {
	case "running", "starting", "initializing", "degraded", "maintenance":
		return false
	default:
		return true
	}
}

func (m serviceManager) setBoot(s managedService, enable bool) error {
	if enable {
		if err := m.prepare(s); err != nil {
			return err
		}
		if m.enabled(s) {
			return nil
		}
	} else if exists, err := m.installed(s); err != nil || !exists {
		return err
	}
	return m.changeBoot(s, enable)
}

func (m serviceManager) changeBoot(s managedService, enable bool) error {
	if m.kind == openRC {
		action := "add"
		if !enable {
			if !m.enabled(s) {
				return nil
			}
			action = "del"
		}
		_, err := serviceCommand("rc-update", action, s.name, "default")
		return err
	}
	action := "enable"
	if !enable {
		action = "disable"
	}
	return m.control(s, action)
}

func (m serviceManager) remove(s managedService) error {
	if exists, err := m.installed(s); err != nil || !exists {
		return err
	}
	if err := m.control(s, "stop"); err != nil {
		return err
	}
	if err := m.changeBoot(s, false); err != nil {
		return err
	}
	if err := os.Remove(m.path(s)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if m.kind == systemd {
		_, err := serviceCommand("systemctl", "daemon-reload")
		return err
	}
	return nil
}

func (s managedService) systemdUnit() string {
	if s.customUnit != "" {
		return s.customUnit
	}
	var unit strings.Builder
	fmt.Fprintf(&unit, "[Unit]\nDescription=%s\nAfter=network-online.target", s.description)
	if s.after != "" {
		fmt.Fprintf(&unit, " %s.service %s.socket", s.after, s.after)
	}
	unit.WriteString("\nWants=network-online.target\n\n[Service]\n")
	if s.pidFile != "" {
		fmt.Fprintf(&unit, "Type=forking\nPIDFile=%s\nExecStop=%s %s\nExecReload=%s %s\n",
			strings.ReplaceAll(s.pidFile, "%", "%%"), remoteHelperPath, s.stop, remoteHelperPath, s.reload)
	} else if s.runToCompletion {
		// Terminate the launcher first so it can distinguish an init shutdown
		// from a command that exited normally and forward TERM to its children.
		unit.WriteString("Type=exec\nKillMode=mixed\nTimeoutStopSec=6s\n")
	} else {
		unit.WriteString("Type=exec\nRestart=on-failure\nRestartSec=2s\n")
	}
	fmt.Fprintf(&unit, "ExecStart=%s %s\n\n[Install]\nWantedBy=multi-user.target\n", remoteHelperPath, s.start)
	return unit.String()
}

func (s managedService) openRCScript() string {
	var script strings.Builder
	fmt.Fprintf(&script, "#!/sbin/openrc-run\ndescription='%s'\n\ndepend() {\n    use net\n", s.description)
	if s.after != "" {
		fmt.Fprintf(&script, "    after %s\n", s.after)
	}
	script.WriteString("}\n\n")
	if s.runToCompletion {
		fmt.Fprintf(&script, "command=%s\ncommand_args='%s'\ncommand_background=true\npidfile=%s\nretry=TERM/5/KILL/1\n", remoteHelperPath, s.start, s.openRCPIDFile())
	} else if s.pidFile == "" {
		fmt.Fprintf(&script, `supervisor=supervise-daemon
command=%s
command_args='%s'
respawn_delay=2
respawn_max=0
`, remoteHelperPath, s.start)
	} else {
		fmt.Fprintf(&script, `pidfile='%s'
extra_started_commands=reload
start() { %s %s; }
stop() { %s %s; }
reload() { %s %s; }

status() {
    if service_started && ! start-stop-daemon --stop --test --quiet --pidfile "$pidfile"; then
        eerror "status: crashed"
        return 32
    fi
    default_status
}
`, strings.ReplaceAll(s.pidFile, "'", `'"'"'`), remoteHelperPath, s.start, remoteHelperPath, s.stop, remoteHelperPath, s.reload)
	}
	return script.String()
}

func (s managedService) openRCPIDFile() string {
	return filepath.Join("/run", s.name+".pid")
}
