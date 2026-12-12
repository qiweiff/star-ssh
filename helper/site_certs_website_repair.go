package main

import (
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

func repairWebsiteCertificate(names []string, missingPath, certDir, certPath, keyPath, expectedJSON string) (map[string]string, error) {
	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	var expected map[string]string
	if expectedJSON != "" {
		if err := json.Unmarshal([]byte(expectedJSON), &expected); err != nil {
			return nil, err
		}
	}
	for _, name := range names {
		if revision, ok := expected[name]; ok {
			if name != sanitizeSiteCertsName(name) {
				return nil, errors.New("无效的网站标识")
			}
			if _, err := readWebsiteForUpdate(websiteRecordPath(name), revision); err != nil {
				return nil, err
			}
		}
	}
	if err := repairWebsiteCertificateLocked(paths, names, missingPath, certDir, certPath, keyPath); err != nil {
		return nil, err
	}
	revisions := make(map[string]string, len(names))
	for _, name := range names {
		record, err := readWebsiteRecord(name)
		if err != nil {
			return nil, err
		}
		revisions[name] = record.Revision
	}
	return revisions, nil
}

func repairWebsiteCertificateLocked(paths nginxPaths, names []string, missingPath, certDir, certPath, keyPath string) (result error) {
	if !filepath.IsAbs(missingPath) || len(names) == 0 {
		return errors.New("请选择引用缺失证书文件的网站")
	}
	missingPath = filepath.Clean(missingPath)
	if _, err := os.Stat(missingPath); err == nil {
		return errors.New("缺失的文件已恢复，请直接重试保存")
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("无法检查缺失的证书文件 %s：%w", missingPath, err)
	}
	if err := validateCertPaths(certPath, keyPath); err != nil {
		return fmt.Errorf("当前所选证书或私钥不可用：%w", err)
	}
	cert, err := parseCertificatePath(certPath)
	if err != nil {
		return fmt.Errorf("无法读取当前所选证书：%w", err)
	}
	var changes []websiteFileChange
	seen := make(map[string]bool)
	for _, name := range names {
		if name != sanitizeSiteCertsName(name) || seen[name] {
			return fmt.Errorf("无效或重复的网站标识 %q", name)
		}
		seen[name] = true
		files, err := planWebsiteCertificateRepair(paths, name, missingPath, certDir, certPath, keyPath, cert)
		if err != nil {
			return fmt.Errorf("无法为网站 %s 换绑证书：%w", name, err)
		}
		changes = append(changes, files...)
	}

	written := 0
	defer func() {
		if result != nil {
			for i := written - 1; i >= 0; i-- {
				change := changes[i]
				if err := change.write(change.before); err != nil {
					result = errors.Join(result, fmt.Errorf("恢复 %s 失败：%w", change.path, err))
				}
			}
		}
	}()
	for _, change := range changes {
		if err := change.write(change.after); err != nil {
			return fmt.Errorf("无法更新 %s：%w", change.path, err)
		}
		written++
	}
	if err := testNginxConfig(paths); err != nil {
		return err
	}
	if _, running := readRunningNginxPID(paths.pid); running {
		return signalNginx(paths, "reload")
	}
	return nil
}

func planWebsiteCertificateRepair(paths nginxPaths, name, missingPath, certDir, certPath, keyPath string, cert *x509.Certificate) ([]websiteFileChange, error) {
	statePath := filepath.Join(filepath.Dir(paths.root), dataLayout.Persistent.Websites, name+".json")
	state, err := readWebsiteFile(statePath)
	if err != nil {
		return nil, err
	}
	var record WebsiteRecord
	if err := json.Unmarshal(state.before, &record); err != nil {
		return nil, err
	}
	record.normalize()
	if record.Name != name || !record.HTTPSEnabled || (filepath.Clean(record.CertPath) != missingPath && filepath.Clean(record.KeyPath) != missingPath) {
		return nil, errors.New("站点记录已变化，请刷新网站列表后重试")
	}
	config, err := readWebsiteFile(filepath.Join(paths.confD, name+".conf"))
	if err != nil {
		return nil, err
	}
	current := string(config.before)
	var tlsPaths []nginxPathDirective
	for _, directive := range nginxCertificatePathDirectives(current) {
		if directive.name == "ssl_certificate" || directive.name == "ssl_certificate_key" {
			tlsPaths = append(tlsPaths, directive)
		}
	}
	if len(tlsPaths) != 2 || tlsPaths[0].name == tlsPaths[1].name {
		return nil, errors.New("站点配置需要手动修改，无法确定要换绑的证书和私钥")
	}
	for _, directive := range tlsPaths {
		original := record.CertPath
		if directive.name == "ssl_certificate_key" {
			original = record.KeyPath
		}
		path := directive.path
		if !filepath.IsAbs(path) {
			path = filepath.Join(filepath.Dir(paths.conf), path)
		}
		if filepath.Clean(path) != filepath.Clean(original) {
			return nil, errors.New("Nginx 配置中的证书路径与站点记录不一致，请手动修正")
		}
	}
	if err := checkWebsiteRepairHostnames(current, tlsPaths, cert); err != nil {
		return nil, err
	}
	updated := current
	for i := len(tlsPaths) - 1; i >= 0; i-- {
		directive := tlsPaths[i]
		replacement := certPath
		if directive.name == "ssl_certificate_key" {
			replacement = keyPath
		}
		updated = updated[:directive.start] + nginxQuote(replacement) + updated[directive.end:]
	}
	config.after = []byte(updated)
	if record.ConfigHash == configHash(current) {
		record.ConfigHash = configHash(updated)
	}
	record.ConfigPath = config.path
	record.CertDir, record.CertPath, record.KeyPath = certDir, certPath, keyPath
	record.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	state.after, err = json.MarshalIndent(record, "", "  ")
	if err != nil {
		return nil, err
	}
	return []websiteFileChange{config, state}, nil
}

func checkWebsiteRepairHostnames(config string, tlsPaths []nginxPathDirective, cert *x509.Certificate) error {
	for _, block := range findServerBlockRanges(config) {
		if block.start > tlsPaths[0].start || block.end < tlsPaths[1].end {
			continue
		}
		names := parseNginxServerNames(config[block.start:block.end])
		if len(names) == 0 {
			break
		}
		for _, name := range names {
			if strings.HasPrefix(name, "*.") && slices.ContainsFunc(cert.DNSNames, func(dns string) bool { return strings.EqualFold(dns, name) }) {
				continue
			}
			if err := cert.VerifyHostname(name); err != nil {
				return fmt.Errorf("当前所选证书不覆盖域名 %s", name)
			}
		}
		return nil
	}
	return errors.New("无法确认该 HTTPS 入口的域名，请手动更换证书")
}
