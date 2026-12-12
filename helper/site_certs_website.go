package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type WebsiteRecord struct {
	Revision        string               `json:"revision,omitempty"`
	Name            string               `json:"name"`
	Domain          string               `json:"domain"`
	Domains         []string             `json:"domains,omitempty"`
	Type            string               `json:"type,omitempty"`
	Target          string               `json:"target"`
	BackendMode     string               `json:"backendMode,omitempty"`
	BackendProtocol string               `json:"backendProtocol,omitempty"`
	DockerNetwork   string               `json:"dockerNetwork,omitempty"`
	StaticRoot      string               `json:"staticRoot,omitempty"`
	Port            uint16               `json:"port"`
	HTTPEnabled     bool                 `json:"httpEnabled"`
	HTTPPort        *uint16              `json:"httpPort,omitempty"`
	HTTPSEnabled    bool                 `json:"httpsEnabled"`
	HTTPSPort       uint16               `json:"httpsPort"`
	NginxOptions    *WebsiteNginxOptions `json:"nginxOptions,omitempty"`
	CertDir         string               `json:"certDir,omitempty"`
	CertPath        string               `json:"certPath,omitempty"`
	KeyPath         string               `json:"keyPath,omitempty"`
	CertExpiresAt   *int64               `json:"certExpiresAt,omitempty"`
	ConfigPath      string               `json:"configPath"`
	ConfigHash      string               `json:"configHash,omitempty"`
	Enabled         bool                 `json:"enabled"`
	CreatedAt       string               `json:"createdAt"`
	UpdatedAt       string               `json:"updatedAt"`
}

type WebsiteListResult struct {
	Websites []WebsiteRecord `json:"websites"`
}

type WebsiteConfigResult struct {
	Revision   string `json:"revision"`
	Name       string `json:"name"`
	ConfigPath string `json:"configPath"`
	Content    string `json:"content"`
	UpdatedAt  string `json:"updatedAt"`
}

func handleSiteCertsWebsite(args []string) {
	if len(args) == 0 {
		fail(2, "usage: star-ssh-helper site-certs website <create|list|delete|config-reset|rewrite-paths|probe|docker-ports|repair-certificate|watch-docker>")
	}

	switch args[0] {
	case "create":
		record, err := createOrUpdateWebsite(args[1:])
		writeSiteCertsResult(record, err)
	case "list":
		websites, err := listWebsites()
		writeSiteCertsResult(WebsiteListResult{Websites: websites}, err)
	case "probe":
		result, err := probeWebsiteCommand(args[1:])
		writeSiteCertsResult(result, err)
	case "docker-ports":
		result, err := dockerWebsitePortsCommand(args[1:])
		writeSiteCertsResult(result, err)
	case "repair-certificate":
		names := splitCSV(flagValue(args[1:], "--websites"))
		revisions, err := repairWebsiteCertificate(names, flagValue(args, "--missing-path"), flagValue(args, "--cert-dir"), flagValue(args, "--cert-path"), flagValue(args, "--key-path"), flagValue(args, "--expected-revisions"))
		writeSiteCertsResult(map[string]any{"ok": err == nil, "revisions": revisions}, err)
	case "delete":
		name := flagValue(args[1:], "--name")
		if name == "" {
			fail(2, "missing --name")
		}
		err := deleteWebsite(name)
		writeSiteCertsResult(map[string]any{"ok": err == nil}, err)
	case "config-reset":
		name := flagValue(args[1:], "--name")
		if name == "" {
			fail(2, "missing --name")
		}
		result, err := resetWebsiteConfig(name, flagValue(args, "--expected-revision"))
		writeSiteCertsResult(result, err)
	case "rewrite-paths":
		count, err := rewriteWebsiteConfigPaths()
		writeSiteCertsResult(map[string]any{"ok": err == nil, "updated": count}, err)
	case "watch-docker":
		if err := watchDockerWebsites(mustNginxPaths()); err != nil {
			fail(1, err.Error())
		}
	default:
		fail(2, "unknown site-certs website command: "+args[0])
	}
}

func createOrUpdateWebsite(args []string) (WebsiteRecord, error) {
	name := flagValue(args, "--name")
	domains := splitCSV(flagValue(args, "--domains"))
	websiteType := firstNonEmpty(flagValue(args, "--type"), "proxy")
	rawTarget := strings.TrimSpace(flagValue(args, "--target"))
	target := strings.TrimPrefix(rawTarget, "http://")
	backendMode := flagValue(args, "--backend-mode")
	dockerNetwork := strings.TrimSpace(flagValue(args, "--docker-network"))
	staticRoot := flagValue(args, "--static-root")
	httpEnabled := flagBool(args, "--http-enabled")
	httpsEnabled := flagBool(args, "--https-enabled")
	httpsPortValue := flagValue(args, "--https-port")
	httpPortValue := flagValue(args, "--http-port")
	forceConfig := flagBool(args, "--force-config")
	allowUpdate := flagBool(args, "--allow-update")
	certDir := flagValue(args, "--cert-dir")
	certPath := flagValue(args, "--cert-path")
	keyPath := flagValue(args, "--key-path")
	if !httpEnabled && !httpsEnabled {
		return WebsiteRecord{}, fmt.Errorf("enable at least one entry: http or https")
	}
	if websiteType != "proxy" && websiteType != "static" {
		return WebsiteRecord{}, fmt.Errorf("invalid website type: %s", websiteType)
	}
	var missingFields []string
	if name == "" {
		missingFields = append(missingFields, "name")
	}
	if len(domains) == 0 {
		missingFields = append(missingFields, "domains")
	}
	if websiteType == "proxy" && target == "" {
		missingFields = append(missingFields, "target")
	}
	if websiteType == "static" && staticRoot == "" {
		missingFields = append(missingFields, "staticRoot")
	}
	if len(missingFields) > 0 {
		return WebsiteRecord{}, fmt.Errorf("missing required website fields: %s", strings.Join(missingFields, ", "))
	}
	if websiteType == "static" && !filepath.IsAbs(staticRoot) {
		return WebsiteRecord{}, fmt.Errorf("static root must be an absolute path")
	}
	if websiteType == "static" {
		backendMode = ""
	}

	var httpsPort uint64
	if httpsEnabled {
		if certPath == "" && certDir != "" {
			certPath = filepath.Join(certDir, "server.crt")
		}
		if keyPath == "" && certDir != "" {
			keyPath = filepath.Join(certDir, "server.key")
		}
		if httpsPortValue == "" || certPath == "" || keyPath == "" {
			return WebsiteRecord{}, fmt.Errorf("https entry requires https port and certificate")
		}
		parsedHTTPSPort, err := strconv.ParseUint(httpsPortValue, 10, 16)
		if err != nil || parsedHTTPSPort == 0 {
			return WebsiteRecord{}, fmt.Errorf("invalid https port: %s", httpsPortValue)
		}
		httpsPort = parsedHTTPSPort
	}

	var httpPort *uint16
	if httpEnabled {
		if httpPortValue == "" {
			return WebsiteRecord{}, fmt.Errorf("http entry requires http port")
		}
		parsedHTTPPort, err := strconv.ParseUint(httpPortValue, 10, 16)
		if err != nil || parsedHTTPPort == 0 {
			return WebsiteRecord{}, fmt.Errorf("invalid http port: %s", httpPortValue)
		}
		portValue := uint16(parsedHTTPPort)
		httpPort = &portValue
	}
	if httpEnabled && httpsEnabled && *httpPort == uint16(httpsPort) {
		return WebsiteRecord{}, fmt.Errorf("http and https entry ports must be different")
	}
	rawOptions := flagValue(args, "--nginx-options")
	var options WebsiteNginxOptions
	if rawOptions != "" {
		if err := json.Unmarshal([]byte(rawOptions), &options); err != nil {
			return WebsiteRecord{}, fmt.Errorf("invalid website nginx options: %w", err)
		}
		options = options.applicable(httpsEnabled, websiteType == "proxy")
		if err := options.validate(); err != nil {
			return WebsiteRecord{}, err
		}
	}
	var dockerAddress string
	if backendMode == dockerWebsiteMode {
		client := dockerWebsiteClient(dockerWebsiteSocket)
		defer client.CloseIdleConnections()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var err error
		target, dockerNetwork, dockerAddress, err = resolveDockerWebsite(ctx, client, target, dockerNetwork)
		if err != nil {
			return WebsiteRecord{}, err
		}
		if !probeDockerWebsite(ctx, dockerAddress) {
			return WebsiteRecord{}, fmt.Errorf("服务器无法连接容器后端 %s，请检查应用监听地址和 Docker 网络", target)
		}
	} else {
		dockerNetwork = ""
	}

	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return WebsiteRecord{}, err
	}
	defer lock.Close()

	if websiteType == "proxy" {
		var err error
		backendMode, err = websiteBackendMode(paths, backendMode, target)
		if err != nil {
			return WebsiteRecord{}, err
		}
	}

	if _, err := os.Stat(paths.bin); err != nil {
		return WebsiteRecord{}, fmt.Errorf("nginx is not installed")
	}
	if err := ensureWebsiteDirs(); err != nil {
		return WebsiteRecord{}, err
	}
	id := sanitizeSiteCertsName(name)
	if err := validateWebsiteSaveMode(websiteRecordPath(id), id, allowUpdate); err != nil {
		return WebsiteRecord{}, err
	}
	if httpsEnabled {
		if err := validateCertPaths(certPath, keyPath); err != nil {
			return WebsiteRecord{}, err
		}
	}
	now := time.Now().UTC().Format(time.RFC3339)
	configPath := filepath.Join(paths.confD, id+".conf")
	createdAt := now
	var existingRecord *WebsiteRecord
	if allowUpdate {
		existing, err := readWebsiteForUpdate(websiteRecordPath(id), flagValue(args, "--expected-revision"))
		if err != nil {
			return WebsiteRecord{}, fmt.Errorf("read existing website %s: %w", id, err)
		}
		createdAt = existing.CreatedAt
		existingRecord = &existing
		if rawOptions == "" && existing.NginxOptions != nil {
			options = existing.NginxOptions.applicable(httpsEnabled, websiteType == "proxy")
		}
	}

	var backendProtocol string
	if websiteType == "proxy" {
		backendProtocol = flagValue(args, "--backend-protocol")
		if backendProtocol == "" && existingRecord != nil {
			backendProtocol = existingRecord.BackendProtocol
		}
		backendProtocol = firstNonEmpty(backendProtocol, "http")
		if !validWebsiteBackendProtocol(backendProtocol) {
			return WebsiteRecord{}, fmt.Errorf("不支持的后端代理协议 %q", backendProtocol)
		}
	}
	if backendMode == "direct" {
		target, _, err = parseWebsiteDirectTarget(rawTarget, backendProtocol)
		if err != nil {
			return WebsiteRecord{}, err
		}
	}
	if httpEnabled {
		if err := ensureAcmeChallengeDir(); err != nil {
			return WebsiteRecord{}, fmt.Errorf("create acme challenge directory: %w", err)
		}
		if err := writeAcmeChallengeSnippet(); err != nil {
			return WebsiteRecord{}, err
		}
	}

	record := WebsiteRecord{
		Name:            id,
		Domain:          domains[0],
		Domains:         domains,
		Type:            websiteType,
		Target:          target,
		BackendMode:     backendMode,
		BackendProtocol: backendProtocol,
		DockerNetwork:   dockerNetwork,
		StaticRoot:      staticRoot,
		Port:            primaryWebsitePort(httpPort, uint16(httpsPort), httpsEnabled),
		HTTPEnabled:     httpEnabled,
		HTTPPort:        httpPort,
		HTTPSEnabled:    httpsEnabled,
		HTTPSPort:       uint16(httpsPort),
		CertDir:         certDir,
		CertPath:        certPath,
		KeyPath:         keyPath,
		ConfigPath:      configPath,
		Enabled:         true,
		CreatedAt:       createdAt,
		UpdatedAt:       now,
	}
	if options != (WebsiteNginxOptions{}) {
		record.NginxOptions = &options
	}
	content := renderWebsiteConfig(record)
	if existingRecord != nil && !forceConfig {
		if err := ensureConfigNotModified(*existingRecord); err != nil {
			return record, err
		}
	}
	record.ConfigHash = configHash(content)
	wasDocker := existingRecord != nil && existingRecord.usesDockerBackend()
	if err := saveWebsiteAndReload(paths, record, content, dockerAddress, wasDocker); err != nil {
		return record, err
	}
	return readWebsiteRecord(id)
}

// The caller holds the Nginx config lock until the change is applied or rolled back.
func saveWebsiteAndReload(paths nginxPaths, record WebsiteRecord, content, dockerAddress string, wasDocker bool) (result error) {
	recordData, err := encodeWebsiteRecord(record)
	if err != nil {
		return err
	}
	var changed []websiteFileChange
	serviceAttempted := false
	defer func() {
		if result == nil {
			return
		}
		for i := len(changed) - 1; i >= 0; i-- {
			change := changed[i]
			if err := change.write(change.before); err != nil {
				result = errors.Join(result, fmt.Errorf("恢复 %s 失败：%w", change.path, err))
			}
		}
		if serviceAttempted {
			result = errors.Join(result, stopUnusedDockerWebsiteService(paths))
		}
	}()
	replaceFile := func(path string, data []byte) error {
		change, err := readWebsiteFile(path)
		if errors.Is(err, os.ErrNotExist) {
			if data == nil {
				return nil
			}
			change = websiteFileChange{path: path, mode: 0o600}
		} else if err != nil {
			return fmt.Errorf("无法备份 %s：%w", path, err)
		}
		if err := change.write(data); err != nil {
			return fmt.Errorf("无法更新 %s：%w", path, err)
		}
		changed = append(changed, change)
		return nil
	}

	usesDocker := record.usesDockerBackend()
	backendFile := dockerWebsiteAddressFile(paths.dockerRuntime, record.Name)
	if usesDocker {
		if err := os.MkdirAll(filepath.Dir(backendFile), 0o700); err != nil {
			return err
		}
		if err := replaceFile(backendFile, dockerWebsiteServer(dockerAddress)); err != nil {
			return err
		}
	} else if wasDocker {
		if err := replaceFile(backendFile, nil); err != nil {
			return err
		}
	}
	if err := replaceFile(record.ConfigPath, []byte(content)); err != nil {
		return err
	}
	if record.HTTPEnabled {
		acmePath := filepath.Join(paths.confD, "acme-"+record.Name+".conf")
		if err := replaceFile(acmePath, nil); err != nil {
			return err
		}
	}
	if err := testNginxConfig(paths); err != nil {
		return err
	}
	recordPath := filepath.Join(filepath.Dir(paths.root), dataLayout.Persistent.Websites, record.Name+".json")
	if err := replaceFile(recordPath, recordData); err != nil {
		return err
	}
	if usesDocker {
		serviceAttempted = true
		if err := startDockerWebsiteService(); err != nil {
			return err
		}
	}
	if err := ensureNginxRunningOrReloaded(paths); err != nil {
		return err
	}
	if wasDocker && !usesDocker {
		_ = os.Remove(filepath.Dir(backendFile))
		if err := stopUnusedDockerWebsiteService(paths); err != nil {
			fmt.Fprintf(os.Stderr, "网站配置已保存，但无法停止 Docker 后端同步服务：%v\n", err)
		}
	}
	return nil
}

func validateWebsiteSaveMode(recordPath string, name string, allowUpdate bool) error {
	_, err := os.Stat(recordPath)
	if err == nil {
		if !allowUpdate {
			return fmt.Errorf("WEBSITE_ALREADY_EXISTS: website %s already exists", name)
		}
		return nil
	}
	if !os.IsNotExist(err) {
		return fmt.Errorf("check existing website %s: %w", name, err)
	}
	if allowUpdate {
		return fmt.Errorf("WEBSITE_NOT_FOUND: website %s no longer exists", name)
	}
	return nil
}

func listWebsites() ([]WebsiteRecord, error) {
	websites, err := readWebsiteRecords(websiteStateDir())
	if err != nil {
		return nil, err
	}
	certificateExpiries := make(map[string]*int64)
	paths := mustNginxPaths()
	for i := range websites {
		record := &websites[i]
		if record.Type == "proxy" && record.BackendMode == "" {
			record.BackendMode, _ = websiteBackendMode(paths, "", strings.TrimPrefix(record.Target, "http://"))
		}
		record.CertExpiresAt = nil
		if record.HTTPSEnabled && record.CertPath != "" {
			expiry, cached := certificateExpiries[record.CertPath]
			if !cached {
				expiry = websiteCertificateExpiry(record.CertPath)
				certificateExpiries[record.CertPath] = expiry
			}
			record.CertExpiresAt = expiry
		}
	}
	return websites, nil
}

func websiteBackendMode(paths nginxPaths, mode, target string) (string, error) {
	isGroup := false
	if nginxUpstreamName.MatchString(target) {
		info, err := os.Lstat(nginxUpstreamConfigPath(paths, target))
		if err != nil && !os.IsNotExist(err) {
			return "", err
		}
		isGroup = err == nil && info.Mode().IsRegular()
	}
	switch mode {
	case "upstream":
		if !isGroup {
			return "", fmt.Errorf("找不到负载均衡组 %s", target)
		}
	case "direct":
		if isGroup {
			return "", fmt.Errorf("%s 是负载均衡组，请切换后端类型或填写主机和端口", target)
		}
	case dockerWebsiteMode:
		return mode, nil
	case "":
		if isGroup {
			return "upstream", nil
		}
		return "direct", nil
	default:
		return "", fmt.Errorf("无效的后端类型 %s", mode)
	}
	return mode, nil
}

func readWebsiteRecords(dir string) ([]WebsiteRecord, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return []WebsiteRecord{}, nil
		}
		return nil, err
	}
	websites := []WebsiteRecord{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		record, err := readWebsiteRecordFile(filepath.Join(dir, entry.Name()))
		if err == nil {
			websites = append(websites, record)
		}
	}
	return websites, nil
}

func websiteCertificateExpiry(path string) *int64 {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	cert, err := parseCertificatePath(path)
	if err != nil {
		return nil
	}
	expiresAt := cert.NotAfter.Unix()
	return &expiresAt
}

func deleteWebsite(name string) error {
	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return err
	}
	defer lock.Close()
	return deleteWebsiteLocked(paths, sanitizeSiteCertsName(name))
}

func deleteWebsiteLocked(paths nginxPaths, name string) (result error) {
	recordPath := filepath.Join(filepath.Dir(paths.root), dataLayout.Persistent.Websites, name+".json")
	record, err := readWebsiteRecordFile(recordPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("无法读取网站记录 %s：%w", name, err)
	}

	type movedFile struct{ original, staged string }
	var moved []movedFile
	committed := false
	defer func() {
		if !committed {
			for _, file := range moved {
				if err := os.Rename(file.staged, file.original); err != nil {
					result = errors.Join(result, fmt.Errorf("恢复 %s 失败，备份在 %s：%w", file.original, file.staged, err))
				}
			}
			return
		}
		for _, file := range moved {
			if err := os.Remove(file.staged); err != nil {
				result = errors.Join(result, fmt.Errorf("网站已移除，但无法清理临时备份 %s：%w", file.staged, err))
			}
		}
	}()
	for _, path := range []string{filepath.Join(paths.confD, name+".conf"), recordPath} {
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return fmt.Errorf("无法检查网站文件 %s：%w", path, err)
		}
		if !info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0 {
			return fmt.Errorf("无法删除网站文件 %s，该路径不是普通文件或符号链接", path)
		}
		staged, err := stageFile(filepath.Dir(path), nil)
		if err != nil {
			return fmt.Errorf("无法备份网站文件 %s：%w", path, err)
		}
		if err := os.Rename(path, staged); err != nil {
			_ = os.Remove(staged)
			return fmt.Errorf("无法删除网站文件 %s：%w", path, err)
		}
		moved = append(moved, movedFile{path, staged})
	}
	if len(moved) > 0 {
		if _, running := readRunningNginxPID(paths.pid); running {
			if err := testNginxConfig(paths); err != nil {
				return err
			}
			if err := signalNginx(paths, "reload"); err != nil {
				return err
			}
		}
	}
	committed = true
	if record.usesDockerBackend() {
		if err := removeDockerWebsiteBinding(paths, name); err != nil {
			return fmt.Errorf("网站已移除，但无法清理 Docker 后端：%w", err)
		}
	}
	return nil
}

func resetWebsiteConfig(name, expected string) (WebsiteConfigResult, error) {
	lock, err := lockNginxConfig(mustNginxPaths())
	if err != nil {
		return WebsiteConfigResult{}, err
	}
	defer lock.Close()

	record, err := readWebsiteForUpdate(websiteRecordPath(name), expected)
	if err != nil {
		return WebsiteConfigResult{}, err
	}
	return writeWebsiteConfig(record, renderWebsiteConfig(record))
}

func writeWebsiteConfig(record WebsiteRecord, content string) (WebsiteConfigResult, error) {
	paths := mustNginxPaths()
	if err := ensureWebsiteDirs(); err != nil {
		return WebsiteConfigResult{}, err
	}
	if err := writeAcmeChallengeSnippet(); err != nil {
		return WebsiteConfigResult{}, err
	}

	if err := writeValidatedNginxConfig(paths, record.ConfigPath, content); err != nil {
		return WebsiteConfigResult{}, err
	}
	_ = os.Remove(dedicatedAcmeConfigPath(record.Name))

	record.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	record.ConfigHash = configHash(content)
	if err := writeWebsiteRecord(record); err != nil {
		return WebsiteConfigResult{}, err
	}
	if _, running := readRunningNginxPID(paths.pid); running {
		if err := signalNginx(paths, "reload"); err != nil {
			return WebsiteConfigResult{}, err
		}
	}
	updated, err := readWebsiteRecord(record.Name)
	if err != nil {
		return WebsiteConfigResult{}, err
	}
	return WebsiteConfigResult{
		Revision:   updated.Revision,
		Name:       record.Name,
		ConfigPath: record.ConfigPath,
		Content:    content,
		UpdatedAt:  record.UpdatedAt,
	}, nil
}

func writeValidatedNginxConfig(paths nginxPaths, configPath string, content string) error {
	previousConfig, previousConfigErr := os.ReadFile(configPath)
	if err := os.WriteFile(configPath, []byte(content), 0o600); err != nil {
		return fmt.Errorf("write nginx site config: %w", err)
	}
	if err := testNginxConfig(paths); err != nil {
		if previousConfigErr == nil {
			_ = os.WriteFile(configPath, previousConfig, 0o600)
		} else {
			_ = os.Remove(configPath)
		}
		return err
	}
	return nil
}

func ensureWebsiteDirs() error {
	paths := mustNginxPaths()
	if err := os.MkdirAll(paths.confD, 0o700); err != nil {
		return err
	}
	return os.MkdirAll(websiteStateDir(), 0o700)
}

func websiteStateDir() string {
	return filepath.Join(remoteDataDir(), dataLayout.Persistent.Websites)
}

func websiteRecordPath(name string) string {
	return filepath.Join(websiteStateDir(), sanitizeSiteCertsName(name)+".json")
}

func readWebsiteRecord(name string) (WebsiteRecord, error) {
	return readWebsiteRecordFile(websiteRecordPath(name))
}

func readWebsiteForUpdate(path, expected string) (WebsiteRecord, error) {
	record, err := readWebsiteRecordFile(path)
	if err == nil && expected != "" && expected != record.Revision {
		return WebsiteRecord{}, fmt.Errorf("网站配置已更新，请重新打开最新配置后保存")
	}
	return record, err
}

func readWebsiteRecordFile(path string) (WebsiteRecord, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return WebsiteRecord{}, err
	}
	var record WebsiteRecord
	if err := json.Unmarshal(data, &record); err != nil {
		return WebsiteRecord{}, err
	}
	record.normalize()
	record.Revision = configHash(string(data))
	return record, nil
}

func rewriteWebsiteConfigPaths() (int, error) {
	lock, err := lockNginxConfig(mustNginxPaths())
	if err != nil {
		return 0, err
	}
	defer lock.Close()

	dir := websiteStateDir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	updated := 0
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			return updated, err
		}
		var record WebsiteRecord
		if err := json.Unmarshal(data, &record); err != nil {
			return updated, err
		}
		before := record.ConfigPath
		record.normalize()
		if record.ConfigPath == before {
			continue
		}
		if err := writeWebsiteRecord(record); err != nil {
			return updated, err
		}
		updated++
	}
	return updated, nil
}

func writeWebsiteRecord(record WebsiteRecord) error {
	data, err := encodeWebsiteRecord(record)
	if err != nil {
		return err
	}
	return writeOptionalFile(websiteRecordPath(record.Name), data)
}

func encodeWebsiteRecord(record WebsiteRecord) ([]byte, error) {
	record.Revision = ""
	record.normalize()
	return json.MarshalIndent(record, "", "  ")
}

type websiteFileChange struct {
	path          string
	mode          os.FileMode
	before, after []byte
}

func readWebsiteFile(path string) (websiteFileChange, error) {
	data, mode, err := readRegularFile(path)
	if err != nil {
		return websiteFileChange{}, err
	}
	return websiteFileChange{path: path, mode: mode, before: data}, nil
}

func (change websiteFileChange) write(data []byte) error {
	if data == nil {
		return writeOptionalFile(change.path, nil)
	}
	return writeAtomicFile(change.path, data, change.mode)
}

func validateCertPaths(certPath string, keyPath string) error {
	for _, path := range []string{keyPath, certPath} {
		if !filepath.IsAbs(path) {
			return fmt.Errorf("certificate path must be absolute: %s", path)
		}
		info, err := os.Stat(path)
		if err != nil {
			return fmt.Errorf("missing certificate file %s: %w", path, err)
		}
		if info.IsDir() {
			return fmt.Errorf("certificate path is directory: %s", path)
		}
	}
	return nil
}

func renderWebsiteConfig(record WebsiteRecord) string {
	record.normalize()
	var builder strings.Builder
	options := record.nginxOptions()
	grpc := record.BackendProtocol == "grpc"
	vars := websiteNginxVariables(record.Name)
	if grpc {
		options.WebSocket = false
	}
	options.renderHTTPContext(&builder, vars)
	if record.usesDockerBackend() {
		builder.WriteString(renderDockerWebsiteUpstream(dockerWebsiteRuntime, record.Name))
	}
	if record.HTTPEnabled && record.HTTPPort != nil {
		listenOption := ""
		if grpc {
			// Cleartext HTTP/2 is detected before Nginx knows which virtual server the request targets.
			listenOption = " http2"
		}
		builder.WriteString(fmt.Sprintf(`# star-ssh managed - do not edit manually
# site: %s http entry

server {
    listen %d%s;
    server_name %s;%s

%s

    location / {
%s
    }
}

`, record.Name, *record.HTTPPort, listenOption, nginxServerNames(record.Domains), options.renderRequestBodyLimit(), acmeChallengeIncludeDirective(), renderWebsiteLocationBody(record)))
	}
	if record.HTTPSEnabled {
		builder.WriteString(fmt.Sprintf(`# star-ssh managed - do not edit manually
# site: %s https entry

server {
    listen %d ssl;
    server_name %s;

    ssl_certificate     %s;
    ssl_certificate_key %s;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;%s

    location / {
%s
    }
}
`, record.Name, record.HTTPSPort, nginxServerNames(record.Domains), nginxQuote(record.CertPath), nginxQuote(record.KeyPath),
			options.renderHTTPSServerDirectives(record.Type == "proxy", grpc), renderWebsiteLocationBody(record)))
	}
	return builder.String()
}

func renderWebsiteLocationBody(record WebsiteRecord) string {
	if record.Type == "static" {
		return fmt.Sprintf(`        root %s;
        index index.html index.htm;
        try_files $uri $uri/ /index.html;`, nginxQuote(record.StaticRoot))
	}
	return renderWebsiteBackend(record)
}

func ensureConfigNotModified(record WebsiteRecord) error {
	if record.ConfigHash == "" || record.ConfigPath == "" {
		return nil
	}
	data, err := os.ReadFile(record.ConfigPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("read current nginx config: %w", err)
	}
	if configHash(string(data)) != record.ConfigHash {
		return fmt.Errorf("CONFIG_MODIFIED: nginx config was edited manually; confirm overwrite before saving form changes")
	}
	return nil
}

func configHash(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

func (record *WebsiteRecord) normalize() {
	name := sanitizeSiteCertsName(record.Name)
	if name != "" {
		record.Name = name
		record.ConfigPath = filepath.Join(mustNginxPaths().confD, name+".conf")
	}
	record.CertDir = normalizeManagedCertDir(record.CertDir)
	if record.CertPath == "" && record.CertDir != "" {
		record.CertPath = filepath.Join(record.CertDir, "server.crt")
	}
	if record.KeyPath == "" && record.CertDir != "" {
		record.KeyPath = filepath.Join(record.CertDir, "server.key")
	}
	if record.Type == "" {
		if record.StaticRoot != "" {
			record.Type = "static"
		} else {
			record.Type = "proxy"
		}
	}
	if record.Type != "proxy" {
		record.BackendProtocol = ""
	}
	if len(record.Domains) == 0 && record.Domain != "" {
		record.Domains = []string{record.Domain}
	}
	if record.Domain == "" && len(record.Domains) > 0 {
		record.Domain = record.Domains[0]
	}
	httpOnly := record.HTTPEnabled && record.HTTPPort != nil && !record.HTTPSEnabled && record.HTTPSPort == 0
	if record.HTTPSPort == 0 && !httpOnly {
		record.HTTPSPort = record.Port
	}
	if record.Port == 0 {
		record.Port = primaryWebsitePort(record.HTTPPort, record.HTTPSPort, record.HTTPSEnabled)
	}
	if !record.HTTPEnabled && record.HTTPPort != nil {
		record.HTTPEnabled = true
	}
	if !record.HTTPSEnabled && record.HTTPSPort != 0 && !httpOnly {
		record.HTTPSEnabled = true
	}
	if options := record.nginxOptions(); options == (WebsiteNginxOptions{}) {
		record.NginxOptions = nil
	} else {
		record.NginxOptions = &options
	}
}

func (record WebsiteRecord) nginxOptions() WebsiteNginxOptions {
	if record.NginxOptions == nil {
		return WebsiteNginxOptions{}
	}
	return record.NginxOptions.applicable(record.HTTPSEnabled, record.Type == "proxy")
}

func normalizeManagedCertDir(certDir string) string {
	cleaned := strings.TrimSpace(certDir)
	if cleaned == "" {
		return ""
	}
	slashPath := filepath.ToSlash(cleaned)
	const marker = "/star-ssh/certs/"
	markerIndex := strings.Index(slashPath, marker)
	if markerIndex < 0 {
		return cleaned
	}
	namePart := strings.Trim(slashPath[markerIndex+len(marker):], "/")
	if namePart == "" {
		return cleaned
	}
	name := sanitizeSiteCertsName(strings.Split(namePart, "/")[0])
	if name == "" {
		return cleaned
	}
	return filepath.Join(remoteDataDir(), dataLayout.Persistent.Certs, name)
}

func primaryWebsitePort(httpPort *uint16, httpsPort uint16, httpsEnabled bool) uint16 {
	if httpsEnabled && httpsPort != 0 {
		return httpsPort
	}
	if httpPort != nil {
		return *httpPort
	}
	return httpsPort
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

func flagBool(args []string, name string) bool {
	for _, arg := range args {
		if arg == name {
			return true
		}
	}
	return false
}

func nginxQuote(value string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(value, `\`, `\\`), `"`, `\"`) + `"`
}

func nginxServerNames(domains []string) string {
	if len(domains) == 0 {
		return "_"
	}
	return strings.Join(domains, " ")
}

func testNginxConfig(paths nginxPaths) error {
	return testNginxConfigFile(paths.bin, paths.root, paths.conf)
}

func testNginxConfigFile(binPath string, rootPath string, configPath string) error {
	command := exec.Command(binPath, "-p", rootPath+"/", "-c", configPath, "-t")
	output, err := command.CombinedOutput()
	if err != nil {
		return fmt.Errorf("nginx config test failed: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}
