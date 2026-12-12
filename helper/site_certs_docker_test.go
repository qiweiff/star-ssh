package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDockerWebsiteListeningPortsUsesTheContainerNetwork(t *testing.T) {
	dir := t.TempDir()
	writeTestNginxFile(t, filepath.Join(dir, "tcp"), `sl local_address rem_address st tx_queue tr retrnsmt uid timeout inode
0: 00000000:1F90 00000000:0000 0A 0 0 0 0 0 1
1: 0100007F:2328 00000000:0000 0A 0 0 0 0 0 2
2: 020012AC:2329 00000000:0000 0A 0 0 0 0 0 3
3: 030012AC:232A 00000000:0000 0A 0 0 0 0 0 4
4: 00000000:232B 00000000:0000 01 0 0 0 0 0 5
`, 0o600)
	writeTestNginxFile(t, filepath.Join(dir, "tcp6"), `sl local_address rem_address st tx_queue tr retrnsmt uid timeout inode
0: 00000000000000000000000000000000:2382 00000000:0000 0A 0 0 0 0 0 6
`, 0o600)
	ports := dockerWebsiteListeningPorts(dir, []netip.Addr{netip.MustParseAddr("172.18.0.2")})
	slices.Sort(ports)
	if !slices.Equal(ports, []uint16{8080, 9001, 9090}) {
		t.Fatalf("listening ports = %v", ports)
	}
}

func TestDockerWebsiteEventStreamWakesReconcile(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	emit := make(chan struct{})
	client := serveDockerWebsiteTest(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/events" || !strings.Contains(r.URL.Query().Get("filters"), "disconnect") {
			http.Error(w, "unexpected request", http.StatusBadRequest)
			return
		}
		w.(http.Flusher).Flush()
		select {
		case <-emit:
			fmt.Fprintln(w, `{"Type":"network","Action":"disconnect"}`)
			w.(http.Flusher).Flush()
		case <-r.Context().Done():
		}
		<-r.Context().Done()
	}))
	defer cancel()
	wake := make(chan struct{}, 1)
	go watchDockerWebsiteEvents(ctx, client, wake, func(dockerWebsiteEvent) bool { return true })
	for _, label := range []string{"connect", "disconnect event"} {
		select {
		case <-wake:
		case <-time.After(3 * time.Second):
			t.Fatalf("no reconciliation requested for %s", label)
		}
		if label == "connect" {
			close(emit)
		}
	}
}

func TestDockerWebsiteEventFilterTracksBindings(t *testing.T) {
	paths := makeTestNginxPaths(t)
	stateDir := filepath.Join(filepath.Dir(paths.root), "websites")
	if err := os.Mkdir(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	relevant := dockerWebsiteEventFilter(paths)
	event := dockerWebsiteEvent{Type: "container", Action: "start"}
	event.Actor.Attributes = map[string]string{"name": "orders-api"}
	if relevant(event) {
		t.Fatal("unbound container should not trigger reconciliation")
	}
	state := filepath.Join(stateDir, "orders.json")
	writeTestNginxFile(t, state, `{"name":"orders","type":"proxy","domains":["orders.test"],"httpEnabled":true,"httpPort":8000,"backendMode":"docker","backendProtocol":"http","target":"orders-api:8080","dockerNetwork":"app-net"}`, 0o600)
	if !relevant(event) {
		t.Fatal("newly bound container should trigger reconciliation")
	}
	event.Type, event.Action = "network", "disconnect"
	event.Actor.Attributes["name"] = "app-net"
	if !relevant(event) {
		t.Fatal("the bound network should trigger reconciliation")
	}
	if err := os.Remove(state); err != nil {
		t.Fatal(err)
	}
	if relevant(event) {
		t.Fatal("the network should be ignored after the binding is removed")
	}
}

func TestDockerWebsiteSyncWithNginx(t *testing.T) {
	bin := os.Getenv("STAR_SSH_TEST_NGINX")
	if bin == "" {
		t.Skip("set STAR_SSH_TEST_NGINX to the bundled Nginx binary")
	}
	addresses, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	var bindIP string
	for _, address := range addresses {
		if prefix, err := netip.ParsePrefix(address.String()); err == nil && prefix.Addr().Is4() && prefix.Addr().IsGlobalUnicast() {
			bindIP = prefix.Addr().String()
			break
		}
	}
	if bindIP == "" {
		t.Skip("no non-loopback IPv4 address for the test container endpoint")
	}
	backend, err := net.Listen("tcp4", net.JoinHostPort(bindIP, "0"))
	if err != nil {
		t.Fatal(err)
	}
	application := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "container") })}
	go application.Serve(backend)
	t.Cleanup(func() { application.Close() })
	_, port, _ := net.SplitHostPort(backend.Addr().String())
	var running atomic.Bool
	running.Store(true)
	network := fmt.Sprintf(`{"Networks":{"app-net":{"NetworkID":"bridge-id","IPAddress":%q}}}`, bindIP)
	client := serveDockerWebsiteTest(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/containers/orders-api/json":
			fmt.Fprintf(w, `{"Name":"/orders-api","State":{"Running":true},"Config":{"ExposedPorts":{"8000/tcp":{},"53/udp":{}}},"NetworkSettings":%s}`, network)
		case "/networks/bridge-id":
			fmt.Fprint(w, `{"Driver":"bridge"}`)
		case "/containers/json":
			if !strings.Contains(r.URL.Query().Get("filters"), "orders-api") {
				http.Error(w, "expected named container filter", http.StatusBadRequest)
				return
			}
			if running.Load() {
				fmt.Fprintf(w, `[{"Names":["/orders-api"],"NetworkSettings":%s}]`, network)
			} else {
				fmt.Fprint(w, `[]`)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	ctx := context.Background()
	if _, _, _, err := resolveDockerWebsite(ctx, client, "orders-api", ""); err == nil {
		t.Fatal("saving a Docker backend requires a selected or entered port")
	}
	ports, err := discoverDockerWebsitePorts(ctx, client, "orders-api", "")
	if err != nil || !slices.Equal(ports, []dockerWebsitePort{{Port: 8000}}) {
		t.Fatalf("declared Docker ports = %+v, %v", ports, err)
	}
	target, networkName, address, err := resolveDockerWebsite(ctx, client, "orders-api:"+port, "")
	if err != nil || target != "orders-api:"+port || networkName != "app-net" || address != backend.Addr().String() {
		t.Fatalf("resolve container name = %q, %q, %q, %v", target, networkName, address, err)
	}
	if result, err := probeDockerWebsiteBackend(ctx, client, target, ""); err != nil || !result.Reachable || result.Address != address {
		t.Fatalf("probe selected container port = %+v, %v", result, err)
	}
	if _, err := probeDockerWebsiteBackend(ctx, client, target, "wrong-net"); err == nil {
		t.Fatal("probing on a network the container has not joined should fail")
	}
	paths := makeTestNginxPaths(t)
	paths.bin = bin
	paths.dockerRuntime = t.TempDir()
	stateDir := filepath.Join(filepath.Dir(paths.root), "websites")
	if err := os.Mkdir(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	httpPort := uint16(8000)
	record := WebsiteRecord{Name: "orders", Domains: []string{"orders.test"}, Type: "proxy", BackendMode: dockerWebsiteMode,
		BackendProtocol: "http", DockerNetwork: networkName, Target: target, HTTPEnabled: true, HTTPPort: &httpPort}
	recordJSON, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	writeTestNginxFile(t, filepath.Join(stateDir, "orders.json"), string(recordJSON), 0o600)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	entry := listener.Addr().String()
	listener.Close()
	writeTestNginxFile(t, paths.conf, `daemon off;
worker_processes 1;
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
}`, 0o600)
	site := renderDockerWebsiteUpstream(paths.dockerRuntime, record.Name) +
		fmt.Sprintf("server { listen %s; location / { %s } }", entry, renderWebsiteLocationBody(record))
	writeTestNginxFile(t, filepath.Join(paths.confD, "orders.conf"), site, 0o600)
	nginx := exec.Command(paths.bin, "-p", paths.root+"/", "-c", paths.conf)
	nginx.Stderr = os.Stderr
	if err := nginx.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = nginx.Process.Signal(os.Interrupt)
		_ = nginx.Wait()
		if t.Failed() {
			log, _ := os.ReadFile(filepath.Join(paths.logs, "error.log"))
			t.Logf("Nginx error log: %s", log)
		}
	})
	entryClient := &http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	verifyRoute := func(status int, body string) {
		t.Helper()
		var lastErr error
		var lastStatus int
		defer func() {
			if t.Failed() {
				t.Logf("expected HTTP %d, last status %d, last error %v", status, lastStatus, lastErr)
			}
		}()
		waitForNginxTest(t, func() bool {
			response, err := entryClient.Get("http://" + entry)
			lastErr = err
			if err != nil {
				return false
			}
			defer response.Body.Close()
			lastStatus = response.StatusCode
			data, err := io.ReadAll(response.Body)
			return err == nil && response.StatusCode == status && (body == "" || string(data) == body)
		})
	}
	verifyRoute(http.StatusBadGateway, "")
	if active, pending, err := syncDockerWebsites(ctx, client, paths, false); err != nil || !active || pending {
		t.Fatalf("enable backend = %t, %t, %v", active, pending, err)
	}
	verifyRoute(http.StatusOK, "container")
	offline := dockerWebsiteClient(filepath.Join(t.TempDir(), "missing.sock"))
	defer offline.CloseIdleConnections()
	if active, pending, err := syncDockerWebsites(ctx, offline, paths, false); err != nil || !active || !pending {
		t.Fatalf("Docker socket disappeared: active=%t, pending=%t, error=%v", active, pending, err)
	}
	verifyRoute(http.StatusBadGateway, "")
	if _, _, err := syncDockerWebsites(ctx, client, paths, false); err != nil {
		t.Fatal(err)
	}
	verifyRoute(http.StatusOK, "container")
	running.Store(false)
	if active, pending, err := syncDockerWebsites(ctx, client, paths, false); err != nil || !active || pending {
		t.Fatalf("remove backend = %t, %t, %v", active, pending, err)
	}
	verifyRoute(http.StatusBadGateway, "")
	if err := os.Remove(filepath.Join(stateDir, "orders.json")); err != nil {
		t.Fatal(err)
	}
	if active, _, err := syncDockerWebsites(ctx, client, paths, false); err != nil || active {
		t.Fatalf("last website removed: active = %t, error = %v", active, err)
	}
	if err := application.Close(); err != nil {
		t.Fatal(err)
	}
	if result, err := probeDockerWebsiteBackend(ctx, client, target, networkName); err != nil || result.Reachable || result.Reason != "refused" {
		t.Fatalf("probe closed container port = %+v, %v", result, err)
	}
}

func serveDockerWebsiteTest(t *testing.T, handler http.Handler) *http.Client {
	t.Helper()
	socket := filepath.Join(t.TempDir(), "docker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: handler}
	go server.Serve(listener)
	client := dockerWebsiteClient(socket)
	t.Cleanup(func() {
		client.CloseIdleConnections()
		server.Close()
	})
	return client
}
