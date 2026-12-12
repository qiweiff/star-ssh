package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/acme"
)

type testDNSACME struct {
	accepted func(context.Context, *acme.Challenge) error
}

func (f testDNSACME) GetAuthorization(_ context.Context, uri string) (*acme.Authorization, error) {
	return &acme.Authorization{
		URI: uri, Status: acme.StatusPending, Wildcard: uri == "wildcard",
		Identifier: acme.AuthzID{Type: "dns", Value: "example.com"},
		Challenges: []*acme.Challenge{{Type: "dns-01", Token: uri}},
	}, nil
}

func (f testDNSACME) DNS01ChallengeRecord(token string) (string, error) { return token, nil }

func (f testDNSACME) Accept(ctx context.Context, challenge *acme.Challenge) (*acme.Challenge, error) {
	return challenge, f.accepted(ctx, challenge)
}

func (f testDNSACME) WaitAuthorization(_ context.Context, uri string) (*acme.Authorization, error) {
	return &acme.Authorization{URI: uri, Status: acme.StatusValid}, nil
}

type testDNSRoundTripper func(*http.Request) (*http.Response, error)

func (f testDNSRoundTripper) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func TestCloudflareDNSChallengeResolverFallback(t *testing.T) {
	const owner = "_acme-challenge.example.com."
	const authoritative = "ns.example.com"
	const cloudflare = "1.1.1.1"
	const google = "dns.google"
	const quotedTXT = `{"Status":0,"Answer":[{"name":"_acme-challenge.example.com.","type":16,"data":"\"current-challenge\""}]}`
	const unquotedTXT = `{"Status":0,"Answer":[{"name":"_acme-challenge.example.com.","type":16,"data":"current-challenge"}]}`
	const oldTXT = `{"Status":0,"Answer":[{"name":"_acme-challenge.example.com.","type":16,"data":"previous-challenge"}]}`
	const nxDomain = `{"Status":3}`
	for _, test := range []struct {
		name          string
		authorityTXT  []string
		publicReplies map[string]string
		systemTXT     []string
		wantCalls     []string
		wantVisible   bool
	}{
		{
			name: "authoritative match", authorityTXT: []string{"current-challenge"},
			wantCalls: []string{authoritative}, wantVisible: true,
		},
		{
			name: "authoritative answer still has old value", authorityTXT: []string{"previous-challenge"},
			wantCalls: []string{authoritative},
		},
		{
			name:          "blocked direct DNS uses Cloudflare over HTTPS",
			publicReplies: map[string]string{cloudflare: quotedTXT},
			wantCalls:     []string{authoritative, cloudflare}, wantVisible: true,
		},
		{
			name: "Cloudflare negative cache tries Google", authorityTXT: []string{},
			publicReplies: map[string]string{cloudflare: nxDomain, google: unquotedTXT},
			wantCalls:     []string{authoritative, cloudflare, google}, wantVisible: true,
		},
		{
			name:          "old public TXT tries the next public resolver",
			publicReplies: map[string]string{cloudflare: oldTXT, google: unquotedTXT},
			wantCalls:     []string{authoritative, cloudflare, google}, wantVisible: true,
		},
		{
			name:      "unavailable public resolvers preserve system fallback",
			systemTXT: []string{"current-challenge"},
			wantCalls: []string{authoritative, cloudflare, google, "system"}, wantVisible: true,
		},
		{
			name:          "unrelated and old records do not verify the challenge",
			publicReplies: map[string]string{cloudflare: strings.Replace(quotedTXT, owner, "other.example.com.", 1), google: oldTXT},
			systemTXT:     []string{"previous-challenge"},
			wantCalls:     []string{authoritative, cloudflare, google, "system"},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			var calls []string
			dns := newCloudflareDNSClient("private-token")
			dns.lookupTXT = func(_ context.Context, name, server string) ([]string, error) {
				if name != owner {
					t.Fatalf("unexpected TXT owner: %s", name)
				}
				if server == "" {
					calls = append(calls, "system")
					return test.systemTXT, nil
				}
				calls = append(calls, server)
				if test.authorityTXT == nil {
					return nil, &net.DNSError{IsTimeout: true}
				}
				return test.authorityTXT, nil
			}
			dns.http.Transport = testDNSRoundTripper(func(request *http.Request) (*http.Response, error) {
				host := request.URL.Hostname()
				calls = append(calls, host)
				query := request.URL.Query()
				if request.Method != http.MethodGet || request.URL.Scheme != "https" || query.Get("type") != "TXT" || query.Get("name") != owner ||
					request.Header.Get("Accept") != "application/dns-json" || request.Header.Get("Authorization") != "" {
					t.Fatalf("unexpected public DNS request: %s %s", request.Method, request.URL)
				}
				response, ok := test.publicReplies[host]
				if !ok {
					return nil, errors.New("public resolver unavailable")
				}
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(response))}, nil
			})
			record := cloudflareChallengeRecord{name: strings.TrimSuffix(owner, "."), content: "current-challenge"}
			if visible := dns.challengeTXTVisible(context.Background(), record, authoritative); visible != test.wantVisible {
				t.Errorf("visibility = %t, want %t", visible, test.wantVisible)
			}
			if !slices.Equal(calls, test.wantCalls) {
				t.Errorf("resolver calls = %v, want %v", calls, test.wantCalls)
			}
		})
	}
}

func TestCloudflareDNSVerificationUsesDelegatedZoneAndReadOnlyAPI(t *testing.T) {
	for _, status := range []int{http.StatusOK, http.StatusForbidden} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			const token = "cfat_test-account-token"
			var recordReads atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.Method != http.MethodGet || req.Header.Get("Authorization") != "Bearer "+token {
					t.Error("verification must use the supplied token and a read-only request")
					http.Error(w, "unexpected request", http.StatusBadRequest)
					return
				}
				switch req.URL.Path {
				case "/zones":
					zones := []cloudflareDNSZone{}
					if req.URL.Query().Get("name") == "example.net" {
						zones = append(zones, cloudflareDNSZone{ID: "dns-zone", Name: "example.net"})
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": zones})
				case "/zones/dns-zone/dns_records":
					recordReads.Add(1)
					w.WriteHeader(status)
					_, _ = w.Write([]byte(`{"success":true,"result":[]}`))
				default:
					t.Errorf("unexpected verification endpoint %s", req.URL.Path)
					http.Error(w, "unsupported token endpoint", http.StatusForbidden)
				}
			}))
			defer server.Close()
			dns := newCloudflareDNSClient(token)
			dns.http, dns.endpoint = server.Client(), server.URL
			dns.lookupCNAME = func(_ context.Context, name string) (string, error) {
				if name != "_acme-challenge.example.com." && name != "_acme-challenge.www.example.com." {
					t.Errorf("unexpected DNS challenge name %s", name)
				}
				return "delegated.example.net.", nil
			}
			err := dns.verifyAccess(context.Background(), []string{"*.example.com", "www.example.com"})
			if status == http.StatusOK && err != nil {
				t.Fatalf("expected scoped account token to pass: %v", err)
			}
			if status == http.StatusForbidden && (err == nil || !strings.Contains(err.Error(), "读取 example.net 的 DNS 记录") || strings.Contains(err.Error(), token)) {
				t.Fatalf("expected DNS read error without token: %v", err)
			}
			if count := recordReads.Load(); count != 1 {
				t.Fatalf("expected one read for the shared DNS zone, got %d", count)
			}
		})
	}
}

func TestCloudflareDNSPublishesBothChallengesBeforeValidationAndCleansUp(t *testing.T) {
	for _, test := range []struct {
		name         string
		cancelOnSend bool
	}{
		{name: "success"},
		{name: "cancelled", cancelOnSend: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			const validationName = "stars.example.net"
			const token = "restricted-dns-token"
			var mu sync.Mutex
			records := map[string]string{"original-id": "original-txt"}
			var zoneQueries int
			server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				if request.Header.Get("Authorization") != "Bearer "+token {
					t.Error("missing Authorization token")
					http.Error(writer, "unauthorized", http.StatusUnauthorized)
					return
				}
				var result any
				switch {
				case request.Method == http.MethodGet && request.URL.Path == "/zones":
					zoneQueries++
					result = []cloudflareDNSZone{}
					if request.URL.Query().Get("name") == "example.net" {
						result = []cloudflareDNSZone{{ID: "zone-id", Name: "example.net", NameServers: []string{"ns1.example.net", "ns2.example.net"}}}
					}
				case request.Method == http.MethodPost && request.URL.Path == "/zones/zone-id/dns_records":
					var body struct {
						Type    string `json:"type"`
						Name    string `json:"name"`
						Content string `json:"content"`
					}
					if err := json.NewDecoder(request.Body).Decode(&body); err != nil || body.Type != "TXT" || body.Name != validationName {
						t.Error("unexpected DNS create request", err)
						http.Error(writer, "unexpected record", http.StatusBadRequest)
						return
					}
					content, err := strconv.Unquote(body.Content)
					if err != nil {
						t.Error("TXT content must be quoted", err)
						http.Error(writer, "invalid TXT", http.StatusBadRequest)
						return
					}
					id := fmt.Sprintf("challenge-%d", len(records))
					records[id] = content
					result = map[string]string{"id": id}
				case request.Method == http.MethodDelete && strings.HasPrefix(request.URL.Path, "/zones/zone-id/dns_records/challenge-"):
					id := strings.TrimPrefix(request.URL.Path, "/zones/zone-id/dns_records/")
					delete(records, id)
				default:
					t.Errorf("unexpected request %s %s", request.Method, request.URL.Path)
					http.Error(writer, "unexpected request", http.StatusBadRequest)
					return
				}
				_ = json.NewEncoder(writer).Encode(map[string]any{"success": true, "result": result})
			}))
			defer server.Close()
			dns := newCloudflareDNSClient(token)
			dns.http, dns.endpoint = server.Client(), server.URL
			dns.lookupCNAME = func(_ context.Context, name string) (string, error) {
				if name != "_acme-challenge.example.com." {
					t.Error("unexpected ACME owner name", name)
				}
				return validationName + ".", nil
			}
			dns.lookupTXT = func(_ context.Context, name, server string) ([]string, error) {
				mu.Lock()
				defer mu.Unlock()
				if name != validationName+"." || !strings.HasPrefix(server, "ns") {
					t.Errorf("unexpected DNS lookup %s on %s", name, server)
				}
				return []string{records["challenge-1"], records["challenge-2"]}, nil
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			issuer := testDNSACME{accepted: func(_ context.Context, _ *acme.Challenge) error {
				mu.Lock()
				defer mu.Unlock()
				if records["challenge-1"] != "apex" || records["challenge-2"] != "wildcard" {
					t.Error("both TXT records must be present before notifying the CA")
				}
				if test.cancelOnSend {
					cancel()
					return context.Canceled
				}
				return nil
			}}
			err := authorizeCloudflareDNSOrder(ctx, issuer, &acme.Order{AuthzURLs: []string{"apex", "wildcard"}}, dns)
			if test.cancelOnSend && !errors.Is(err, context.Canceled) || !test.cancelOnSend && err != nil {
				t.Fatalf("unexpected authorization result: %v", err)
			}
			mu.Lock()
			defer mu.Unlock()
			if len(records) != 1 || records["original-id"] != "original-txt" || zoneQueries != 2 {
				t.Fatalf("TXT cleanup or zone cache failed: %v, %d zone requests", records, zoneQueries)
			}
		})
	}
}

func TestCloudflareDNSRenewalUsesItsOwnStoredCredential(t *testing.T) {
	dir := t.TempDir()
	originToken, dnsToken := "origin-token", "dns-token"
	expiresAt := uint64(time.Now().Add(48 * time.Hour).Unix())
	record := CertRecord{CertDir: dir, CertType: cloudflareOriginCertType, AutoRenewEnabled: true, ExpiresAt: &expiresAt}
	if err := publishCertificateFiles(dir, record, &originToken, nil, nil); err != nil {
		t.Fatal(err)
	}
	record.CertType, record.CloudflareDNS = "public", true
	if err := publishCertificateFiles(dir, record, &dnsToken, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := readCloudflareToken(dir, cloudflareTokenFile); err == nil {
		t.Fatal("the replaced Origin CA credential should be removed")
	}
	renewed, err := renewCloudflareCertificateLocked(context.Background(), record, false, cloudflareDNSTokenFile, func(_ context.Context, current CertRecord, token string) (CertRecord, error) {
		if token != dnsToken || !current.CloudflareDNS || current.CertType != "public" || current.LastRenewAttemptAt == nil {
			t.Fatal("failed to restore the DNS validation method or its credential for renewal")
		}
		return current, nil
	})
	if err != nil || renewed.LastRenewAttemptAt == nil {
		t.Fatal("expected a renewal attempt", err)
	}
}

func TestCloudflareDNSPublishesOriginalOwnerWithoutCNAME(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Name string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Name != "_acme-challenge.example.com" {
			t.Errorf("unexpected TXT owner: %q", body.Name)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"success": true, "result": map[string]string{"id": "new-record"}})
	}))
	defer server.Close()
	dns := newCloudflareDNSClient("test-token")
	dns.http, dns.endpoint = server.Client(), server.URL
	dns.zones["example.com"] = cloudflareDNSZone{ID: "test-zone", Name: "example.com"}
	dns.lookupCNAME = func(context.Context, string) (string, error) {
		return "", &net.DNSError{IsNotFound: true}
	}
	record, err := dns.publish(context.Background(), "*.example.com", "challenge")
	if err != nil || record.name != "_acme-challenge.example.com" {
		t.Fatalf("unexpected published record: %+v, %v", record, err)
	}
}
