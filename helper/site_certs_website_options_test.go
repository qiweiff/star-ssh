package main

import (
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWebsiteNginxOptionsRespectEntryAndWebsiteType(t *testing.T) {
	port := uint16(8080)
	record := WebsiteRecord{Name: "static.example.test", Domains: []string{"static.example.test"}, Type: "static", StaticRoot: "/var/www",
		HTTPEnabled: true, HTTPPort: &port, NginxOptions: &WebsiteNginxOptions{
			HTTP2: true, HSTS: true, HSTSSubdomains: true, WebSocket: true, TrustForwardedProto: true,
		}}
	config := renderWebsiteConfig(record)
	record.NginxOptions = nil
	if renderWebsiteConfig(record) != config {
		t.Fatalf("options for inactive entries affected an HTTP static site:\n%s", config)
	}
}

func TestWebsiteNginxOptionsWithBundledNginx(t *testing.T) {
	bin := os.Getenv("STAR_SSH_TEST_NGINX")
	if bin == "" {
		t.Skip("set STAR_SSH_TEST_NGINX to the bundled Nginx binary")
	}
	paths := makeTestNginxPaths(t)
	paths.bin = bin
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Origin-Proto", r.Header.Get("X-Forwarded-Proto"))
		w.Header().Set("Strict-Transport-Security", "max-age=0")
	}))
	defer backend.Close()
	tlsServer := httptest.NewTLSServer(nil)
	defer tlsServer.Close()
	key, err := x509.MarshalPKCS8PrivateKey(tlsServer.TLS.Certificates[0].PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	certPath, keyPath := filepath.Join(paths.root, "cert.pem"), filepath.Join(paths.root, "key.pem")
	writeTestNginxFile(t, certPath, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsServer.Certificate().Raw})), 0o600)
	writeTestNginxFile(t, keyPath, string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key})), 0o600)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := uint16(listener.Addr().(*net.TCPAddr).Port)
	listener.Close()
	record := WebsiteRecord{
		Name: "example.test", Domains: []string{"example.test"}, Type: "proxy", BackendMode: "direct", BackendProtocol: "http", Target: backend.Listener.Addr().String(),
		HTTPSEnabled: true, HTTPSPort: port, CertPath: certPath, KeyPath: keyPath,
		NginxOptions: &WebsiteNginxOptions{
			HTTP2: true, HSTS: true, HSTSSubdomains: true, MaxBodyMiB: 32, ProxyReadTimeoutSeconds: 75,
			WebSocket: true, DisableProxyBuffering: true, TrustForwardedProto: true, TrustedProxies: "127.0.0.1, ::1",
		},
	}
	config := renderWebsiteConfig(record)
	for _, directive := range []string{"client_max_body_size 32m;", "proxy_read_timeout 75s;", "proxy_http_version 1.1;", "proxy_buffering off;"} {
		if !strings.Contains(config, directive) {
			t.Errorf("missing %q in:\n%s", directive, config)
		}
	}
	writeTestNginxFile(t, paths.conf, `daemon off;
worker_processes 1;
pid run/nginx.pid;
error_log logs/error.log;
events {}
http {
    access_log off;
    set_real_ip_from 127.0.0.0/8;
    real_ip_header X-Real-IP;
    `+nginxSiteInclude+`
}
`, 0o600)
	writeTestNginxFile(t, filepath.Join(paths.confD, "example.conf"), config, 0600)
	if err := testNginxConfig(paths); err != nil {
		t.Fatal(err)
	}
	nginx := exec.Command(paths.bin, "-p", paths.root+"/", "-c", paths.conf)
	nginx.Stderr = os.Stderr
	if err := nginx.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = nginx.Process.Signal(os.Interrupt)
		_ = nginx.Wait()
	})
	waitForNginxTest(t, func() bool {
		_, running := readRunningNginxPID(paths.pid)
		return running
	})

	for _, test := range []struct{ peer, header, expected string }{
		{"127.0.0.1", "http", "http"},
		{"127.0.0.1", "http, https", "https"},
		{"127.0.0.2", "http", "https"},
	} {
		t.Run(test.peer+"/"+test.header, func(t *testing.T) {
			transport := tlsServer.Client().Transport.(*http.Transport).Clone()
			transport.ForceAttemptHTTP2 = true
			dialer := net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(test.peer)}}
			transport.DialContext = dialer.DialContext
			defer transport.CloseIdleConnections()
			client := &http.Client{Timeout: 3 * time.Second, Transport: transport}
			request, err := http.NewRequest(http.MethodGet, fmt.Sprintf("https://127.0.0.1:%d", port), nil)
			if err != nil {
				t.Fatal(err)
			}
			request.Header.Set("X-Forwarded-Proto", test.header)
			request.Header.Set("X-Real-IP", "127.0.0.1")
			response, err := client.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			defer response.Body.Close()
			if response.StatusCode != http.StatusOK || response.ProtoMajor != 2 ||
				response.Header.Get("X-Origin-Proto") != test.expected {
				t.Fatalf("unexpected response: %s %s %+v", response.Proto, response.Status, response.Header)
			}
			if policy := response.Header.Values("Strict-Transport-Security"); len(policy) != 1 || policy[0] != "max-age=15552000; includeSubDomains" {
				t.Fatalf("unexpected HSTS policy %v", policy)
			}
		})
	}
}
