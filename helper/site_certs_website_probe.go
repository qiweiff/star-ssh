package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
	"syscall"
	"time"
)

type websiteProbeResult struct {
	Address    string `json:"address"`
	Reachable  bool   `json:"reachable"`
	DurationMS int64  `json:"durationMs"`
	Reason     string `json:"reason,omitempty"`
}

func probeWebsiteCommand(args []string) (websiteProbeResult, error) {
	target := flagValue(args, "--target")
	if !flagBool(args, "--docker") {
		protocol := flagValue(args, "--backend-protocol")
		if protocol == "" && flagBool(args, "--http-target") {
			protocol = "http"
		}
		return probeWebsiteBackend(target, protocol)
	}
	client := dockerWebsiteClient(dockerWebsiteSocket)
	defer client.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	return probeDockerWebsiteBackend(ctx, client, target, flagValue(args, "--docker-network"))
}

func websiteProbeAddress(target, protocol string) (string, error) {
	if protocol == "" {
		return normalizeUpstreamServer(strings.TrimSpace(target))
	}
	_, address, err := parseWebsiteDirectTarget(target, protocol)
	if err == nil && address == "" {
		return "", errors.New("Unix 套接字没有可探测的 TCP 端口")
	}
	return address, err
}

func probeWebsiteBackend(target, protocol string) (websiteProbeResult, error) {
	address, err := websiteProbeAddress(target, protocol)
	if err != nil {
		return websiteProbeResult{}, err
	}
	return probeWebsiteAddress(context.Background(), address, 3*time.Second), nil
}

func probeDockerWebsiteBackend(ctx context.Context, client *http.Client, target, network string) (websiteProbeResult, error) {
	_, _, address, err := resolveDockerWebsite(ctx, client, target, strings.TrimSpace(network))
	if err != nil {
		return websiteProbeResult{}, err
	}
	return probeWebsiteAddress(ctx, address, 3*time.Second), nil
}

func probeWebsiteAddress(ctx context.Context, address string, timeout time.Duration) websiteProbeResult {
	startedAt := time.Now()
	dialer := net.Dialer{Timeout: timeout}
	conn, err := dialer.DialContext(ctx, "tcp", address)
	result := websiteProbeResult{Address: address, DurationMS: time.Since(startedAt).Milliseconds(), Reachable: err == nil}
	if err == nil {
		_ = conn.Close()
		return result
	}
	var netError net.Error
	var dnsError *net.DNSError
	switch {
	case errors.As(err, &netError) && netError.Timeout():
		result.Reason = "timeout"
	case errors.Is(err, syscall.ECONNREFUSED):
		result.Reason = "refused"
	case errors.As(err, &dnsError):
		result.Reason = "dns"
	case errors.Is(err, syscall.ENETUNREACH) || errors.Is(err, syscall.EHOSTUNREACH):
		result.Reason = "unreachable"
	default:
		result.Reason = "network"
	}
	return result
}
