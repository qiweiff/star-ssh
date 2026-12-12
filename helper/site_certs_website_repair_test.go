package main

import (
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRepairWebsiteCertificatePreservesSiteRulesAndRollsBackOnReloadFailure(t *testing.T) {
	server := httptest.NewTLSServer(nil)
	defer server.Close()
	cert := server.Certificate()
	key, err := x509.MarshalPKCS8PrivateKey(server.TLS.Certificates[0].PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	certDir := t.TempDir()
	certPath := filepath.Join(certDir, "new certificate.pem")
	keyPath := filepath.Join(certDir, "new key.pem")
	writeTestNginxFile(t, certPath, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw})), 0o600)
	writeTestNginxFile(t, keyPath, string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key})), 0o600)
	for _, test := range []struct {
		name, hostname string
		reloadOK       bool
		wantError      string
	}{
		{"repair", cert.DNSNames[0], true, ""},
		{"reload failed", cert.DNSNames[0], false, "nginx -s reload"},
		{"hostname mismatch", "uncovered.invalid", true, "不覆盖域名"},
	} {
		t.Run(test.name, func(t *testing.T) {
			paths := makeTestNginxPaths(t)
			stateDir := filepath.Join(filepath.Dir(paths.root), "websites")
			if err := os.Mkdir(stateDir, 0o700); err != nil {
				t.Fatal(err)
			}
			oldCert := filepath.Join(certDir, "missing.pem")
			oldKey := filepath.Join(certDir, "missing.key")
			name := "old.example.test_15137"
			configPath := filepath.Join(paths.confD, name+".conf")
			listener, err := net.Listen("tcp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			port := uint16(listener.Addr().(*net.TCPAddr).Port)
			listener.Close()
			configuration := fmt.Sprintf(`server {
    listen 127.0.0.1:%d ssl;
    server_name %s;
    ssl_certificate %s;
    ssl_certificate_key %s;
    # Keep the site's existing routes and comments.
    location / { proxy_pass http://127.0.0.1:12345; }
}
`, port, test.hostname, nginxQuote(oldCert), nginxQuote(oldKey))
			writeTestNginxFile(t, configPath, configuration, 0o640)
			record := WebsiteRecord{Name: name, Type: "proxy", BackendMode: "direct", BackendProtocol: "http", Target: "127.0.0.1:12345", Domains: []string{test.hostname}, HTTPSEnabled: true, HTTPSPort: port, CertPath: oldCert, KeyPath: oldKey, ConfigHash: configHash(configuration)}
			metadata, err := json.Marshal(record)
			if err != nil {
				t.Fatal(err)
			}
			statePath := filepath.Join(stateDir, name+".json")
			writeTestNginxFile(t, statePath, string(metadata), 0o600)
			writeTestNginxFile(t, paths.pid, fmt.Sprint(os.Getpid()), 0o600)
			writeTestNginxFile(t, paths.conf, "events {}\nhttp { access_log off; include conf.d/*.conf; }", 0o600)
			t.Setenv("STAR_SSH_TEST_REPAIR_RELOAD_OK", fmt.Sprint(test.reloadOK))
			writeTestNginxFile(t, paths.bin, `#!/bin/sh
case "$*" in
  *" -t")
    if [ -n "$STAR_SSH_TEST_NGINX" ]; then exec "$STAR_SSH_TEST_NGINX" "$@"; fi
    exit 0 ;;
  *" -s reload") test "$STAR_SSH_TEST_REPAIR_RELOAD_OK" = true ;;
  *) exit 1 ;;
esac
`, 0o700)
			err = repairWebsiteCertificateLocked(paths, []string{name}, oldCert, certDir, certPath, keyPath)
			if test.wantError == "" && err != nil || test.wantError != "" && (err == nil || !strings.Contains(err.Error(), test.wantError)) {
				t.Fatalf("repair returned %v, want %q", err, test.wantError)
			}
			data, err := os.ReadFile(configPath)
			if err != nil {
				t.Fatal(err)
			}
			state, err := os.ReadFile(statePath)
			if err != nil {
				t.Fatal(err)
			}
			if test.wantError != "" {
				if string(data) != configuration || string(state) != string(metadata) {
					t.Fatal("failed repair left changes on disk")
				}
				return
			}
			expected := strings.NewReplacer(oldCert, certPath, oldKey, keyPath).Replace(configuration)
			if string(data) != expected {
				t.Fatalf("expected only certificate paths to change: %s", data)
			}
			if err := json.Unmarshal(state, &record); err != nil {
				t.Fatal(err)
			}
			if record.CertPath != certPath || record.KeyPath != keyPath || record.ConfigHash != configHash(expected) {
				t.Fatalf("website record was not updated: %+v", record)
			}
		})
	}
}
