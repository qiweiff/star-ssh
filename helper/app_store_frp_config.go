package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net"

	"reflect"
	"strings"
	"unicode"
)

var errFrpFormat = errors.New("frp 配置含有不支持的字段或格式，请核对原文件。原配置未修改")

type frpAuth struct {
	Method string `json:"method"`
	Token  string `json:"token"`
}
type frpPortRange struct {
	Single uint16 `json:"single,omitempty"`
	Start  uint16 `json:"start,omitempty"`
	End    uint16 `json:"end,omitempty"`
}
type frpServer struct {
	Auth     frpAuth        `json:"auth"`
	BindPort uint16         `json:"bindPort"`
	HTTP     uint16         `json:"vhostHTTPPort,omitempty"`
	HTTPS    uint16         `json:"vhostHTTPSPort,omitempty"`
	Allow    []frpPortRange `json:"allowPorts,omitempty"`
}
type frpClient struct {
	Auth       frpAuth    `json:"auth"`
	ServerAddr string     `json:"serverAddr"`
	ServerPort uint16     `json:"serverPort"`
	Proxies    []frpProxy `json:"proxies"`
}
type frpProxy struct {
	Name       string   `json:"name"`
	Type       string   `json:"type"`
	LocalIP    string   `json:"localIP"`
	LocalPort  uint16   `json:"localPort"`
	Enabled    bool     `json:"enabled"`
	RemotePort uint16   `json:"remotePort,omitempty"`
	Domains    []string `json:"customDomains,omitempty"`
}

func frpHost(value string) bool {
	if net.ParseIP(value) != nil {
		return true
	}
	return len(value) > 0 && len(value) <= 253 && !strings.ContainsAny(value, ":/\\@?#[]") && strings.IndexFunc(value, unicode.IsSpace) == -1
}

func (c frpClient) validate() error {
	if !frpHost(c.ServerAddr) || c.ServerPort == 0 || c.Proxies == nil {
		return errors.New("请检查服务端地址、通信端口及隧道列表")
	}
	names := map[string]bool{}
	for _, p := range c.Proxies {
		if strings.TrimSpace(p.Name) == "" || names[p.Name] {
			return errors.New("隧道名称不能为空或重复")
		}
		names[p.Name] = true
		if !frpHost(p.LocalIP) || p.LocalPort == 0 {
			return errors.New("请检查隧道本地地址和端口")
		}
		switch p.Type {
		case "tcp", "udp":
			if p.RemotePort == 0 || len(p.Domains) > 0 {
				return errors.New("TCP 和 UDP 隧道需要指定远端端口")
			}
		case "http", "https":
			if p.RemotePort != 0 || len(p.Domains) != 1 || !frpHost(p.Domains[0]) {
				return errors.New("HTTP 和 HTTPS 隧道需要指定一个域名")
			}
		default:
			return errors.New("不支持该隧道协议")
		}
	}
	return nil
}

// Only accept the exact JSON subset managed by the forms. In particular,
// do not evaluate frp templates, include other files, or load plugins.
func validateFrpJSON(role string, data []byte) error {
	var auth frpAuth
	var config any
	if role == "frps" {
		var s frpServer
		if json.Unmarshal(data, &s) != nil {
			return errFrpFormat
		}
		if s.BindPort == 0 || s.BindPort == s.HTTP || s.BindPort == s.HTTPS || (s.HTTP != 0 && s.HTTP == s.HTTPS) {
			return errors.New("请检查通信端口及 HTTP、HTTPS 入口端口，端口不能重复")
		}
		for _, p := range s.Allow {
			if (p.Single == 0 && (p.Start == 0 || p.Start > p.End)) || (p.Single != 0 && (p.Start != 0 || p.End != 0)) {
				return errors.New("允许的端口范围无效")
			}
		}
		auth, config = s.Auth, s
	} else if role == "frpc" {
		var c frpClient
		if json.Unmarshal(data, &c) != nil {
			return errFrpFormat
		}
		if err := c.validate(); err != nil {
			return err
		}
		auth, config = c.Auth, c
	} else {
		return errFrpFormat
	}
	if auth.Method != "token" || strings.TrimSpace(auth.Token) == "" {
		return errors.New("请填写认证 Token")
	}
	canonical, err := json.Marshal(config)
	if err != nil || bytes.Contains(canonical, []byte("{{")) || bytes.Contains(data, []byte("{{")) {
		return errFrpFormat
	}
	var original, normalized any
	if json.Unmarshal(data, &original) != nil || json.Unmarshal(canonical, &normalized) != nil || !reflect.DeepEqual(original, normalized) {
		return errFrpFormat
	}
	return nil
}

func readFrpFile(path, role string) ([]byte, error) {
	if ok, err := hasStoreConfig(path); err != nil || !ok {
		return nil, errors.New("无法读取 frp 配置文件")
	}
	data, err := readConfigData(path)
	if err != nil {
		return nil, err
	}
	return data, validateFrpJSON(role, data)
}
