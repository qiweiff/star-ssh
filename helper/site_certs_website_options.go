package main

import (
	"fmt"
	"net/netip"
	"strings"
)

type WebsiteNginxOptions struct {
	HTTP2                   bool   `json:"http2,omitempty"`
	HSTS                    bool   `json:"hsts,omitempty"`
	HSTSSubdomains          bool   `json:"hstsSubdomains,omitempty"`
	MaxBodyMiB              uint32 `json:"maxBodyMiB,omitempty"`
	ProxyReadTimeoutSeconds uint32 `json:"proxyReadTimeoutSeconds,omitempty"`
	WebSocket               bool   `json:"websocket,omitempty"`
	DisableProxyBuffering   bool   `json:"disableProxyBuffering,omitempty"`
	TrustForwardedProto     bool   `json:"trustForwardedProto,omitempty"`
	TrustedProxies          string `json:"trustedProxies,omitempty"`
}

func (options WebsiteNginxOptions) applicable(https, proxy bool) WebsiteNginxOptions {
	if !https {
		options.HTTP2 = false
		options.HSTS = false
	}
	if !options.HSTS {
		options.HSTSSubdomains = false
	}
	if !proxy {
		options.ProxyReadTimeoutSeconds = 0
		options.WebSocket = false
		options.DisableProxyBuffering = false
		options.TrustForwardedProto = false
	}
	if !options.TrustForwardedProto {
		options.TrustedProxies = ""
	}
	return options
}

func (options WebsiteNginxOptions) validate() error {
	if options.MaxBodyMiB > 1048576 {
		return fmt.Errorf("请求体大小上限不能超过 1048576 MiB")
	}
	if options.ProxyReadTimeoutSeconds > 86400 {
		return fmt.Errorf("后端读取超时不能超过 86400 秒")
	}
	if options.TrustForwardedProto {
		_, err := websiteTrustedProxies(options.TrustedProxies)
		return err
	}
	return nil
}

func websiteTrustedProxies(value string) ([]string, error) {
	var peers []string
	seen := make(map[string]bool)
	for _, item := range splitCSV(value) {
		var peer string
		if addr, err := netip.ParseAddr(item); err == nil && addr.Zone() == "" {
			peer = addr.Unmap().String()
		} else if prefix, err := netip.ParsePrefix(item); err == nil {
			peer = prefix.Masked().String()
		} else {
			return nil, fmt.Errorf("可信代理地址无效：%q。请输入 IP 地址或 CIDR", item)
		}
		if !seen[peer] {
			peers = append(peers, peer)
			seen[peer] = true
		}
	}
	if len(peers) == 0 {
		return nil, fmt.Errorf("请填写至少一个可信代理的 IP 地址或 CIDR")
	}
	return peers, nil
}

// The variables share nginx's http context and must fit in its default hash bucket.
func websiteNginxVariables(name string) string {
	return "$starssh_" + configHash(name)[:24]
}

func (options WebsiteNginxOptions) renderHTTPContext(builder *strings.Builder, vars string) {
	if options.WebSocket {
		fmt.Fprintf(builder, "map $http_upgrade %[1]s_connection {\n    default upgrade;\n    '' '';\n}\n\n", vars)
	}
	if !options.TrustForwardedProto {
		return
	}
	peers, _ := websiteTrustedProxies(options.TrustedProxies)
	// Match the socket peer even if a global real-IP rule rewrites $remote_addr.
	fmt.Fprintf(builder, "geo $realip_remote_addr %s_trusted {\n    default 0;\n", vars)
	for _, peer := range peers {
		fmt.Fprintf(builder, "    %s 1;\n", peer)
	}
	fmt.Fprintf(builder, `}

map "%[1]s_trusted:$http_x_forwarded_proto" %[1]s_proto {
    default $scheme;
    "1:http" http;
    "1:https" https;
}

`, vars)
}

func (options WebsiteNginxOptions) forwardedProto(vars string) string {
	if options.TrustForwardedProto {
		return vars + "_proto"
	}
	return "$scheme"
}

func (options WebsiteNginxOptions) renderRequestBodyLimit() string {
	if options.MaxBodyMiB != 0 {
		return fmt.Sprintf("\n    client_max_body_size %dm;", options.MaxBodyMiB)
	}
	return ""
}

func (options WebsiteNginxOptions) renderHTTPSServerDirectives(proxy, grpc bool) string {
	var builder strings.Builder
	builder.WriteString(options.renderRequestBodyLimit())
	if options.HTTP2 || grpc {
		builder.WriteString("\n    http2 on;")
	}
	if options.HSTS {
		policy := "max-age=15552000"
		if options.HSTSSubdomains {
			policy += "; includeSubDomains"
		}
		fmt.Fprintf(&builder, "\n    add_header Strict-Transport-Security \"%s\" always;", policy)
		if grpc {
			builder.WriteString("\n    grpc_hide_header Strict-Transport-Security;")
		} else if proxy {
			builder.WriteString("\n    proxy_hide_header Strict-Transport-Security;")
		}
	}
	return builder.String()
}

func (options WebsiteNginxOptions) renderProxyDirectives(vars string) string {
	var builder strings.Builder
	if options.ProxyReadTimeoutSeconds != 0 {
		fmt.Fprintf(&builder, "\n        proxy_read_timeout %ds;", options.ProxyReadTimeoutSeconds)
	}
	if options.WebSocket {
		fmt.Fprintf(&builder, "\n        proxy_http_version 1.1;\n        proxy_set_header Upgrade $http_upgrade;\n        proxy_set_header Connection %s_connection;", vars)
	}
	if options.DisableProxyBuffering {
		builder.WriteString("\n        proxy_buffering off;")
	}
	return builder.String()
}
