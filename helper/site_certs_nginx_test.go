package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// The shell fixtures exercise config rollback without a real master or
// worker processes. Keep their scripted -s reload success/failure behavior.
func mockRunningNginx(t *testing.T, paths nginxPaths) {
	t.Helper()
	writeTestNginxFile(t, paths.pid, strconv.Itoa(os.Getpid()), 0o600)
	previous := reloadNginx
	reloadNginx = func(paths nginxPaths) error {
		return signalNginxConfig(paths.bin, paths.root, paths.conf, "reload")
	}
	t.Cleanup(func() { reloadNginx = previous })
}

func testServiceManager(t *testing.T, kind string) serviceManager {
	t.Helper()
	root := t.TempDir()
	for _, dir := range []string{"bin", "etc/systemd/system", "etc/init.d", "etc/runlevels/default", "proc/1", "run/openrc"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("STAR_SSH_TEST_SERVICE_ROOT", root)
	t.Setenv("PATH", filepath.Join(root, "bin")+":"+os.Getenv("PATH"))
	script := `#!/bin/sh
set -eu
root="$STAR_SSH_TEST_SERVICE_ROOT"
command=${0##*/}
echo "$command $*" >> "$root/commands"
if [ "$command" = rc-service ] && [ "$2" = status ] && [ -f "$root/crashed" ]; then exit 32; fi
if [ "$command $1" = "systemctl start" ] && [ -n "${STAR_SSH_TEST_SERVICE_PROGRAM:-}" ]; then
    exec "$STAR_SSH_TEST_SERVICE_PROGRAM"
fi
if [ "$command" = rc-update ]; then
    case "$1" in
        add) ln -sf "$root/etc/init.d/$2" "$root/etc/runlevels/default/$2" ;;
        del) rm "$root/etc/runlevels/default/$2" ;;
    esac
fi
if [ "$command" = systemctl ] && [ "$1" = show ]; then echo no; fi
`
	for _, name := range []string{"systemctl", "rc-service", "rc-update"} {
		writeTestNginxFile(t, filepath.Join(root, "bin", name), script, 0o755)
	}
	return serviceManager{kind: kind, root: root}
}

func TestDetectServiceManager(t *testing.T) {
	m := testServiceManager(t, "")
	writeTestNginxFile(t, filepath.Join(m.root, "proc/1/comm"), "init\n", 0o644)
	if got := detectServiceManager(m.root); got.kind != "" {
		t.Fatalf("installed commands alone selected %s", got.kind)
	}
	if err := m.start(dockerWebsiteService); err == nil {
		t.Fatal("expected an error on a host without a service manager")
	}
	if err := m.remove(dockerWebsiteService); err != nil {
		t.Fatalf("cleanup of absent service: %v", err)
	}
	writeTestNginxFile(t, filepath.Join(m.root, "run/openrc/softlevel"), "default\n", 0o644)
	if got := detectServiceManager(m.root); got.kind != openRC {
		t.Fatalf("expected OpenRC, got %s", got.kind)
	}
	writeTestNginxFile(t, filepath.Join(m.root, "proc/1/comm"), "systemd\n", 0o644)
	if err := os.MkdirAll(filepath.Join(m.root, "run/systemd/system"), 0o755); err != nil {
		t.Fatal(err)
	}
	if got := detectServiceManager(m.root); got.kind != systemd {
		t.Fatalf("expected systemd, got %s", got.kind)
	}
}

func TestServiceBootAndLifecycle(t *testing.T) {
	for _, kind := range []string{systemd, openRC} {
		t.Run(kind, func(t *testing.T) {
			m := testServiceManager(t, kind)
			nginx := nginxService(nginxPathsForRoot("/srv/site data"))
			commands := func() string {
				t.Helper()
				data, err := os.ReadFile(filepath.Join(m.root, "commands"))
				if err != nil {
					t.Fatal(err)
				}
				return string(data)
			}
			if err := m.setBoot(nginx, true); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(commands(), " start") {
				t.Fatal("enabling Nginx also started it")
			}
			if err := m.start(nginx); err != nil {
				t.Fatal(err)
			}
			if err := m.setBoot(nginx, false); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(commands(), " stop") {
				t.Fatal("disabling Nginx stopped the running service")
			}
			if err := m.start(dockerWebsiteService); err != nil {
				t.Fatal(err)
			}
			if err := m.remove(dockerWebsiteService); err != nil {
				t.Fatal(err)
			}
			if err := m.remove(dockerWebsiteService); err != nil {
				t.Fatalf("repeated removal: %v", err)
			}
			if _, err := os.Lstat(m.path(dockerWebsiteService)); !os.IsNotExist(err) {
				t.Fatalf("service definition survived removal: %v", err)
			}
			var required []string
			if kind == systemd {
				required = []string{"systemctl enable star-ssh-nginx.service", "systemctl start star-ssh-nginx.service", "systemctl disable star-ssh-nginx.service", "systemctl enable star-ssh-nginx-docker.service", "systemctl start star-ssh-nginx-docker.service", "systemctl stop star-ssh-nginx-docker.service", "systemctl disable star-ssh-nginx-docker.service"}
			} else {
				required = []string{"rc-update add star-ssh-nginx default", "rc-service star-ssh-nginx start", "rc-update del star-ssh-nginx default", "rc-update add star-ssh-nginx-docker default", "rc-service star-ssh-nginx-docker start", "rc-service star-ssh-nginx-docker stop", "rc-update del star-ssh-nginx-docker default"}
			}
			for _, command := range required {
				if !strings.Contains(commands(), command+"\n") {
					t.Fatalf("missing %q in %s", command, commands())
				}
			}
			info, err := os.Stat(m.path(nginx))
			if err != nil {
				t.Fatal(err)
			}
			if kind == openRC && info.Mode().Perm()&0o111 == 0 {
				t.Fatal("OpenRC script must be executable")
			}
		})
	}
}

func TestOpenRCRestartsForkingServiceAfterUnexpectedExit(t *testing.T) {
	manager := testServiceManager(t, openRC)
	writeTestNginxFile(t, filepath.Join(manager.root, "crashed"), "", 0o600)
	if err := manager.start(nginxService(nginxPathsForRoot("/srv/nginx"))); err != nil {
		t.Fatal(err)
	}
	commands, err := os.ReadFile(filepath.Join(manager.root, "commands"))
	if err != nil || !strings.Contains(string(commands), "rc-service star-ssh-nginx restart\n") {
		t.Fatalf("expected restart after OpenRC reported a crash: %s, %v", commands, err)
	}
}

func TestServiceDefinitionsPreservePIDFilePath(t *testing.T) {
	service := nginxService(nginxPathsForRoot("/srv/sites' $host %n"))
	output, err := exec.Command("sh", "-c", service.openRCScript()+"\nprintf '%s' \"$pidfile\"").CombinedOutput()
	if err != nil || string(output) != service.pidFile {
		t.Fatalf("OpenRC PID file = %q, %v", output, err)
	}
	if !strings.Contains(service.systemdUnit(), "PIDFile=/srv/sites' $host %%n/run/nginx.pid\n") {
		t.Fatalf("unexpected systemd PID file in %s", service.systemdUnit())
	}
}
