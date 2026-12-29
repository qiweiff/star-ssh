package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

type configSnapshot struct {
	Text     string `json:"text"`
	Revision string `json:"revision"`
	State    string `json:"state"`
}

func hasStoreConfig(path string) (bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Mode().Perm()&0022 != 0 {
		return false, errors.New("配置文件不安全")
	}
	return true, nil
}

func readConfigData(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxStoreConfig+1))
	if err != nil || len(data) > maxStoreConfig {
		return nil, errors.New("配置不可读或超过 512 KiB")
	}
	return data, nil
}

func (s storeService) snapshot(st storeStatus) (configSnapshot, error) {
	info := st.Services[s.id]
	exists, err := hasStoreConfig(s.config)
	if err != nil {
		return configSnapshot{}, err
	}
	if exists != info.Configured {
		return configSnapshot{}, errStoreChanged
	}
	var data []byte
	if exists {
		data, err = readConfigData(s.config)
		if err != nil {
			return configSnapshot{}, err
		}
		if s.validate != nil {
			if err = s.validate(data); err != nil {
				return configSnapshot{}, err
			}
		}
	}
	// Even two identical drafts on sibling services must not be interchangeable.
	revision := fmt.Sprintf("%s@%s@%s@%t@%x", s.id, st.Version, info.State, exists, sha256.Sum256(data))
	return configSnapshot{string(data), revision, info.State}, nil
}

// The root-only app directory encloses the staged file. The service sees
// only its selected file via a read-only mount in its private /run directory.
func stageStoreConfig(dir string, data []byte) (string, error) {
	staged, err := stageFile(dir, data)
	if err != nil {
		return "", err
	}
	if err = os.Chmod(staged, 0644); err != nil {
		os.Remove(staged)
		return "", err
	}
	return staged, nil
}

// The package lock is held. A validation may never publish files or restart
// a service. Only an apply against the exact revision can commit.
func (s storeService) configure(st storeStatus, req storeRequest, input io.Reader, guard, restart func() error) (any, error) {
	old, err := s.snapshot(st)
	if err != nil || req.action == "read" {
		return old, err
	}
	if len(req.params) != 1 || req.params[0] != old.Revision {
		return nil, errStoreChanged
	}
	info := st.Services[s.id]
	if info.State == "running" && !info.Configured {
		return nil, errors.New("运行中缺少原配置，请先停止服务")
	}
	data, err := io.ReadAll(io.LimitReader(input, maxStoreConfig+1))
	if err != nil || len(data) > maxStoreConfig || !json.Valid(data) || !bytes.HasPrefix(bytes.TrimSpace(data), []byte("{")) {
		return nil, errors.New("请提供不超过 512 KiB 的 JSON 对象")
	}
	if s.validate != nil {
		if err = s.validate(data); err != nil {
			return nil, err
		}
	}
	staged, err := stageStoreConfig(st.Dir, data)
	if err != nil {
		return nil, err
	}
	defer os.Remove(staged)
	files, err := s.check(filepath.Join(st.Dir, "active"), staged, st.Version)
	if err != nil {
		return nil, err
	}
	if req.action == "validate" {
		return map[string]bool{"ok": true}, nil
	}
	if req.action != "apply" {
		return nil, errors.New("无效的配置操作")
	}
	if err = guard(); err != nil {
		return nil, err
	}
	if now, e := s.snapshot(st); e != nil || now.Revision != old.Revision {
		return nil, errStoreChanged
	}
	restore, err := files.deploy()
	if err != nil {
		return nil, err
	}
	if info.Configured {
		err = os.Rename(staged, s.config)
	} else {
		// Do not overwrite a first configuration created outside the helper.
		err = os.Link(staged, s.config)
	}
	if err != nil {
		return nil, errors.Join(err, restore())
	}
	if info.State == "running" {
		if err = restart(); err != nil {
			if e := errors.Join(writeAtomicFile(s.config, []byte(old.Text), 0644), restore()); e != nil {
				return nil, fmt.Errorf("重启失败，恢复原配置失败: %w", e)
			}
			if e := restart(); e != nil {
				return nil, fmt.Errorf("已恢复原配置，但重新启动失败，请检查日志: %w", e)
			}
			return nil, errors.New("新配置启动失败，已恢复原配置并重新启动")
		}
	}
	info.Configured = true
	st.Services[s.id] = info
	return s.snapshot(st)
}
