package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var storeUpload = regexp.MustCompile(`^upload-[a-f0-9]{32}$`)

func validStoreUpload(name, archive string) bool {
	prefix, ok := strings.CutSuffix(name, "."+archive)
	return ok && archive != "" && storeUpload.MatchString(prefix)
}

// Check every service against the staged release before switching the package.
// The active link is the recoverable installation record for all its units.
func (a storeAdapter) install(spec storeSpec, st storeStatus, services []storeService, current, file, version, digest string) error {
	if !validStoreUpload(file, spec.Archive) || !storeRelease.MatchString("release-"+version+"-0") {
		return errors.New("无效的安装包或版本")
	}
	path := filepath.Join(st.Dir, file)
	defer os.Remove(path)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Size() > maxStoreFile {
		return errors.New("无效的上传文件")
	}
	data, err := os.ReadFile(path)
	if err != nil || nginxDigest(data) != digest {
		return errors.New("安装包传输校验失败")
	}
	stage, err := os.MkdirTemp(st.Dir, "release-"+version+"-")
	if err != nil {
		return err
	}
	active := filepath.Join(st.Dir, "active")
	defer func() {
		if target, e := currentStoreRelease(active); e == nil && target != filepath.Base(stage) {
			_ = os.RemoveAll(stage)
		}
	}()
	if err = a.extract(data, stage, version, st.Arch); err != nil {
		return err
	}

	var generated []initialConfig
	before := map[string]string{}
	for _, svc := range services {
		snapshot, e := svc.snapshot(st)
		if e != nil {
			return e
		}
		before[svc.id] = snapshot.Revision
		config := ""
		if st.Services[svc.id].Configured {
			config = svc.config
		} else if svc.initial != nil {
			initial, e := svc.initial()
			if e != nil {
				return e
			}
			config, e = stageStoreConfig(st.Dir, initial)
			if e != nil {
				return e
			}
			defer os.Remove(config)
			generated = append(generated, initialConfig{config, svc.config, initial})
		}
		files, e := svc.check(stage, config, version)
		if e != nil {
			return e
		}
		// All attachments go into the unpublished release, discarded on failure.
		if _, e = files.deploy(); e != nil {
			return e
		}
	}
	for _, svc := range services {
		if err = svc.unchanged(active, current, st.Services[svc.id].State); err != nil {
			return err
		}
		if now, e := svc.snapshot(st); e != nil || now.Revision != before[svc.id] {
			return errStoreChanged
		}
	}
	for _, cfg := range generated {
		if err = os.Link(cfg.staged, cfg.dest); err != nil {
			return err
		}
		defer cfg.cleanup(active, filepath.Base(stage))
	}
	if err = switchStoreRelease(st.Dir, filepath.Base(stage)); err != nil {
		return err
	}
	for _, svc := range services {
		if err = hostServices.prepare(svc.unit); err != nil {
			if current != "" {
				return errors.Join(err, switchStoreRelease(st.Dir, current))
			}
			return errors.Join(err, undoStoreInstall(services, active))
		}
	}
	// Live upgrades are opt-in for single-service packages only.
	if st.State == "running" {
		svc := services[0].unit
		if err = restartStoreService(svc); err != nil {
			if e := switchStoreRelease(st.Dir, current); e != nil {
				return errors.Join(err, e)
			}
			if e := restartStoreService(svc); e != nil {
				return fmt.Errorf("升级失败，旧版本已恢复但重启失败: %w", e)
			}
			return fmt.Errorf("升级失败，已恢复旧版本: %w", err)
		}
	}
	if current != "" {
		return os.RemoveAll(filepath.Join(st.Dir, current))
	}
	return nil
}

type initialConfig struct {
	staged, dest string
	data         []byte
}

// If publishing a release failed, remove only the unmodified file we linked.
// A retained or manually replaced configuration always belongs to the user.
func (cfg initialConfig) cleanup(active, release string) {
	if target, err := currentStoreRelease(active); err != nil || target == release {
		return
	}
	src, err := os.Lstat(cfg.staged)
	dest, e := os.Lstat(cfg.dest)
	if err != nil || e != nil || !os.SameFile(src, dest) {
		return
	}
	if data, err := readConfigData(cfg.dest); err == nil && bytes.Equal(data, cfg.data) {
		_ = os.Remove(cfg.dest)
	}
}

// Only remove our own unit files. Leave the active record for a retry if
// cleanup cannot complete.
func undoStoreInstall(services []storeService, active string) error {
	for _, svc := range services {
		path := hostServices.path(svc.unit)
		data, _, err := readRegularFile(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if string(data) != svc.unit.customUnit {
			return errStoreChanged
		}
		if err = os.Remove(path); err != nil {
			return err
		}
	}
	if _, err := serviceCommand("systemctl", "daemon-reload"); err != nil {
		return err
	}
	return os.Remove(active)
}
