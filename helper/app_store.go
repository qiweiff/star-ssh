package main

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
)

type storeStatus struct {
	Arch       string `json:"arch"`
	Dir        string `json:"dir"`
	Version    string `json:"version"`
	State      string `json:"state"`
	Configured bool   `json:"configured"`
	Boot       bool   `json:"boot"`
	Blocked    string `json:"blocked,omitempty"`
	External   bool   `json:"external"`
}

var toolID = regexp.MustCompile(`^tool-[a-z0-9][a-z0-9-]{0,39}$`)

// The catalog may select a built-in adapter, never a command, path or service name.
func storeCommand(args []string, input io.Reader) (any, error) {
	if len(args) < 2 {
		return nil, errors.New("缺少应用或操作")
	}
	id, action := args[0], args[1]
	if id != "xray" && !toolID.MatchString(id) {
		return nil, errors.New("不支持的应用")
	}
	want := 2
	switch action {
	case "install":
		want = 6
	case "validate", "apply":
		want = 3
	}
	if len(args) != want {
		return nil, errors.New("无效的应用商店操作")
	}
	root := remoteDataDir()
	st := storeStatus{Arch: runtime.GOARCH, Dir: filepath.Join(root, dataLayout.Persistent.Apps, id), State: "stopped"}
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
	if id == "xray" {
		return xrayCommand(st, args[1:], input)
	}
	return binaryCommand(st, args[1:])
}
