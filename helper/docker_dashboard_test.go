package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDashboardDoesNotWaitForDiskUsage(t *testing.T) {
	dir := t.TempDir()
	// No real Docker daemon: disk usage deliberately fails if the summary asks
	// for it. Basic counters must still be available.
	script := `#!/bin/sh
printf '%s\n' "$*" >> "$STARSSH_TEST_DOCKER_LOG"
case "$1" in
ps) printf 'running\nexited\n';;
images) printf 'image-one\n';;
compose) printf '[{"Name":"app","Status":"running(1)"}]\n';;
network) printf '{"ID":"net","Name":"bridge"}\n';;
volume) printf '{"Name":"data"}\n';;
system) echo "disk scan must not be part of the summary" >&2; exit 99;;
*) exit 1;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("STARSSH_TEST_DOCKER_LOG", filepath.Join(dir, "commands"))
	dashboard, err := dockerDashboard()
	if err != nil {
		t.Fatal(err)
	}
	if dashboard.ContainerTotal != 2 || dashboard.ContainerRunning != 1 || dashboard.ImageCount != 1 || dashboard.ComposeCount != 1 || dashboard.NetworkCount != 1 || dashboard.VolumeCount != 1 {
		t.Fatalf("unexpected counters: %+v", dashboard)
	}
	commands, err := os.ReadFile(filepath.Join(dir, "commands"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(commands), "system df") {
		t.Fatal("summary executed the slow disk scan")
	}
}

func TestDiskCommandTimeoutStopsTheCLI(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte("#!/bin/sh\nexec sleep 30\n"), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	started := time.Now()
	_, err := dockerOutputWithTimeout(50*time.Millisecond, "system", "df")
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("expected timeout, got %v", err)
	}
	if time.Since(started) > 2*time.Second {
		t.Fatal("CLI was not stopped promptly")
	}
}
