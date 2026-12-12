package main

import (
	"encoding/pem"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSaveWebsiteRestoresFilesWhenNginxFails(t *testing.T) {
	tests := []struct {
		name, failPhase string
		existing        bool
		running         bool
	}{
		{name: "invalid configuration", failPhase: "test"},
		{name: "failed startup", failPhase: "start"},
		{name: "failed reload", failPhase: "reload", existing: true, running: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			paths := makeTestNginxPaths(t)
			previous := hostServices
			hostServices = testServiceManager(t, systemd)
			t.Cleanup(func() { hostServices = previous })
			t.Setenv("STAR_SSH_TEST_SERVICE_PROGRAM", paths.bin)
			stateDir := filepath.Join(filepath.Dir(paths.root), "websites")
			if err := os.Mkdir(stateDir, 0o700); err != nil {
				t.Fatal(err)
			}
			const name = "demo.example.test"
			const previousRecord = `{"name":"demo.example.test","target":"127.0.0.1:3000"}`
			recordPath := filepath.Join(stateDir, name+".json")
			configPath := filepath.Join(paths.confD, name+".conf")
			acmePath := filepath.Join(paths.confD, "acme-"+name+".conf")
			writeTestNginxFile(t, acmePath, "# dedicated ACME server", 0o640)
			if test.existing {
				writeTestNginxFile(t, recordPath, previousRecord, 0o600)
				writeTestNginxFile(t, configPath, "# previous site", 0o640)
			}
			if test.running {
				writeTestNginxFile(t, paths.pid, fmt.Sprint(os.Getpid()), 0o600)
			}
			t.Setenv("STAR_SSH_TEST_FAIL_PHASE", test.failPhase)
			t.Setenv("STAR_SSH_TEST_ACME_PATH", acmePath)
			writeTestNginxFile(t, paths.bin, `#!/bin/sh
test ! -e "$STAR_SSH_TEST_ACME_PATH" || exit 2
case "$*" in
  *" -t") phase=test ;;
  *" -s reload") phase=reload ;;
  *) phase=start ;;
esac
if [ "$STAR_SSH_TEST_FAIL_PHASE" = "$phase" ]; then
  echo "failed $phase" >&2
  exit 1
fi
`, 0o700)
			port := uint16(8080)
			record := WebsiteRecord{Name: name, Domains: []string{name}, Type: "proxy", BackendMode: "direct", BackendProtocol: "http", Target: "127.0.0.1:4000",
				ConfigPath: configPath, HTTPEnabled: true, HTTPPort: &port}
			if err := saveWebsiteAndReload(paths, record, "# new site", "", false); err == nil ||
				!strings.Contains(err.Error(), "failed "+test.failPhase) {
				t.Fatalf("expected Nginx %s error, got %v", test.failPhase, err)
			}
			checkFile := func(path, expected string, mode os.FileMode) {
				t.Helper()
				data, err := os.ReadFile(path)
				if err != nil || string(data) != expected {
					t.Fatalf("%s = %q, %v, expected %q", path, data, err, expected)
				}
				info, err := os.Stat(path)
				if err != nil || info.Mode().Perm() != mode {
					t.Fatalf("%s: unexpected file mode: %v, %v", path, info, err)
				}
			}
			checkFile(acmePath, "# dedicated ACME server", 0o640)
			if test.existing {
				checkFile(configPath, "# previous site", 0o640)
				checkFile(recordPath, previousRecord, 0o600)
			} else {
				for _, path := range []string{configPath, recordPath} {
					if _, err := os.Stat(path); !os.IsNotExist(err) {
						t.Fatalf("failed creation left %s: %v", path, err)
					}
				}
			}
			if err := validateWebsiteSaveMode(recordPath, name, test.existing); err != nil {
				t.Fatalf("corrected configuration cannot be retried: %v", err)
			}
			t.Setenv("STAR_SSH_TEST_FAIL_PHASE", "")
			if err := saveWebsiteAndReload(paths, record, "# corrected site", "", false); err != nil {
				t.Fatalf("saving corrected configuration failed: %v", err)
			}
			saved, err := readWebsiteRecordFile(recordPath)
			if err != nil || saved.Target != record.Target {
				t.Fatalf("corrected record = %v, %v", saved, err)
			}
			if _, err := os.Stat(acmePath); !os.IsNotExist(err) {
				t.Fatalf("dedicated ACME config still active: %v", err)
			}
		})
	}
}

func TestDeleteWebsiteKeepsTheRecordWhenReloadFails(t *testing.T) {
	for _, reloadOK := range []bool{true, false} {
		t.Run(fmt.Sprintf("reload_ok_%t", reloadOK), func(t *testing.T) {
			paths := makeTestNginxPaths(t)
			name := "nas.example.test_15137"
			stateDir := filepath.Join(filepath.Dir(paths.root), "websites")
			if err := os.Mkdir(stateDir, 0o700); err != nil {
				t.Fatal(err)
			}
			site := filepath.Join(paths.confD, name+".conf")
			metadata := filepath.Join(stateDir, name+".json")
			other := filepath.Join(paths.confD, "nas.example.test.conf")
			writeTestNginxFile(t, site, "ssl_certificate /missing/old.crt;", 0o640)
			writeTestNginxFile(t, metadata, `{"name":"nas.example.test_15137","domains":["nas.example.test"],"type":"static","staticRoot":"/var/www","httpEnabled":true,"httpPort":8080}`, 0o600)
			writeTestNginxFile(t, other, "# another website", 0o600)
			writeTestNginxFile(t, paths.pid, fmt.Sprint(os.Getpid()), 0o600)
			t.Setenv("STAR_SSH_TEST_DELETED_SITE", site)
			t.Setenv("STAR_SSH_TEST_RELOAD_OK", fmt.Sprint(reloadOK))
			writeTestNginxFile(t, paths.bin, `#!/bin/sh
test ! -e "$STAR_SSH_TEST_DELETED_SITE" || exit 1
case "$*" in
  *" -t") exit 0 ;;
  *" -s reload") test "$STAR_SSH_TEST_RELOAD_OK" = true ;;
  *) exit 1 ;;
esac
`, 0o700)
			if err := deleteWebsiteLocked(paths, name); (err == nil) != reloadOK {
				t.Fatalf("website deletion error = %v", err)
			}
			for _, file := range []string{site, metadata} {
				_, err := os.Stat(file)
				if reloadOK && !os.IsNotExist(err) || !reloadOK && err != nil {
					t.Fatalf("website file %s after deletion: %v", file, err)
				}
			}
			if _, err := os.Stat(other); err != nil {
				t.Fatalf("unrelated website removed: %v", err)
			}
			if !reloadOK {
				if info, err := os.Stat(site); err != nil || info.Mode().Perm() != 0o640 {
					t.Fatalf("restored configuration metadata differs: %v, %v", info, err)
				}
			}
		})
	}
}

func TestWebsiteBackendModeRequiresExplicitSelection(t *testing.T) {
	paths := makeTestNginxPaths(t)
	writeTestNginxFile(t, nginxUpstreamConfigPath(paths, "gateway_pool"), "upstream gateway_pool { server 127.0.0.1:8080; }", 0o600)
	for _, target := range []string{"gateway_pool", "gateway_pool:8080"} {
		if _, err := websiteBackendMode(paths, "", target); err == nil {
			t.Fatalf("accepted missing backend mode for %s", target)
		}
	}
	if mode, err := websiteBackendMode(paths, "upstream", "gateway_pool"); err != nil || mode != "upstream" {
		t.Fatalf("group mode = %q, %v", mode, err)
	}
	if _, err := websiteBackendMode(paths, "direct", "gateway_pool"); err == nil {
		t.Fatal("direct mode must not silently select an existing group")
	}
	if _, err := websiteBackendMode(paths, "upstream", "missing_pool"); err == nil {
		t.Fatal("upstream mode must reject a missing group")
	}
}

func TestWebsiteCertificateExpiryReadsDeployedCertificate(t *testing.T) {
	server := httptest.NewTLSServer(nil)
	defer server.Close()
	cert := server.Certificate()
	dir := t.TempDir()
	path := filepath.Join(dir, "cert.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "live.pem")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if expiry := websiteCertificateExpiry(link); expiry == nil || *expiry != cert.NotAfter.Unix() {
		t.Fatalf("expected deployed certificate expiry %v, got %v", cert.NotAfter, expiry)
	}
	if expiry := websiteCertificateExpiry(dir); expiry != nil {
		t.Fatal("directory must not have a certificate expiry")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if expiry := websiteCertificateExpiry(link); expiry != nil {
		t.Fatal("missing certificate must not have an expiry")
	}
}

func TestWebsiteBackendProtocolsGenerateProxyConfig(t *testing.T) {
	modes := []struct{ mode, target, nginxTarget string }{
		{"direct", "[::1]:50051", "[::1]:50051"},
		{"upstream", "backend_pool", "backend_pool"},
		{dockerWebsiteMode, "backend:50051", dockerWebsiteUpstream("demo")},
	}
	for _, mode := range modes {
		for _, protocol := range []string{"http", "https", "grpc"} {
			t.Run(mode.mode+"/"+protocol, func(t *testing.T) {
				port := uint16(8080)
				record := WebsiteRecord{
					Name: "demo", Domains: []string{"demo.test"}, Type: "proxy", Target: mode.target,
					CertPath: "/test.crt", KeyPath: "/test.key",
					BackendMode: mode.mode, BackendProtocol: protocol,
					HTTPEnabled: true, HTTPPort: &port, HTTPSEnabled: true, HTTPSPort: 8443,
					NginxOptions: &WebsiteNginxOptions{HSTS: true, WebSocket: true,
						DisableProxyBuffering: true, ProxyReadTimeoutSeconds: 42},
				}
				data, err := encodeWebsiteRecord(record)
				if err != nil {
					t.Fatal(err)
				}
				path := filepath.Join(t.TempDir(), "demo.json")
				writeTestNginxFile(t, path, string(data), 0o600)
				saved, err := readWebsiteRecordFile(path)
				if err != nil || saved.BackendProtocol != protocol {
					t.Fatalf("saved protocol %q, error %v", saved.BackendProtocol, err)
				}
				config := renderWebsiteConfig(saved)
				prefix := "proxy"
				if protocol == "grpc" {
					prefix = "grpc"
					if !strings.Contains(config, "listen 8080 http2;") || strings.Count(config, "http2 on;") != 1 ||
						strings.Contains(config, "proxy_pass ") || strings.Contains(config, "proxy_buffering ") ||
						strings.Contains(config, "map $http_upgrade") ||
						!strings.Contains(config, "grpc_hide_header Strict-Transport-Security;") {
						t.Fatalf("unexpected gRPC configuration:\n%s", config)
					}
				}
				for _, directive := range []string{
					fmt.Sprintf("%s_pass %s://%s;", prefix, protocol, mode.nginxTarget),
					prefix + "_set_header X-Forwarded-Proto $scheme;",
					prefix + "_read_timeout 42s;",
				} {
					if strings.Count(config, directive) != 2 {
						t.Errorf("expected %q in both entries:\n%s", directive, config)
					}
				}
				if strings.Contains(config, "proxy_ssl_server_name on;") != (protocol == "https") {
					t.Errorf("unexpected SNI setting:\n%s", config)
				}
			})
		}
	}
}

func TestRenderWebsiteHTTPConfigUsesSharedAcmeInclude(t *testing.T) {
	port := uint16(80)
	record := WebsiteRecord{
		Name:         "example.org",
		Domains:      []string{"example.org"},
		HTTPEnabled:  true,
		HTTPPort:     &port,
		HTTPSEnabled: false,
		Type:         "proxy",
		BackendMode:  "direct", BackendProtocol: "http",
		Target: "127.0.0.1:8080",
	}
	config := renderWebsiteConfig(record)
	if strings.Contains(config, "location ^~ /.well-known/acme-challenge/") {
		t.Fatal("website HTTP server should include the shared ACME snippet, not inline a second server")
	}
	if !strings.Contains(config, "acme-challenge.inc") {
		t.Fatal("expected shared ACME include")
	}
	if !strings.Contains(config, "proxy_pass http://127.0.0.1:8080") {
		t.Fatal("expected site proxy rules")
	}

	record.HTTPSEnabled = true
	record.HTTPSPort = 443
	config = renderWebsiteConfig(record)
	if strings.Count(config, "proxy_pass http://127.0.0.1:8080;") != 2 {
		t.Fatalf("both entries should serve the backend:\n%s", config)
	}
}

func TestValidateWebsiteSaveModeRejectsDuplicateCreate(t *testing.T) {
	recordPath := filepath.Join(t.TempDir(), "demo.json")
	if err := os.WriteFile(recordPath, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}

	err := validateWebsiteSaveMode(recordPath, "demo", false)
	if err == nil || !strings.Contains(err.Error(), "WEBSITE_ALREADY_EXISTS") {
		t.Fatalf("expected duplicate website error, got %v", err)
	}
	if err := validateWebsiteSaveMode(recordPath, "demo", true); err != nil {
		t.Fatalf("expected editing an existing website to be allowed, got %v", err)
	}
}

func TestValidateWebsiteSaveModeRequiresExistingRecordForEdit(t *testing.T) {
	recordPath := filepath.Join(t.TempDir(), "missing.json")
	if err := validateWebsiteSaveMode(recordPath, "missing", false); err != nil {
		t.Fatalf("expected a new website name to be allowed, got %v", err)
	}
	err := validateWebsiteSaveMode(recordPath, "missing", true)
	if err == nil || !strings.Contains(err.Error(), "WEBSITE_NOT_FOUND") {
		t.Fatalf("expected missing website error, got %v", err)
	}
}
