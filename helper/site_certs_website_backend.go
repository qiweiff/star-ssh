package main

import (
	"fmt"
	"net"
	"net/url"
	"strings"
	"unicode"
)

func validWebsiteBackendProtocol(protocol string) bool {
	return protocol == "http" || protocol == "https" || protocol == "grpc"
}

func parseWebsiteDirectTarget(raw, protocol string) (target, address string, err error) {
	if !validWebsiteBackendProtocol(protocol) {
		return "", "", fmt.Errorf("不支持的后端代理协议 %q", protocol)
	}

	target = strings.TrimPrefix(strings.TrimSpace(raw), protocol+"://")
	invalidAddress := fmt.Errorf("请输入有效的 %s 后端地址", strings.ToUpper(protocol))
	if strings.Contains(target, "#") || strings.ContainsFunc(target, unicode.IsSpace) {
		return "", "", invalidAddress
	}
	if protocol != "grpc" && strings.HasPrefix(target, "unix:/") {
		return target, "", nil
	}
	value, err := url.Parse(protocol + "://" + target)
	if err != nil || value.Hostname() == "" || value.User != nil || strings.HasSuffix(value.Host, ":") ||
		strings.Contains(value.Host, "%") {
		return "", "", invalidAddress
	}
	port := value.Port()
	if protocol == "grpc" && (port == "" || value.Path != "" || value.RawQuery != "" || value.ForceQuery) {
		return "", "", fmt.Errorf("gRPC 后端地址只需填写主机和端口，例如 127.0.0.1:50051")
	}
	if port == "" {
		port = "80"
		if protocol == "https" {
			port = "443"
		}
	}
	address, err = normalizeUpstreamServer(net.JoinHostPort(value.Hostname(), port))
	if err != nil {
		return "", "", err
	}
	return target, address, nil
}

func renderWebsiteBackend(record WebsiteRecord) string {
	protocol := "http"
	if record.BackendProtocol == "https" || record.BackendProtocol == "grpc" {
		protocol = record.BackendProtocol
	}
	target := strings.TrimPrefix(record.Target, protocol+"://")
	if record.usesDockerBackend() {
		target = dockerWebsiteUpstream(record.Name)
	}
	endpoint := protocol + "://" + target
	if strings.ContainsAny(endpoint, " \t\n\r;{}\x22'\\#") {
		endpoint = nginxQuote(endpoint)
	}

	options := record.nginxOptions()
	vars := websiteNginxVariables(record.Name)
	directive := "proxy"
	var extra string
	if protocol == "grpc" {
		directive = "grpc"
		if options.ProxyReadTimeoutSeconds != 0 {
			extra = fmt.Sprintf("\n        grpc_read_timeout %ds;", options.ProxyReadTimeoutSeconds)
		}
	} else {
		extra = options.renderProxyDirectives(vars)
		if protocol == "https" {
			extra += "\n        proxy_ssl_server_name on;"
			if record.usesDockerBackend() {
				if name, _, err := parseDockerWebsiteTarget(record.Target); err == nil {
					extra += fmt.Sprintf("\n        proxy_ssl_name %s;", name)
				}
			}
		}
	}

	return fmt.Sprintf(`        %[1]s_pass %[2]s;
        %[1]s_set_header Host $host;
        %[1]s_set_header X-Real-IP $remote_addr;
        %[1]s_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        %[1]s_set_header X-Forwarded-Proto %[3]s;%[4]s`, directive, endpoint, options.forwardedProto(vars), extra)
}
