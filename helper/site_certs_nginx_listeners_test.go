package main

import (
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func testNginxListener(t *testing.T) (net.Listener, uint16) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	return listener, uint16(listener.Addr().(*net.TCPAddr).Port)
}

func requirePortOwner(t *testing.T, port uint16, err error) {
	t.Helper()
	stat, ok := readProcStat(os.Getpid())
	want := fmt.Sprintf("端口 %d 已被 %s（PID %d）占用", port, stat.comm, os.Getpid())
	if !ok || err == nil || !strings.Contains(err.Error(), want) {
		t.Fatalf("expected %q, got %v", want, err)
	}
}

func TestNginxPortConflictBeforeStartupAndACME(t *testing.T) {
	isolateCertData(t)
	oldClient := acmeHTTPClient
	acmeHTTPClient = func() *http.Client {
		t.Fatal("port conflicts must be detected before contacting a CA")
		return nil
	}
	t.Cleanup(func() { acmeHTTPClient = oldClient })
	old := hostServices
	hostServices = testServiceManager(t, systemd)
	t.Cleanup(func() { hostServices = old })
	paths := mustNginxPaths()
	if err := syncNginxBaseConfig(paths); err != nil {
		t.Fatal(err)
	}
	writeTestNginxFile(t, paths.bin, "#!/bin/sh\nexit 0\n", 0700)
	_, port := testNginxListener(t)
	site := filepath.Join(paths.confD, "example.conf")
	writeTestNginxFile(t, site, fmt.Sprintf("server { listen %d; }", port), 0600)
	for _, action := range []string{"start", "restart"} {
		status, err := controlNginxLocked(paths, action)
		requirePortOwner(t, port, err)
		if status.Running || len(status.Ports) != 0 || status.ListenerWarning != err.Error() {
			t.Fatalf("reported configured port as live: %+v", status)
		}
	}
	if commands, _ := os.ReadFile(filepath.Join(hostServices.root, "commands")); strings.Contains(string(commands), "start ") {
		t.Fatalf("unexpected start/restart: %s", commands)
	}
	// A listener on another address, a comment, and UDP are not conflicts.
	writeTestNginxFile(t, site, fmt.Sprintf("# listen %[1]d;\nmap $host $value { listen %[1]d; }\nserver { listen 127.0.0.2:%[1]d; listen %[1]d quic; }", port), 0600)
	if err := checkNginxPorts(paths, configuredNginxListeners(paths.confD)); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(site); err != nil {
		t.Fatal(err)
	}
	req := managedCertRequest{Name: "demo", Domains: []string{"demo.example.test"}, HTTPPort: port,
		CA: "letsencrypt", Settings: certificateSettings{Method: "http", KeyType: "EC256"}}
	_, err := issueManagedCertificate(req)
	requirePortOwner(t, port, err)
	record := CertRecord{Name: req.Name, Hosts: req.Domains, CertType: "public", ACMECA: req.CA, Settings: &req.Settings, RenewalHTTPPort: port}
	if err := writeCertRecord(record); err != nil {
		t.Fatal(err)
	}
	_, err = renewPublicCertificate(record.Name, true)
	requirePortOwner(t, port, err)
	saved, err := readCertRecord(record.Name)
	if err != nil || !strings.Contains(saved.LastRenewError, "PID ") {
		t.Fatalf("missing renewal diagnostic: %s, %v", saved.LastRenewError, err)
	}
	if _, err := os.Stat(dedicatedAcmeConfigPath(req.Name)); !os.IsNotExist(err) {
		t.Fatal("failed HTTP verification left a configuration behind")
	}
	// A stale pidfile must not attribute another program's sockets to Nginx.
	writeTestNginxFile(t, paths.pid, fmt.Sprint(os.Getpid()), 0600)
	if status, err := siteCertsNginxStatus(); err != nil || status.Running || len(status.Ports) > 0 || status.ListenerWarning == "" {
		t.Fatalf("unrelated process reported as Nginx: %+v, %v", status, err)
	}
}

func TestNginxOwnIPv4AndForeignIPv6Only(t *testing.T) {
	ipv4, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ipv4.Close()
	port := uint16(ipv4.Addr().(*net.TCPAddr).Port)
	ipv6, err := net.Listen("tcp6", fmt.Sprintf("[::]:%d", port))
	if err != nil {
		t.Skipf("IPv6 unavailable: %v", err)
	}
	defer ipv6.Close()
	listeners, err := readNginxListeners(0)
	if err != nil {
		t.Fatal(err)
	}
	// Assign only the IPv4 socket to the managed master.
	wildcard := netip.AddrPortFrom(netip.IPv4Unspecified(), port)
	delete(listeners.other, wildcard)
	listeners.owned[wildcard] = true
	loopback := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), port)
	if err := listeners.conflict([]netip.AddrPort{loopback}); err != nil {
		t.Fatal(err)
	}
	ipv4.Close()
	delete(listeners.owned, wildcard)
	if err := listeners.conflict([]netip.AddrPort{wildcard}); err != nil {
		t.Fatal(err)
	}
}

func TestACMEConflictRestoresSiteAndDedicatedConfig(t *testing.T) {
	isolateCertData(t)
	old := hostServices
	hostServices = testServiceManager(t, systemd)
	t.Cleanup(func() { hostServices = old })
	paths := mustNginxPaths()
	if err := syncNginxBaseConfig(paths); err != nil {
		t.Fatal(err)
	}
	if err := ensureWebsiteDirs(); err != nil {
		t.Fatal(err)
	}
	writeTestNginxFile(t, paths.bin, "#!/bin/sh\nexit 0\n", 0700)
	// Loopback preflight on 127.0.0.1 passes. The wildcard listen fails
	// after the ACME include has been injected and the old file removed.
	other, err := net.Listen("tcp4", "127.0.0.2:0")
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	port := uint16(other.Addr().(*net.TCPAddr).Port)
	config := fmt.Sprintf("server {\n    listen %d;\n    server_name demo.example.test;\n}\n", port)
	site := filepath.Join(paths.confD, "site.conf")
	writeTestNginxFile(t, site, config, 0640)
	dedicated := dedicatedAcmeConfigPath("demo")
	writeTestNginxFile(t, dedicated, "# previous challenge", 0600)
	record := WebsiteRecord{Name: "site", Domains: []string{"demo.example.test"}, HTTPEnabled: true, HTTPPort: &port,
		Type: "static", StaticRoot: paths.root, ConfigHash: configHash(config)}
	if err := writeWebsiteRecord(record); err != nil {
		t.Fatal(err)
	}
	_, err = writeAcmeChallengeConfig("demo", record.Domains, port, true)
	requirePortOwner(t, port, err)
	for path, expected := range map[string]string{site: config, dedicated: "# previous challenge"} {
		if data, err := os.ReadFile(path); err != nil || string(data) != expected {
			t.Fatalf("failed to restore %s: %q, %v", path, data, err)
		}
	}
	if after, err := readWebsiteRecord("site"); err != nil || after.ConfigHash != record.ConfigHash {
		t.Fatalf("unexpected hash after failure: %q, %v", after.ConfigHash, err)
	}
}

func TestLiveNginxHTTPChallengePortConflict(t *testing.T) {
	bin := os.Getenv("STAR_SSH_TEST_NGINX")
	if bin == "" {
		t.Skip("requires the bundled nginx")
	}
	isolateCertData(t)
	old := hostServices
	hostServices = serviceManager{}
	t.Cleanup(func() { hostServices = old })
	paths := mustNginxPaths()
	if err := syncNginxBaseConfig(paths); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(bin, paths.bin); err != nil {
		t.Fatal(err)
	}
	other, blocked := testNginxListener(t)
	reservation, active := testNginxListener(t)
	reservation.Close()
	site := filepath.Join(paths.confD, "site.conf")
	config := fmt.Sprintf("server { listen 127.0.0.1:%d; return 200 'existing site'; }\n", active)
	writeTestNginxFile(t, site, config, 0600)
	if err := runNginx(paths); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := stopNginxProcess(paths); err != nil {
			t.Error(err)
		}
	})
	waitForNginxTest(t, func() bool { _, live := readRunningNginxPID(paths.pid); return live })
	const host = "demo.example.test"
	check := func() error {
		_, err := writeAcmeChallengeConfig("demo", []string{host}, blocked, true)
		return err
	}
	requirePortOwner(t, blocked, check())
	// Resetting a manually edited site to its original blocked port must
	// preserve the working file, the dedicated challenge, and the revision.
	if err := ensureWebsiteDirs(); err != nil {
		t.Fatal(err)
	}
	record := WebsiteRecord{Name: "site", Domains: []string{host}, HTTPEnabled: true, HTTPPort: &blocked,
		Type: "static", StaticRoot: paths.root, ConfigHash: configHash(config)}
	if err := writeWebsiteRecord(record); err != nil {
		t.Fatal(err)
	}
	saved, err := readWebsiteRecord("site")
	if err != nil {
		t.Fatal(err)
	}
	dedicated := dedicatedAcmeConfigPath("site")
	writeTestNginxFile(t, dedicated, "# previous challenge", 0600)
	_, err = resetWebsiteConfig("site", saved.Revision)
	requirePortOwner(t, blocked, err)
	if _, err := readWebsiteForUpdate(websiteRecordPath("site"), saved.Revision); err != nil {
		t.Fatal(err)
	}
	for path, expected := range map[string]string{site: config, dedicated: "# previous challenge"} {
		if data, err := os.ReadFile(path); err != nil || string(data) != expected {
			t.Fatalf("failed to restore %s: %q, %v", path, data, err)
		}
	}
	both := config + fmt.Sprintf("server {\n    listen 127.0.0.1:%d;\n    server_name %s;\n}\n", blocked, host)
	writeTestNginxFile(t, site, both, 0600)
	if err := testNginxConfig(paths); err != nil {
		t.Fatal(err)
	}
	requirePortOwner(t, blocked, signalNginx(paths, "reload"))
	status, err := siteCertsNginxStatus()
	if err != nil || !status.Running || !slices.Equal(status.Ports, []uint16{active}) || status.ListenerWarning == "" {
		t.Fatalf("expected only the old listener: %+v, %v", status, err)
	}
	code, body, err := requestHTTP01Challenge(fmt.Sprintf("http://127.0.0.1:%d/", active), host)
	if code != 200 || body != "existing site" || err != nil {
		t.Fatalf("existing site unavailable: %d %q %v", code, body, err)
	}

	// An external include bypasses the static check. nginx -s reload exits
	// successfully even though the master cannot open the socket.
	writeTestNginxFile(t, filepath.Join(paths.root, "conf", "custom.inc"),
		fmt.Sprintf("server { listen 127.0.0.1:%d; }\n", blocked), 0600)
	writeTestNginxFile(t, site, config+"include custom.inc;\n", 0600)
	requirePortOwner(t, blocked, signalNginx(paths, "reload"))
	if err := nginxFailure(paths, nil, nginxLogSize(paths), nil); err != nil {
		t.Fatal("a historical bind error was reused", err)
	}
	writeTestNginxFile(t, site, both, 0600)
	other.Close()
	for i := 0; i < 2; i++ {
		if err := check(); err != nil {
			t.Fatal(err)
		}
		if _, err := writeAcmeChallenge("demo", "token", "proof", false); err != nil {
			t.Fatal(err)
		}
		if err := verifyLocalHTTP01Challenge(host, blocked, "token", "proof"); err != nil {
			t.Fatal(err)
		}
	}
	status, err = siteCertsNginxStatus()
	expected := []uint16{active, blocked}
	slices.Sort(expected)
	if err != nil || !slices.Equal(status.Ports, expected) || status.ListenerWarning != "" {
		t.Fatalf("listeners after release: %+v, %v", status, err)
	}
}
