package main

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"path/filepath"
	"strings"
)

var frpAdapter = storeAdapter{
	extract: extractFrp,
	service: func(dir, role string) storeService {
		svc := storeService{
			id: role, unit: frpService(dir, role), config: frpConfigPath(dir, role),
			validate: func(data []byte) error { return validateFrpJSON(role, data) },
			check: func(bin, config, version string) (storeAttachments, error) {
				return nil, checkFrp(bin, role, config, version)
			},
		}
		if role == "frps" {
			svc.initial = initialFrpServer
		}
		return svc
	},
}

func initialFrpServer() ([]byte, error) {
	token := make([]byte, 24)
	if _, err := rand.Read(token); err != nil {
		return nil, err
	}
	return []byte(`{"bindPort":7000,"auth":{"method":"token","token":"` + hex.EncodeToString(token) + `"}}`), nil
}

func frpConfigPath(dir, role string) string { return filepath.Join(dir, role+".json") }

func frpService(dir, role string) managedService {
	name := "star-ssh-" + role
	props := storeProperties(name, filepath.Join(dir, "active"), frpConfigPath(dir, role))
	if role == "frps" {
		// Allow the HTTP(S) entry ports on hosts with privileged ports below 1024.
		props = append(props, "CapabilityBoundingSet=CAP_NET_BIND_SERVICE", "AmbientCapabilities=CAP_NET_BIND_SERVICE")
	}
	unit := "[Unit]\nDescription=StarSSH managed " + role + "\nWants=network-online.target\nAfter=network-online.target\n\n[Service]\nType=exec\n" + strings.Join(props, "\n") +
		"\nExecStart=/run/" + name + "/app/" + role + " -c /run/" + name + "/config.json\n\n[Install]\nWantedBy=multi-user.target\n"
	return managedService{name: name, customUnit: unit}
}

// Native validation runs without network access or root privileges. Neither
// the arguments nor validation errors contain the authentication token.
func checkFrp(bin, role, config, version string) error {
	if config != "" {
		if _, err := readFrpFile(config, role); err != nil {
			return err
		}
	}
	run := "star-ssh-" + role + "-check"
	args := []string{"--wait", "--quiet", "--collect", "--pipe", "--property=PrivateNetwork=yes"}
	for _, p := range storeProperties(run, bin, config) {
		args = append(args, "--property="+p)
	}
	args = append(args, "/usr/bin/env", "/run/"+run+"/app/"+role)
	result, err := serviceCommand("systemd-run", append(args, "-v")...)
	if err != nil || result != version {
		return storeValidationError(result, err, fmt.Errorf("%s 版本校验失败，请检查 systemd 隔离环境和安装包", role))
	}
	if config != "" {
		if result, err = serviceCommand("systemd-run", append(args, "verify", "-c", "/run/"+run+"/config.json")...); err != nil {
			return storeValidationError(result, err, fmt.Errorf("%s 配置未通过原生校验，请检查端口、地址与隧道设置", role))
		}
	}
	return nil
}
