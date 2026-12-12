package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestVerifyCloudflareToken(t *testing.T) {
	const token = "test-api-token"
	for _, tc := range []struct {
		name string
		code int
		body string
		ok   bool
	}{
		{"active", http.StatusOK, `{"success":true,"result":{"status":"active"}}`, true},
		{"expired", http.StatusOK, `{"success":true,"result":{"status":"expired"}}`, false},
		{"rejected", http.StatusForbidden, `{"success":false,"errors":[{"message":"test-api-token"}]}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.Method != http.MethodGet || req.Header.Get("Authorization") != "Bearer "+token {
					t.Error("unexpected Cloudflare verification request")
				}
				w.WriteHeader(tc.code)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer server.Close()
			err := verifyCloudflareToken(context.Background(), server.Client(), server.URL, token)
			if (err == nil) != tc.ok || (err != nil && strings.Contains(err.Error(), token)) {
				t.Fatalf("unexpected verification result: %v", err)
			}
		})
	}
}

func TestOriginCertificateRenewsWithStoredToken(t *testing.T) {
	domains, err := normalizeOriginDomains([]string{" Example.com. ", "*.example.com", "example.com"})
	if err != nil || !slices.Equal(domains, []string{"example.com", "*.example.com"}) {
		t.Fatalf("normalized domains = %v, error = %v", domains, err)
	}
	now := time.Now()
	soon := uint64(now.Add(24 * time.Hour).Unix())
	dir := t.TempDir()
	token := "test-origin-token"
	record := CertRecord{
		ID: "example", Name: "example", Hosts: domains, CertDir: dir, CertType: cloudflareOriginCertType,
		CertPath: filepath.Join(dir, "server.crt"), KeyPath: filepath.Join(dir, "server.key"),
		AutoRenewEnabled: true, ExpiresAt: &soon, RenewBeforeDays: 30,
	}
	if err := publishCertificateFiles(dir, record, &token, nil, nil); err != nil {
		t.Fatal(err)
	}
	signer, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var reject atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if reject.Load() {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"errors": []map[string]string{{"message": "bad token " + token}}})
			return
		}
		var body struct {
			CSR       string   `json:"csr"`
			Hostnames []string `json:"hostnames"`
			Type      string   `json:"request_type"`
			Validity  int      `json:"requested_validity"`
		}
		if req.Method != http.MethodPost || req.Header.Get("Authorization") != "Bearer "+token ||
			json.NewDecoder(req.Body).Decode(&body) != nil || !slices.Equal(body.Hostnames, domains) ||
			body.Type != "origin-ecc" || body.Validity != 365 {
			t.Error("unexpected Cloudflare signing request")
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		block, _ := pem.Decode([]byte(body.CSR))
		if block == nil {
			t.Error("missing PEM CSR")
			http.Error(w, "invalid CSR", http.StatusBadRequest)
			return
		}
		csr, err := x509.ParseCertificateRequest(block.Bytes)
		if err != nil || csr.CheckSignature() != nil || !slices.Equal(csr.DNSNames, domains) {
			t.Error("unexpected certificate signing request")
			http.Error(w, "invalid CSR", http.StatusBadRequest)
			return
		}
		cert := &x509.Certificate{
			SerialNumber: big.NewInt(1), DNSNames: domains,
			NotBefore: now.Add(-time.Hour), NotAfter: now.Add(365 * 24 * time.Hour),
		}
		der, err := x509.CreateCertificate(rand.Reader, cert, cert, csr.PublicKey, signer)
		if err != nil {
			t.Error(err)
			http.Error(w, "cannot issue certificate", http.StatusInternalServerError)
			return
		}
		certPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
		if err := json.NewEncoder(w).Encode(map[string]any{"success": true, "result": map[string]string{"certificate": certPEM}}); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	issuer := originCertificateIssuer{client: server.Client(), endpoint: server.URL}
	paths := nginxPaths{root: filepath.Join(dir, "nginx"), pid: filepath.Join(dir, "nginx.pid")}
	renewed, err := renewOriginCertificateLocked(context.Background(), record, false, issuer, paths)
	if err != nil {
		t.Fatal(err)
	}
	if *renewed.ExpiresAt <= soon || renewed.LastRenewAttemptAt == nil {
		t.Fatalf("renewed certificate expiry or attempt was not recorded: %+v", renewed)
	}
	status := certStatusPaths(renewed.CertPath, renewed.KeyPath)
	if !status.OK {
		t.Fatalf("renewed certificate and key were not deployed: %+v", status)
	}
	data, err := os.ReadFile(filepath.Join(dir, "record.json"))
	if err != nil || bytes.Contains(data, []byte(token)) {
		t.Fatal("could not read record or token leaked into the certificate record")
	}
	if stored, err := readCloudflareToken(dir, cloudflareTokenFile); err != nil || stored != token {
		t.Fatal("renewal token was not stored in a 0600 file")
	}
	if unchanged, err := renewOriginCertificateLocked(context.Background(), renewed, false, originCertificateIssuer{}, paths); err != nil || unchanged.ExpiresAt != renewed.ExpiresAt {
		t.Fatal("a certificate outside the renewal window was renewed again")
	}
	if err := publishCertificateFiles(dir, record, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(record.CertPath)
	if err != nil {
		t.Fatal(err)
	}
	reject.Store(true)
	failed, err := renewOriginCertificateLocked(context.Background(), record, false, issuer, paths)
	if err == nil || strings.Contains(err.Error(), token) || failed.LastRenewError == "" {
		t.Fatalf("failed renewal did not provide a redacted error: %v", err)
	}
	if after, err := os.ReadFile(record.CertPath); err != nil || !bytes.Equal(before, after) {
		t.Fatal("failed renewal changed the existing certificate", err)
	}
}

func TestOriginDeploymentRestoresFilesOnReloadFailure(t *testing.T) {
	dir := t.TempDir()
	record := CertRecord{CertType: cloudflareOriginCertType, AutoRenewEnabled: true}
	oldToken := "original-token"
	if err := publishCertificateFiles(dir, record, &oldToken, []certificateFile{{name: "server.crt", content: []byte("original certificate")}}, nil); err != nil {
		t.Fatal(err)
	}
	newToken := "replacement-token"
	reloadError := errors.New("Nginx reload failed")
	if err := publishCertificateFiles(dir, record, &newToken, []certificateFile{{name: "server.crt", content: []byte("new certificate")}}, func() error { return reloadError }); !errors.Is(err, reloadError) {
		t.Fatalf("expected reload failure, got %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(dir, "server.crt")); err != nil || string(data) != "original certificate" {
		t.Fatal("deployment did not restore the original certificate", err)
	}
	if token, err := readCloudflareToken(dir, cloudflareTokenFile); err != nil || token != oldToken {
		t.Fatal("deployment did not restore the original token", err)
	}
	record.AutoRenewEnabled = false
	if err := publishCertificateFiles(dir, record, &oldToken, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, cloudflareTokenFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("renewal token remained after disabling auto-renew", err)
	}
}
