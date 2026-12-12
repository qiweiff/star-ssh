package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckNginxCertificateReferencesChecksIncludedSiteFiles(t *testing.T) {
	paths := makeTestNginxPaths(t)
	confDir := filepath.Dir(paths.conf)
	certDir := filepath.Join(confDir, "old cert")
	certPath := filepath.Join(certDir, "site.crt")
	keyPath := filepath.Join(certDir, "site.key")
	site := filepath.Join(paths.confD, "nas.example.test_15137.conf")
	writeTestNginxFile(t, paths.conf, `http { include conf.d/*.conf; }`, 0o600)
	writeTestNginxFile(t, site, `server { listen 443 ssl; ssl_certificate "old cert/site.crt"; ssl_certificate_key
'old cert/site.key'; # ssl_certificate "old cert/unused.crt";
}`, 0o600)
	writeTestNginxFile(t, filepath.Join(paths.confD, "site.conf.disabled"), `ssl_certificate "old cert/unused.crt";`, 0o600)
	for _, path := range []string{certPath, keyPath} {
		if err := checkNginxCertificateReferences(paths, "", path); err == nil || !strings.Contains(err.Error(), site) || !strings.Contains(err.Error(), path) {
			t.Fatalf("expected site to block deletion of %s, got %v", path, err)
		}
	}
	if err := checkNginxCertificateReferences(paths, certDir); err == nil || !strings.Contains(err.Error(), site) {
		t.Fatalf("expected site to block deletion of its certificate directory, got %v", err)
	}
	if err := checkNginxCertificateReferences(paths, "", filepath.Join(certDir, "unused.crt")); err != nil {
		t.Fatalf("commented or disabled config should not block deletion: %v", err)
	}
	if err := os.Remove(site); err != nil {
		t.Fatal(err)
	}
	if err := checkNginxCertificateReferences(paths, "", certPath, keyPath); err != nil {
		t.Fatalf("deletion should be unblocked after removing the site: %v", err)
	}
}

func TestFormatACMEProgressIsLineOrientedJSON(t *testing.T) {
	line := formatACMEProgress("create-order", "创建证书订单", "正在为 example.org 创建 ACME 订单")
	if !strings.HasPrefix(line, "starssh-progress:") {
		t.Fatalf("expected progress prefix, got %q", line)
	}
	var payload map[string]string
	if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "starssh-progress:")), &payload); err != nil {
		t.Fatalf("progress payload must be JSON: %v", err)
	}
	if payload["step"] != "create-order" || payload["title"] != "创建证书订单" {
		t.Fatalf("unexpected progress payload: %#v", payload)
	}
}

func TestExternalCertRecordReportsMissingPaths(t *testing.T) {
	_, err := externalCertRecordFromFlags([]string{
		"--name", "demo",
		"--cert-path", "/no/such/cert.pem",
		"--key-path", "/no/such/key.pem",
	})
	if err == nil {
		t.Fatal("expected missing certificate files to fail")
	}
	message := err.Error()
	if !strings.Contains(message, "/no/such/cert.pem") {
		t.Fatalf("expected certificate path in error, got %q", message)
	}
	if !strings.Contains(message, "/no/such/key.pem") {
		t.Fatalf("expected private key path in error, got %q", message)
	}
}

func TestUnlinkExternalCertificateFiles(t *testing.T) {
	dir := t.TempDir()
	cert := filepath.Join(dir, "server.crt")
	key := filepath.Join(dir, "server.key")
	target := filepath.Join(dir, "key-target.pem")
	for _, path := range []string{cert, target} {
		if err := os.WriteFile(path, []byte("test"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := unlinkExternalCertificateFiles(cert, dir); err == nil {
		t.Fatal("expected directory to be rejected before removing any files")
	}
	if _, err := os.Stat(cert); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, key); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err := unlinkExternalCertificateFiles(cert, key); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range []string{cert, key} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected file to be removed: %s (%v)", path, err)
		}
	}
	if _, err := os.Stat(target); err != nil {
		t.Fatalf("symlink target must be retained: %v", err)
	}
}

func TestEnsureAcmeIncludeKeepsExistingSiteRules(t *testing.T) {
	site := `server {
    listen 80;
    server_name example.org;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
    }
}
`
	next, changed, covers := ensureAcmeIncludeInHTTPConfig(site, []string{"example.org"}, 80)
	if !covers {
		t.Fatal("HTTP site should cover example.org:80")
	}
	if !changed {
		t.Fatal("expected ACME include to be injected")
	}
	if !strings.Contains(next, "proxy_pass http://127.0.0.1:8080") {
		t.Fatal("site proxy rules must stay")
	}
	if !strings.Contains(next, "acme-challenge.inc") {
		t.Fatal("expected ACME include")
	}
	again, changedAgain, _ := ensureAcmeIncludeInHTTPConfig(next, []string{"example.org"}, 80)
	if changedAgain {
		t.Fatal("ACME include injection must be idempotent")
	}
	if again != next {
		t.Fatal("idempotent rewrite must not change content")
	}
}

func TestEnsureAcmeIncludeIgnoresHTTPSServer(t *testing.T) {
	site := `server {
    listen 443 ssl;
    server_name example.org;
    location / {
        proxy_pass http://127.0.0.1:8080;
    }
}
`
	next, changed, covers := ensureAcmeIncludeInHTTPConfig(site, []string{"example.org"}, 80)
	if covers || changed || next != site {
		t.Fatalf("HTTPS-only server must not be treated as HTTP-01 cover, covers=%v changed=%v", covers, changed)
	}
}

func TestEnsureAcmeIncludeSkipsServerNameLookalikes(t *testing.T) {
	site := `server {
    listen 80;
    server_name example.com;
    location / { return 404; }
}
`
	_, changed, covers := ensureAcmeIncludeInHTTPConfig(site, []string{"example.org"}, 80)
	if covers || changed {
		t.Fatal("different server_name must not cover example.org")
	}
}

func TestHttpServerCoversDoesNotMatchAcmePrefixName(t *testing.T) {
	block := `server {
    listen 80;
    server_name example.org;
}`
	if !httpServerCovers(block, []string{"example.org"}, 80) {
		t.Fatal("expected cover")
	}
	if httpServerCovers(block, []string{"example.org"}, 8080) {
		t.Fatal("wrong port must not cover")
	}
}

func TestExternalCertRecordReportsDirectoryAsInvalidKey(t *testing.T) {
	dir := t.TempDir()
	if !filepath.IsAbs(dir) {
		t.Skip("external cert paths must be absolute")
	}
	certPath := filepath.Join(dir, "missing.pem")
	_, err := externalCertRecordFromFlags([]string{
		"--name", "demo",
		"--cert-path", certPath,
		"--key-path", dir,
	})
	if err == nil {
		t.Fatal("expected directory private key path to fail")
	}
	message := err.Error()
	if !strings.Contains(message, dir) {
		t.Fatalf("expected private key path in error, got %q", message)
	}
	if !strings.Contains(message, "directory") && !strings.Contains(message, "does not exist") {
		t.Fatalf("expected directory or missing-file error, got %q", message)
	}
}

func TestCertificateRecordRequiresExplicitType(t *testing.T) {
	args := []string{"--name", "test", "--hosts", "site.test"}
	if _, err := certRecordFromFlags(args); err == nil {
		t.Fatal("accepted a missing certificate type")
	}
	record, err := certRecordFromFlags(append(args, "--cert-type", "selfSigned"))
	if err != nil || record.CertType != "selfSigned" {
		t.Fatalf("explicit type = %q, error %v", record.CertType, err)
	}
}
