package main

import (
	_ "embed"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

const remotePointerFile = "/var/lib/star-ssh/_data_location.json"
const remoteHelperPath = "/var/lib/star-ssh/star-ssh-helper"
const defaultRemoteDataDir = "/var/lib/star-ssh"

// The desktop embeds the same layout to recognize and migrate helper data.
//
//go:embed data-layout.json
var dataLayoutJSON []byte

type helperDataLayout struct {
	Persistent struct{ ACME, Certs, Nginx, Websites, Programs, Apps, Clusters string }
	Runtime    struct{ NginxConfigLock, CloudflareOriginLock string }
}

var dataLayout = loadDataLayout()

func loadDataLayout() helperDataLayout {
	var layout helperDataLayout
	if err := json.Unmarshal(dataLayoutJSON, &layout); err != nil {
		panic(err)
	}
	return layout
}

var remoteDataDir = configuredRemoteDataDir

func configuredRemoteDataDir() string {
	data, err := os.ReadFile(remotePointerFile)
	if err != nil {
		return defaultRemoteDataDir
	}
	var parsed struct{ Path string }
	if json.Unmarshal(data, &parsed) != nil {
		return defaultRemoteDataDir
	}
	path := strings.TrimSpace(parsed.Path)
	if !filepath.IsAbs(path) {
		return defaultRemoteDataDir
	}
	info, err := os.Stat(path)
	if err != nil || !info.IsDir() {
		return defaultRemoteDataDir
	}
	return path
}
