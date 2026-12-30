package main

import (
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
)

// Compiled into the desktop and the helper. A signed catalog may select a
// built-in adapter, never a command, path, unit or service ID.
//
//go:embed store-apps.json
var storeManifest []byte

type storeSpec struct {
	Adapter     string
	Archive     string
	Services    []string
	LiveUpgrade bool
}

var storeSpecs = func() map[string]storeSpec {
	var specs map[string]storeSpec
	if err := json.Unmarshal(storeManifest, &specs); err != nil {
		panic(err)
	}
	return specs
}()

var storeAdapters = map[string]storeAdapter{
	"xray-core": xrayAdapter,
	"frp":       frpAdapter,
}

type storeStatus struct {
	Arch     string                        `json:"arch"`
	Dir      string                        `json:"dir"`
	Version  string                        `json:"version"`
	State    string                        `json:"state"`
	Services map[string]storeServiceStatus `json:"services"`
	Blocked  string                        `json:"blocked,omitempty"`
	External bool                          `json:"external"`
}

type storeServiceStatus struct {
	State      string `json:"state"`
	Configured bool   `json:"configured"`
	Boot       bool   `json:"boot"`
}

var toolID = regexp.MustCompile(`^tool-[a-z0-9][a-z0-9-]{0,39}$`)

type storeRequest struct {
	id, service, action string
	params              []string
}

// Package commands and service commands have disjoint verbs and arities.
// Validate before touching a directory, even for tools with no services.
func parseStoreRequest(args []string) (storeRequest, error) {
	invalid := errors.New("无效的应用或服务操作")
	if len(args) < 2 {
		return storeRequest{}, invalid
	}
	req := storeRequest{id: args[0]}
	spec := storeSpecs[req.id]
	if len(spec.Services) == 0 && !toolID.MatchString(req.id) {
		return storeRequest{}, invalid
	}
	args = args[1:]
	if len(args) >= 2 && slices.Contains(spec.Services, args[0]) {
		req.service = args[0]
		args = args[1:]
	}
	req.action, req.params = args[0], args[1:]
	want := 0
	switch req.action {
	case "prepare", "install", "uninstall", "status":
		if req.service != "" {
			return storeRequest{}, invalid
		}
		if req.action == "install" {
			want = 4
		}
	case "start", "restart", "stop", "enable", "disable", "logs", "read", "validate", "apply":
		if req.service == "" {
			return storeRequest{}, invalid
		}
		if req.action == "validate" || req.action == "apply" {
			want = 1
		}
	default:
		return storeRequest{}, invalid
	}
	if len(req.params) != want {
		return storeRequest{}, invalid
	}
	return req, nil
}

func storeCommand(args []string, input io.Reader) (any, error) {
	if len(args) == 3 && args[0] == "backup" {
		return nil, scheduledDatabaseBackup(args[1], args[2])
	}
	if len(args) == 1 && args[0] == "compose" {
		return composeStoreCommand(input)
	}
	req, err := parseStoreRequest(args)
	if err != nil {
		return nil, err
	}
	id, action := req.id, req.action
	root := remoteDataDir()
	st := storeStatus{Arch: runtime.GOARCH, Dir: filepath.Join(root, dataLayout.Persistent.Apps, id), State: "stopped", Services: make(map[string]storeServiceStatus)}
	if os.Geteuid() != 0 {
		st.Blocked = "管理商店应用需要 root 权限"
		if action == "status" {
			return st, nil
		}
		return nil, errors.New(st.Blocked)
	}
	create := action == "prepare"
	base, err := managedDataDirectory(root, dataLayout.Persistent.Apps, create)
	if err == nil {
		st.Dir = filepath.Join(base, id)
		err = privateProgramDirectory(st.Dir, create)
	}
	if err != nil && !(action == "status" && errors.Is(err, os.ErrNotExist)) {
		return nil, err
	}
	if err == nil {
		info, e := os.Lstat(st.Dir)
		if e != nil || info.Mode().Perm() != 0700 {
			return nil, errors.New("应用目录必须为私有目录（0700）")
		}
		if action != "status" {
			lock, e := lockConfigFile(filepath.Join(st.Dir, ".lock"))
			if e != nil {
				return nil, e
			}
			defer lock.Close()
		}
	}

	if toolID.MatchString(id) {
		return binaryCommand(st, args[1:])
	}
	spec := storeSpecs[id]
	adapter, ok := storeAdapters[spec.Adapter]
	if !ok {
		return nil, errors.New("不支持的应用适配器")
	}
	return adapter.command(spec, st, req, input)
}
