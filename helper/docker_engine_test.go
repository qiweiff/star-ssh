package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestEngineRequestsAreBoundedAndTyped(t *testing.T) {
	for _, input := range []string{
		`{"action":"install","version":"29.10.1","boot":true,"mirrors":["https://mirror.example.org:8443"],"dataRoot":"/srv/data"}`,
		`{"action":"install"}`, `{"action":"start"}`, `{"action":"compose"}`,
	} {
		if _, err := readDockerRequest(strings.NewReader(input)); err != nil {
			t.Fatalf("%s: %v", input, err)
		}
	}
	for _, input := range []string{
		`{"action":"install","version":"29.10.1 --fix-broken"}`, `{"action":"remove"}`, `{"action":"start","boot":true}`,
		`{"action":"install","command":"foo"}`, `{"action":"compose","dataRoot":"/opt/docker"}`, `{"action":"start"}{}`,
		`{"action":"install","dataRoot":"/data/../etc"}`, `{"action":"install","dataRoot":"/"}`,
		`{"action":"install","mirrors":["http://mirror.example"]}`, `{"action":"install","mirrors":["https://a@mirror.example"]}`,
		`{"action":"install","mirrors":["https://mirror.example/a"]}`, `{"action":"install","mirrors":["https://mirror.example?a=1"]}`,
		`{"action":"start"}` + strings.Repeat(" ", 8192),
	} {
		if _, err := readDockerRequest(strings.NewReader(input)); err == nil {
			t.Errorf("accepted %.80s", input)
		}
	}
}

func TestDockerAptMatchesOriginVersionAndComponent(t *testing.T) {
	p := dockerPlatform{"debian", "trixie", "amd64"}
	if !p.supported() || (dockerPlatform{"debian", "bad/name", "amd64"}).supported() || (dockerPlatform{"fedora", "stable", "amd64"}).supported() {
		t.Fatal("unsupported repository")
	}
	var index string
	for _, name := range []string{"docker-ce", "docker-ce-cli", "containerd.io", "docker-compose-plugin", "docker-buildx-plugin"} {
		for _, v := range []string{"29.10.2", "29.9.0"} {
			index += fmt.Sprintf("%s | 5:%s-1~debian.13~trixie | https://download.docker.com/linux/debian trixie/stable amd64 Packages\n", name, v)
		}
	}
	for _, tc := range []struct{ version, want string }{{"", "29.10.2"}, {"29.9.0", "29.9.0"}} {
		pkgs, err := dockerAptPackages(p, tc.version, index, false)
		if err != nil || len(pkgs) != 5 || !strings.Contains(pkgs[1], "docker-ce=5:"+tc.want+"-") || !strings.Contains(pkgs[2], "docker-ce-cli=5:"+tc.want+"-") {
			t.Fatalf("mismatched package set: %v %v", pkgs, err)
		}
	}
	for _, old := range []string{"docker-ce-cli | 5:29.9.0", "trixie/stable", "amd64", "https://download.docker.com/"} {
		if _, err := dockerAptPackages(p, "29.9.0", strings.ReplaceAll(index, old, "other"), false); err == nil {
			t.Errorf("accepted missing %q", old)
		}
	}
	pkgs, err := dockerAptPackages(p, "", index, true)
	if err != nil || len(pkgs) != 1 || !strings.HasPrefix(pkgs[0], "docker-compose-plugin=") {
		t.Fatalf("unexpected engine change: %v", pkgs)
	}
	if dockerConflict("containerd installed\nrunc installed") == "" || dockerConflict("runc config-files\nother installed") != "" {
		t.Fatal("package conflicts")
	}
}

func TestDockerVersionChoices(t *testing.T) {
	data := `Package: docker-ce
Version: 5:29.9.3-1~debian.13~trixie

Package: docker-ce
Version: 5:29.10.0-1~debian.13~trixie

Package: docker-ce
Version: 5:29.9.3-2~debian.13~trixie

Package: docker-ce
Version: 5:30.0.0~rc-1

Package: docker-ce-cli
Version: 5:30.0.1-1`
	got, err := dockerVersionsFromIndex(data)
	if err != nil || !reflect.DeepEqual(got, []string{"29.10.0", "29.9.3"}) {
		t.Fatalf("choices %v %v", got, err)
	}
}

func TestDockerDaemonConfigIsNeverReplaced(t *testing.T) {
	dir := t.TempDir()
	var created dockerNewFiles
	path := filepath.Join(dir, "daemon.json")
	if err := created.create(path, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := created.create(path, []byte("replacement"), 0600); err == nil {
		t.Fatal("overwrote daemon.json")
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if err := created.create(link, []byte("replacement"), 0600); err == nil {
		t.Fatal("overwrote symlink")
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "original" {
		t.Fatal("configuration changed")
	}
	if checkDockerRoot(dir) == nil || checkDockerRoot(link) == nil {
		t.Fatal("accepted nonempty directory or symlink")
	}
}

func TestDockerSourceRollbackOnlyRemovesUnchangedFiles(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "docker.sources")
	var created dockerNewFiles
	if err := created.create(path, []byte("source"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := created.rollback(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("invalid source was not removed")
	}
	created = nil
	if err := created.create(path, []byte("source"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("changed"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := created.rollback(); err == nil {
		t.Fatal("expected change to be detected")
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "changed" {
		t.Fatal("lost changed source")
	}
	if err := writeAtomicFile(path, []byte("source"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := created.rollback(); err == nil {
		t.Fatal("replaced file should be retained")
	}
}

func TestDockerInstallRequiresLocalContext(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	t.Setenv("DOCKER_CONFIG", dir)
	t.Setenv("DOCKER_CONTEXT", "")
	t.Setenv("DOCKER_HOST", "tcp://remote.example:2376")
	s, err := inspectDockerEngine()
	if err != nil || s.Action != "" || !strings.Contains(s.Blocked, "DOCKER_HOST") {
		t.Fatalf("wrong context: %+v %v", s, err)
	}
	t.Setenv("DOCKER_HOST", "")
	if !dockerDefaultContext() {
		t.Fatal("missing configuration should use the default context")
	}
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"currentContext":"other"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if dockerDefaultContext() {
		t.Fatal("accepted non-default context")
	}
}

func TestDockerCommandTimeoutClosesInheritedPipe(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	started := time.Now()
	err := dockerSystemCommand(ctx, "sh", "-c", "sleep 3 & wait")
	if err == nil || !strings.Contains(err.Error(), "超时") || time.Since(started) > 2*time.Second {
		t.Fatalf("timeout not enforced: %v", err)
	}
}

func TestDockerServiceAndPermissionChecks(t *testing.T) {
	dir := t.TempDir()
	fake := func(name, script string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir)
	t.Setenv("DOCKER_HOST", "")
	t.Setenv("DOCKER_CONTEXT", "")
	fake("docker", `case "$1" in
        context) echo unix:///var/run/docker.sock;;
        version) echo called > "$MARK"; if test "$DENY" = yes; then echo "permission denied" >&2;exit 1;fi; echo 29.10.1;;
        compose) echo v5.8.1;;
        *) exit 1;;
    esac`)
	t.Setenv("MARK", filepath.Join(dir, "check"))
	fake("systemctl", "echo LoadState=loaded; echo ActiveState=inactive")
	s, err := inspectDockerEngine()
	if err != nil || s.State != "stopped" {
		t.Fatalf("stopped: %+v, %v", s, err)
	}
	if _, err := os.Stat(os.Getenv("MARK")); !os.IsNotExist(err) {
		t.Fatal("probing triggered an inactive Docker socket")
	}
	fake("systemctl", "exec /bin/sleep 3")
	ctx, stop := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer stop()
	if s, err := inspectDockerEngineContext(ctx); err == nil || !strings.Contains(err.Error(), "服务状态超时") || s.Action != "" {
		t.Fatalf("service timeout: %+v, %v", s, err)
	}
	if _, err := os.Stat(os.Getenv("MARK")); !os.IsNotExist(err) {
		t.Fatal("service timeout triggered a Docker socket probe")
	}
	t.Setenv("DENY", "yes")
	fake("systemctl", "echo LoadState=loaded; echo ActiveState=active")
	s, err = inspectDockerEngine()
	if err != nil || s.State != "permission" || s.Action != "" {
		t.Fatalf("permission: %+v %v", s, err)
	}
	t.Setenv("DENY", "no")
	s, err = inspectDockerEngine()
	if err != nil || s.State != "running" || s.Compose != "5.8.1" || s.Version != "29.10.1" || s.Action != "" {
		t.Fatalf("installed: %+v %v", s, err)
	}
	expired, cancel := context.WithCancel(context.Background())
	cancel()
	if s, err := inspectDockerEngineContext(expired); err == nil || s.Action != "" {
		t.Fatal("timed out probes must not offer installation or service changes")
	}
}
