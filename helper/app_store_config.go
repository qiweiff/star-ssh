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

func readStoreConfig(st storeStatus) (configSnapshot, error) {
	var data []byte
	if st.Configured {
		path := filepath.Join(st.Dir, "config.json")
		info, err := os.Lstat(path)
		if err != nil || info.Size() > maxXrayConfig {
			return configSnapshot{}, errors.New("配置不可读或超过 512 KiB")
		}
		data, _, err = readRegularFile(path)
		if err != nil {
			return configSnapshot{}, err
		}
	}
	return configSnapshot{string(data), fmt.Sprintf("%s@%s@%t@%x", st.Version, st.State, st.Configured, sha256.Sum256(data)), st.State}, nil
}

// Called under the application lock. Validation never stops the running
// service. Only an explicitly confirmed apply can replace its configuration.
func xrayConfig(st storeStatus, args []string, input io.Reader, check func(string, string, string) (map[string][]byte, error), restart func() error) (any, error) {
	old, err := readStoreConfig(st)
	if err != nil || args[0] == "read" {
		return old, err
	}
	changed := errors.New("服务器配置、版本或运行状态已改变。请保留草稿并重新读取后再应用")
	if len(args) != 2 || args[1] != old.Revision {
		return nil, changed
	}
	data, err := io.ReadAll(io.LimitReader(input, maxXrayConfig+1))
	if err != nil || len(data) > maxXrayConfig || !json.Valid(data) || !bytes.HasPrefix(bytes.TrimSpace(data), []byte("{")) {
		return nil, errors.New("请提供不超过 512 KiB 的 JSON 对象")
	}
	staged, err := stageFile(st.Dir, data)
	if err != nil {
		return nil, err
	}
	defer os.Remove(staged)
	if err = os.Chmod(staged, 0644); err != nil {
		return nil, err
	}
	active := filepath.Join(st.Dir, "active")
	apply := args[0] == "apply"
	files, err := check(active, staged, st.Version)
	if err != nil {
		return nil, err
	}
	if !apply {
		return map[string]bool{"ok": true}, nil
	}
	config := filepath.Join(st.Dir, "config.json")
	// Catch manual edits made outside the helper while validation was running.
	if st.Configured {
		if now, e := readStoreConfig(st); e != nil || now.Revision != old.Revision {
			return nil, changed
		}
	} else if _, e := os.Lstat(config); !errors.Is(e, os.ErrNotExist) {
		return nil, changed
	}
	if st.State == "running" && !st.Configured {
		return nil, errors.New("运行中缺少原配置，请先停止服务")
	}
	restore, err := replaceXrayTLS(active, files)
	if err != nil {
		return nil, err
	}
	if err = os.Rename(staged, config); err != nil {
		return nil, errors.Join(err, restore())
	}
	if st.State == "running" {
		if err = restart(); err != nil {
			if e := errors.Join(writeAtomicFile(config, []byte(old.Text), 0644), restore()); e != nil {
				return nil, fmt.Errorf("重启失败，恢复原配置失败: %w", e)
			}
			if e := restart(); e != nil {
				return nil, fmt.Errorf("已恢复原配置，但重新启动失败，请检查日志: %w", e)
			}
			return nil, errors.New("新配置启动失败，已恢复原配置并重新启动")
		}
	}
	st.Configured = true
	return readStoreConfig(st)
}
