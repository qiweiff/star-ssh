package main

import (
	"net"
	"testing"
)

func TestWebsiteProbeAddress(t *testing.T) {
	for _, tc := range []struct {
		target   string
		protocol string
		want     string
	}{
		{"127.0.0.1:8080", "", "127.0.0.1:8080"},
		{"[::1]:8080", "", "[::1]:8080"},
		{"http://Example.com/api", "http", "example.com:80"},
		{"http://[::1]:8080/api", "http", "[::1]:8080"},
		{"example.com", "https", "example.com:443"},
		{"https://example.com:8443/api", "https", "example.com:8443"},
		{"grpc://[::1]:50051", "grpc", "[::1]:50051"},
		{"example.com:50051", "grpc", "example.com:50051"},
		{"example.com", "grpc", ""},
		{"example.com:50051/api", "grpc", ""},
		{"example.com", "", ""},
		{"127.0.0.1:0", "http", ""},
		{"example.com:", "http", ""},
		{"https://example.com", "http", ""},
		{"name:secret@example.com", "http", ""},
		{"example.com", "ftp", ""},
	} {
		got, err := websiteProbeAddress(tc.target, tc.protocol)
		if got != tc.want || (err == nil) != (tc.want != "") {
			t.Errorf("websiteProbeAddress(%q, %q) = %q, %v; want %q", tc.target, tc.protocol, got, err, tc.want)
		}
	}
}

func TestWebsiteBackendProbeConnectsAndReportsRefusal(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	address := listener.Addr().String()
	result, err := probeWebsiteBackend("https://"+address+"/api", "https")
	if err != nil || !result.Reachable || result.Address != address || result.Reason != "" {
		t.Fatalf("open endpoint = %+v, %v", result, err)
	}
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	result, err = probeWebsiteBackend(address, "")
	if err != nil || result.Reachable || result.Reason != "refused" {
		t.Fatalf("closed endpoint = %+v, %v", result, err)
	}
}
