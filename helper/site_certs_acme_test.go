package main

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestKillStaleACMEIssueProcessWithoutPidFile(t *testing.T) {
	if killStaleACMEIssueProcess() {
		t.Fatal("missing pid file should not report a kill")
	}
}

func TestIsACMETemporaryNetError(t *testing.T) {
	if !isACMETemporaryNetError(fmt.Errorf(`Post "https://acme.zerossl.com/v2/DV90/newOrder": net/http: timeout awaiting response headers`)) {
		t.Fatal("ZeroSSL header timeout should be retried")
	}
	if !isACMETemporaryNetError(fmt.Errorf("Client.Timeout exceeded while awaiting headers")) {
		t.Fatal("client timeout should be retried")
	}
	if isACMETemporaryNetError(fmt.Errorf("429 urn:ietf:params:acme:error:rateLimited")) {
		t.Fatal("rate limits should not be treated as temporary network errors")
	}
}

func TestACMERetryBackoffStopsAfterTransportErrors(t *testing.T) {
	if d := acmeRetryBackoff(1, nil, nil); d != 0 {
		t.Fatalf("transport errors should not retry, got %s", d)
	}
	if d := acmeRetryBackoff(1, nil, &http.Response{StatusCode: http.StatusTooManyRequests}); d != 0 {
		t.Fatalf("429 should not retry, got %s", d)
	}
	if d := acmeRetryBackoff(1, nil, &http.Response{StatusCode: http.StatusInternalServerError}); d != time.Second {
		t.Fatalf("first 5xx retry should be 1s, got %s", d)
	}
	if d := acmeRetryBackoff(2, nil, &http.Response{StatusCode: http.StatusInternalServerError}); d != 0 {
		t.Fatalf("second 5xx retry should stop, got %s", d)
	}
}

func TestProbeACMEDirectoryURLSucceeds(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusOK)
		_, _ = writer.Write([]byte(`{"newNonce":"https://example.invalid/nonce"}`))
	}))
	t.Cleanup(server.Close)

	if err := probeACMEDirectoryURL(server.Client(), server.URL); err != nil {
		t.Fatalf("expected directory probe to succeed, got %v", err)
	}
}

func TestProbeACMEDirectoryURLTimesOut(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		time.Sleep(2 * time.Second)
	}))
	t.Cleanup(server.Close)

	client := server.Client()
	client.Timeout = 200 * time.Millisecond
	err := probeACMEDirectoryURL(client, server.URL)
	if err == nil {
		t.Fatal("expected directory probe to time out")
	}
	if !strings.Contains(err.Error(), "cannot reach") && !strings.Contains(strings.ToLower(err.Error()), "timeout") && !strings.Contains(strings.ToLower(err.Error()), "deadline") && !strings.Contains(err.Error(), "Client.Timeout") {
		t.Fatalf("expected timeout error, got %v", err)
	}
}

func TestResolveACMECALiteSSL(t *testing.T) {
	for _, id := range []string{"litessl", "lite-ssl", "Lite"} {
		ca, err := resolveACMECA(id)
		if err != nil {
			t.Fatalf("resolve %q: %v", id, err)
		}
		if ca.ID != "litessl" || !ca.NeedsEAB || ca.DirectoryURL != "https://acme.litessl.com/acme/v2/directory" {
			t.Fatalf("unexpected LiteSSL CA for %q: %+v", id, ca)
		}
		if ca.StagingURL != "" {
			t.Fatalf("LiteSSL should not advertise a staging directory")
		}
	}
}

func TestResolveACMECAUnsupported(t *testing.T) {
	if _, err := resolveACMECA("unknown-ca"); err == nil {
		t.Fatal("expected unsupported CA error")
	}
}

func TestLiteSSLRejectsIPAndStaging(t *testing.T) {
	_, err := issuePublicCertificate(PublicIssueOptions{
		Name:     "example.org",
		Domains:  []string{"1.2.3.4"},
		HTTPPort: 80,
		CA:       "litessl",
		Email:    "ops@example.com",
	})
	if err == nil || !strings.Contains(err.Error(), "IP addresses") {
		t.Fatalf("expected LiteSSL IP rejection, got %v", err)
	}
	_, err = issuePublicCertificate(PublicIssueOptions{
		Name:     "example.org",
		Domains:  []string{"example.org"},
		HTTPPort: 80,
		Staging:  true,
		CA:       "litessl",
		Email:    "ops@example.com",
	})
	if err == nil || !strings.Contains(err.Error(), "staging") {
		t.Fatalf("expected LiteSSL staging rejection, got %v", err)
	}
}

func TestDecodeEABHMAC(t *testing.T) {
	raw := []byte("star-ssh-eab-key")
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	decoded, err := decodeEABHMAC(encoded)
	if err != nil {
		t.Fatal(err)
	}
	if string(decoded) != string(raw) {
		t.Fatalf("decoded %q, want %q", decoded, raw)
	}
}

func TestNewACMEAccountRequiresLiteSSLEAB(t *testing.T) {
	ca, err := resolveACMECA("litessl")
	if err != nil {
		t.Fatal(err)
	}
	_, err = newACMEAccount(PublicIssueOptions{Email: "ops@example.com"}, ca)
	if err == nil || !strings.Contains(err.Error(), "External Account Binding") {
		t.Fatalf("expected EAB requirement, got %v", err)
	}
	_, err = newACMEAccount(PublicIssueOptions{EABKID: "kid", EABHMAC: base64.RawURLEncoding.EncodeToString([]byte("hmac-secret"))}, ca)
	if err == nil || !strings.Contains(err.Error(), "--email") {
		t.Fatalf("expected email requirement, got %v", err)
	}
}

func TestRequireNewACMEAccountCredentialsForLiteSSL(t *testing.T) {
	ca, err := resolveACMECA("litessl")
	if err != nil {
		t.Fatal(err)
	}
	err = requireNewACMEAccountCredentials(PublicIssueOptions{Email: "ops@example.com"}, ca)
	if err == nil || !strings.Contains(err.Error(), "External Account Binding") {
		t.Fatalf("expected EAB requirement, got %v", err)
	}
	caLE, err := resolveACMECA("letsencrypt")
	if err != nil {
		t.Fatal(err)
	}
	if err := requireNewACMEAccountCredentials(PublicIssueOptions{}, caLE); err != nil {
		t.Fatalf("Let's Encrypt should not require extra credentials: %v", err)
	}
}

func TestAnnotateACMEIssueErrorKeepsRateLimitOnSelectedCA(t *testing.T) {
	ca, err := resolveACMECA("letsencrypt")
	if err != nil {
		t.Fatal(err)
	}
	limited := fmt.Errorf("create ACME order: 429 urn:ietf:params:acme:error:rateLimited: too many certificates")
	got := annotateACMEIssueError(ca, limited)
	if got == nil || !strings.Contains(got.Error(), "改选 ZeroSSL") {
		t.Fatalf("Let's Encrypt rate limit should stay on Let's Encrypt and hint to switch, got %v", got)
	}
	if strings.Contains(got.Error(), "正在自动改用") {
		t.Fatal("rate limit must not auto-switch CA")
	}
	zerossl, err := resolveACMECA("zerossl")
	if err != nil {
		t.Fatal(err)
	}
	got = annotateACMEIssueError(zerossl, limited)
	if got == nil || !strings.Contains(got.Error(), "改选 Let's Encrypt") {
		t.Fatalf("ZeroSSL rate limit should stay on ZeroSSL, got %v", got)
	}
	if got := annotateACMEIssueError(ca, fmt.Errorf("unauthorized")); !strings.Contains(got.Error(), "unauthorized") || strings.Contains(got.Error(), "改选") {
		t.Fatalf("non-rate-limit errors should pass through, got %v", got)
	}
}

func TestResolveACMEEmailFromDomain(t *testing.T) {
	got := resolveACMEEmail(PublicIssueOptions{Domains: []string{"example.org"}})
	if got != "acme@example.org" {
		t.Fatalf("got %q", got)
	}
}

func TestNewACMEAccountZeroSSLAllowsAutoEAB(t *testing.T) {
	ca, err := resolveACMECA("zerossl")
	if err != nil {
		t.Fatal(err)
	}
	if !ca.AutoEAB {
		t.Fatal("ZeroSSL should auto-fetch EAB")
	}
	acct, err := newACMEAccount(PublicIssueOptions{Domains: []string{"example.org"}}, ca)
	if err != nil {
		t.Fatal(err)
	}
	if acct.ExternalAccountBinding != nil {
		t.Fatal("EAB should be fetched later, not required up front")
	}
	if len(acct.Contact) != 1 || acct.Contact[0] != "mailto:acme@example.org" {
		t.Fatalf("contact = %#v", acct.Contact)
	}
}

func TestFetchZeroSSLEAB(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost {
			t.Errorf("method %s", request.Method)
		}
		if err := request.ParseForm(); err != nil {
			t.Fatal(err)
		}
		if request.Form.Get("email") != "acme@example.org" {
			t.Errorf("email %q", request.Form.Get("email"))
		}
		writer.Header().Set("Content-Type", "application/json")
		encoded := base64.RawURLEncoding.EncodeToString([]byte("star-ssh-eab-key"))
		_, _ = fmt.Fprintf(writer, `{"success":true,"eab_kid":"kid-1","eab_hmac_key":%q}`, encoded)
	}))
	t.Cleanup(server.Close)
	previous := zeroSSLEABURL
	zeroSSLEABURL = server.URL
	t.Cleanup(func() { zeroSSLEABURL = previous })

	eab, err := fetchZeroSSLEAB("acme@example.org")
	if err != nil {
		t.Fatal(err)
	}
	if eab.KID != "kid-1" || string(eab.Key) != "star-ssh-eab-key" {
		t.Fatalf("unexpected EAB: %+v", eab)
	}
}

func TestACMEAccountFileName(t *testing.T) {
	ca, err := resolveACMECA("litessl")
	if err != nil {
		t.Fatal(err)
	}
	if got := acmeAccountFileName(ca, false); got != "litessl-account.json" {
		t.Fatalf("got %s", got)
	}
}
