package main

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestNginxUpstreamOptions(t *testing.T) {
	options, err := parseNginxUpstreamOptions("apply", []string{
		"--name", "example_gateway", "--server", "Example.COM:47003",
		"--server", "[::1]:47005", "--expected-revision", "absent", "--json",
	})
	if err != nil || options.name != "example_gateway" ||
		options.expectedRevision != "absent" || !slices.Equal(options.servers, []string{"example.com:47003", "[::1]:47005"}) {
		t.Fatalf("unexpected options: %+v, %v", options, err)
	}
	for _, args := range [][]string{
		{"--name", "../gateway", "--server", "127.0.0.1:80"},
		{"--name", "gateway"},
		{"--name", "gateway", "--server", "127.0.0.1:0"},
		{"--name", "gateway", "--server", "127.0.0.1:65536"},
		{"--name", "gateway", "--server", "127.0.0.1:80;"},
		{"--name", "gateway", "--server", "host;include:80"},
		{"--name", "gateway", "--server", "localhost:80", "--server", "LOCALHOST:80"},
		{"--name", "gateway", "--algorithm", "random;", "--server", "localhost:80"},
		{"--name", "gateway", "--server", "localhost:80,0"},
		{"--name", "gateway", "--server", "localhost:80,2", "--server", "LOCALHOST:80,3"},
	} {
		if _, err := parseNginxUpstreamOptions("apply", args); err == nil {
			t.Errorf("unexpectedly accepted: %v", args)
		}
	}
}

func TestNginxUpstreamListAndDeleteWeightedGroup(t *testing.T) {
	paths := makeTestNginxPaths(t)
	writeTestNginxFile(t, paths.conf, "http { "+nginxSiteInclude+" }", 0o600)
	writeTestNginxFile(t, paths.bin, "#!/bin/sh\nexit 0\n", 0o700)
	options, err := parseNginxUpstreamOptions("apply", []string{
		"--name", "pool", "--allow-stopped", "--algorithm", "least_conn", "--server", "localhost:80,2",
		"--server", "[::1]:8080,1", "--expected-revision", "absent",
	})
	if err != nil {
		t.Fatal(err)
	}
	created, err := applyNginxUpstream(paths, options)
	if err != nil || !created.Current.Exists || created.ReloadRequested {
		t.Fatalf("save on stopped instance = %+v, %v", created, err)
	}
	groups, err := listNginxUpstreams(paths)
	if err != nil || len(groups) != 1 || groups[0].Algorithm != "least_conn" || !slices.Equal(groups[0].Servers, []string{"localhost:80,2", "[::1]:8080"}) {
		t.Fatalf("groups = %+v, %v", groups, err)
	}
	data, err := os.ReadFile(nginxUpstreamConfigPath(paths, "pool"))
	if err != nil || !strings.Contains(string(data), "least_conn;\n    server localhost:80 weight=2;") {
		t.Fatalf("wrong algorithm or weights in config: %s, %v", data, err)
	}
	options.expectedRevision = created.Current.Revision
	options.algorithm = "ip_hash"
	changed, err := applyNginxUpstream(paths, options)
	if err != nil || changed.Current.Revision == created.Current.Revision || changed.Current.Algorithm != "ip_hash" {
		t.Fatalf("algorithm-only change = %+v, %v", changed, err)
	}
	if _, err := deleteNginxUpstream(paths, options); err == nil || !strings.Contains(err.Error(), "revision conflict") {
		t.Fatalf("stale deletion = %v", err)
	}
	options.expectedRevision = changed.Current.Revision
	websites := filepath.Join(filepath.Dir(paths.root), "websites")
	if err := os.Mkdir(websites, 0o700); err != nil {
		t.Fatal(err)
	}
	site := filepath.Join(websites, "example.json")
	writeTestNginxFile(t, site, `{"name":"example","type":"proxy","domains":["example.test"],"httpEnabled":true,"httpPort":80,"backendMode":"upstream","backendProtocol":"http","target":"pool"}`, 0o600)
	if _, err := deleteNginxUpstream(paths, options); err == nil || !strings.Contains(err.Error(), "example") {
		t.Fatalf("deletion while referenced = %v", err)
	}
	if err := os.Remove(site); err != nil {
		t.Fatal(err)
	}
	removed, err := deleteNginxUpstream(paths, options)
	if err != nil || removed.Current.Exists || !removed.Previous.Exists {
		t.Fatalf("deletion = %+v, %v", removed, err)
	}
	groups, err = listNginxUpstreams(paths)
	if err != nil || len(groups) != 0 {
		t.Fatalf("groups after deletion = %+v, %v", groups, err)
	}
}

func TestNginxUpstreamFailedReloadRestoresPreviousConfig(t *testing.T) {
	paths := makeTestNginxPaths(t)
	writeTestNginxFile(t, paths.pid, strconv.Itoa(os.Getpid()), 0o600)
	writeTestNginxFile(t, paths.conf, "http { "+nginxSiteInclude+" }", 0o600)
	writeTestNginxFile(t, paths.bin, "#!/bin/sh\nexit 0\n", 0o700)

	options := nginxUpstreamOptions{name: "gateway", servers: []string{"127.0.0.1:47003"}}
	initial, err := applyNginxUpstream(paths, options)
	if err != nil {
		t.Fatal(err)
	}
	retried, err := applyNginxUpstream(paths, options)
	if err != nil || retried.Current.Revision != initial.Current.Revision || !retried.ReloadRequested {
		t.Fatalf("idempotent apply = %+v, %v", retried, err)
	}
	writeTestNginxFile(t, paths.bin, "#!/bin/sh\ncase \" $* \" in *' -s '*) exit 1;; esac\n", 0o700)
	options.servers = []string{"127.0.0.1:47005"}
	if _, err := applyNginxUpstream(paths, options); err == nil {
		t.Fatal("apply should report the failed reload")
	}
	state, err := nginxUpstreamStatus(paths, options.name)
	if err != nil || state.Revision != initial.Current.Revision || !slices.Equal(state.Servers, initial.Current.Servers) {
		t.Fatalf("state after failed reload = %+v, %v", state, err)
	}
	if _, err := deleteNginxUpstream(paths, options); err == nil {
		t.Fatal("deletion should report the failed reload")
	}
	state, err = nginxUpstreamStatus(paths, options.name)
	if err != nil || !state.Exists || state.Revision != initial.Current.Revision {
		t.Fatalf("state after failed deletion reload = %+v, %v", state, err)
	}
	options.name = "new_gateway"
	if _, err := applyNginxUpstream(paths, options); err == nil {
		t.Fatal("initial apply should report the failed reload")
	}
	state, err = nginxUpstreamStatus(paths, options.name)
	if err != nil || state.Exists || state.Revision != unconfiguredUpstreamRevision {
		t.Fatalf("state after failed first reload = %+v, %v", state, err)
	}
}

func TestNginxUpstreamRejectsUnmanagedConfigAndStoppedInstance(t *testing.T) {
	paths := makeTestNginxPaths(t)
	options := nginxUpstreamOptions{name: "gateway", servers: []string{"127.0.0.1:47003"}}
	if _, err := applyNginxUpstream(paths, options); err == nil || !strings.Contains(err.Error(), "not running") {
		t.Fatalf("apply on stopped instance = %v", err)
	}
	writeTestNginxFile(t, paths.pid, strconv.Itoa(os.Getpid()), 0o600)
	path := nginxUpstreamConfigPath(paths, options.name)
	unmanaged := "upstream gateway { server 127.0.0.1:47005; }\n"
	writeTestNginxFile(t, path, unmanaged, 0o600)
	if _, err := applyNginxUpstream(paths, options); err == nil || !strings.Contains(err.Error(), "not generated") {
		t.Fatalf("apply over unmanaged config = %v", err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != unmanaged {
		t.Fatalf("unmanaged config changed: %q, %v", data, err)
	}
}

func TestNginxUpstreamCutoverWithLiveStream(t *testing.T) {
	bin := os.Getenv("STAR_SSH_TEST_NGINX")
	if bin == "" {
		t.Skip("set STAR_SSH_TEST_NGINX to an absolute path to the Nginx binary")
	}
	paths := makeTestNginxPaths(t)
	paths.bin = bin
	finishStream := make(chan struct{})
	blue := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/stream" {
			fmt.Fprintln(w, "blue-start")
			w.(http.Flusher).Flush()
			select {
			case <-finishStream:
				fmt.Fprintln(w, "blue-end")
			case <-r.Context().Done():
			}
			return
		}
		fmt.Fprint(w, "blue")
	}))
	defer blue.Close()
	var finishOnce sync.Once
	finish := func() { finishOnce.Do(func() { close(finishStream) }) }
	defer finish()

	green := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, "green")
	}))
	defer green.Close()
	blueAddr, greenAddr := blue.Listener.Addr().String(), green.Listener.Addr().String()

	writeTestNginxFile(t, paths.conf, `worker_processes 1;
daemon off;
pid run/nginx.pid;
error_log logs/error.log;
events { worker_connections 32; }
http {
    access_log off;
    client_body_temp_path client-body-temp;
    proxy_temp_path proxy-temp;
    fastcgi_temp_path fastcgi-temp;
    uwsgi_temp_path uwsgi-temp;
    scgi_temp_path scgi-temp;
    `+nginxSiteInclude+`
}
`, 0o600)
	nginx := exec.Command(paths.bin, "-p", paths.root+"/", "-c", paths.conf)
	nginx.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := nginx.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// Let the master reap its workers. Killing only the master leaves the
		// bundled binary open on WSL and prevents Windows from replacing it.
		_ = nginx.Process.Signal(syscall.SIGTERM)
		deadline := time.AfterFunc(5*time.Second, func() {
			_ = syscall.Kill(-nginx.Process.Pid, syscall.SIGKILL)
		})
		defer deadline.Stop()
		if err := nginx.Wait(); err != nil {
			_ = syscall.Kill(-nginx.Process.Pid, syscall.SIGKILL)
			t.Errorf("stop test Nginx: %v", err)
		}
	})
	waitForNginxTest(t, func() bool {
		_, running := readRunningNginxPID(paths.pid)
		return running
	})

	options := nginxUpstreamOptions{name: "gateway", servers: []string{blueAddr}, expectedRevision: "absent"}
	initial, err := applyNginxUpstream(paths, options)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	listenAddr := listener.Addr().String()
	listener.Close()
	site := fmt.Sprintf("upstream existing { server %s; }\nserver { listen %s; location / { proxy_buffering off; proxy_pass http://gateway; } }\n", blueAddr, listenAddr)
	if err := writeValidatedNginxConfig(paths, filepath.Join(paths.confD, "test-site.conf"), site); err != nil {
		t.Fatal(err)
	}
	if err := signalNginx(paths, "reload"); err != nil {
		t.Fatal(err)
	}

	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	url := "http://" + listenAddr
	serving := func(expected string) func() bool {
		return func() bool {
			res, err := client.Get(url)
			if err != nil {
				return false
			}
			defer res.Body.Close()
			data, err := io.ReadAll(res.Body)
			return err == nil && string(data) == expected
		}
	}
	waitForNginxTest(t, serving("blue"))
	stream, err := client.Get(url + "/stream")
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	reader := bufio.NewReader(stream.Body)
	if line, err := reader.ReadString('\n'); err != nil || line != "blue-start\n" {
		t.Fatalf("opening stream: %q, %v", line, err)
	}

	if _, err := applyNginxUpstream(paths, nginxUpstreamOptions{name: "existing", servers: []string{greenAddr}}); err == nil {
		t.Fatal("a conflicting upstream name should fail validation")
	}
	if _, err := os.Stat(nginxUpstreamConfigPath(paths, "existing")); !os.IsNotExist(err) {
		t.Fatalf("invalid candidate was published: %v", err)
	}

	options.servers = []string{greenAddr}
	options.expectedRevision = initial.Current.Revision
	cutover, err := applyNginxUpstream(paths, options)
	if err != nil || cutover.NginxPID != nginx.Process.Pid || cutover.Previous.Revision != initial.Current.Revision {
		t.Fatalf("cutover = %+v, %v", cutover, err)
	}
	waitForNginxTest(t, serving("green"))
	finish()
	if body, err := io.ReadAll(reader); err != nil || string(body) != "blue-end\n" {
		t.Fatalf("old stream did not finish: %q, %v", body, err)
	}

	options.servers = cutover.Previous.Servers
	if _, err := applyNginxUpstream(paths, options); err == nil || !strings.Contains(err.Error(), "revision conflict") {
		t.Fatalf("stale rollback should fail: %v", err)
	}
	options.expectedRevision = cutover.Current.Revision
	rollback, err := applyNginxUpstream(paths, options)
	if err != nil || rollback.Current.Revision == initial.Current.Revision {
		t.Fatalf("rollback = %+v, %v", rollback, err)
	}
	waitForNginxTest(t, serving("blue"))
	options.expectedRevision = rollback.Current.Revision
	options.servers = []string{blueAddr + ",3", greenAddr}
	options.algorithm = roundRobinUpstreamAlgorithm
	weighted, err := applyNginxUpstream(paths, options)
	if err != nil {
		t.Fatal(err)
	}
	waitForNginxTest(t, func() bool {
		blueRequests, greenRequests := 0, 0
		for range 4 {
			resp, err := client.Get(url)
			if err != nil {
				return false
			}
			body, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil || resp.StatusCode != http.StatusOK {
				return false
			}
			switch string(body) {
			case "blue":
				blueRequests++
			case "green":
				greenRequests++
			}
		}
		return blueRequests == 3 && greenRequests == 1
	})
	options.expectedRevision = weighted.Current.Revision
	if _, err := deleteNginxUpstream(paths, options); err == nil || !strings.Contains(err.Error(), "test-site.conf") {
		t.Fatalf("deletion of manually referenced upstream = %v", err)
	}
}

func makeTestNginxPaths(t *testing.T) nginxPaths {
	t.Helper()
	paths := nginxPathsForRoot(filepath.Join(t.TempDir(), "nginx"))
	for _, dir := range []string{paths.confD, paths.run, paths.logs, filepath.Dir(paths.bin)} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return paths
}

func writeTestNginxFile(t *testing.T, path, content string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), mode); err != nil {
		t.Fatal(err)
	}
}

func waitForNginxTest(t *testing.T, ready func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if ready() {
			return
		}
	}
	t.Fatal("timed out waiting for Nginx")
}
