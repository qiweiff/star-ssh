package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func validateCertificateDeployment(settings *certificateSettings, checkTargets bool) error {
	if len(settings.Directories) > 16 || len(settings.Script) > 16384 || strings.ContainsRune(settings.Script, 0) {
		return errors.New("最多可推送至 16 个目录，脚本不能超过 16 KB")
	}
	seen := map[string]bool{}
	for i, dir := range settings.Directories {
		dir = filepath.Clean(strings.TrimSpace(dir))
		if !filepath.IsAbs(dir) || dir == "/" || seen[dir] {
			return errors.New("请填写不同的远端绝对目录，不能使用根目录")
		}
		seen[dir] = true
		settings.Directories[i] = dir
		// Only preflight optional destinations on an interactive application.
		// A removed mount must not prevent cron from renewing the primary cert.
		if checkTargets {
			if err := checkPushDirectory(dir); err != nil {
				return err
			}
		}
	}
	return nil
}

func checkPushDirectory(dir string) error {
	real, err := filepath.EvalSymlinks(dir)
	st, statErr := os.Stat(dir)
	if err != nil || statErr != nil || !st.IsDir() || real != dir {
		return fmt.Errorf("请使用已存在且不含符号链接的远端目录：%s", dir)
	}
	for _, name := range []string{"fullchain.pem", "privkey.pem"} {
		info, err := os.Lstat(filepath.Join(dir, name))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !info.Mode().IsRegular() {
			return fmt.Errorf("%s 下的 %s 不是普通文件", dir, name)
		}
	}
	return nil
}

// Issuance is already committed here. A failed copy or hook is reported as a
// deployment warning, never as a reason to request another certificate.
func finishCertificateDeployment(record *CertRecord) {
	if record.Settings == nil {
		return
	}
	if err := deployCertificateCopies(*record); err != nil {
		record.DeployError = strings.TrimPrefix(record.DeployError+"；"+err.Error(), "；")
		writeACMEProgress("save", "证书已签发，部署未完成", record.DeployError)
		if err := writeCertRecord(*record); err != nil {
			record.DeployError += "；部署结果未能保存"
		}
	}
}

func deployCertificateCopies(record CertRecord) error {
	s := record.Settings
	if len(s.Directories) > 0 {
		cert, _, err := readRegularFile(record.CertPath)
		if err != nil {
			return err
		}
		key, _, err := readRegularFile(record.KeyPath)
		if err != nil {
			return err
		}
		files := []certificateFile{{"fullchain.pem", cert}, {"privkey.pem", key}}
		for _, dir := range s.Directories {
			if err := checkPushDirectory(dir); err != nil {
				return err
			}
			if err := replaceCertificateFiles(dir, files, nil); err != nil {
				return fmt.Errorf("推送到 %s 失败：%w", dir, err)
			}
		}
	}
	if strings.TrimSpace(s.Script) == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-eu")
	cmd.Dir = record.CertDir
	cmd.Stdin = strings.NewReader(s.Script)
	cmd.Env = append(os.Environ(), "STARSSH_CERT_PATH="+record.CertPath, "STARSSH_KEY_PATH="+record.KeyPath, "STARSSH_CERT_NAME="+record.Name)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return errors.New("签发后脚本运行超过 60 秒，已停止")
		}
		return fmt.Errorf("签发后脚本执行失败：%w", err)
	}
	return nil
}
