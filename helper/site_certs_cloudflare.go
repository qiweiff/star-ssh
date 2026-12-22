package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"
)

const (
	cloudflareOriginCertType = "cloudflareOrigin"
	cloudflareOriginAPI      = "https://api.cloudflare.com/client/v4/certificates"
	cloudflareTokenVerifyAPI = "https://api.cloudflare.com/client/v4/user/tokens/verify"
	cloudflareOriginValidity = 365
	cloudflareTokenFile      = ".cloudflare-origin-token"
	cloudflareDNSTokenFile   = ".cloudflare-dns-token"
	cloudflareTokenMaxLength = 1024
)

var originDNSLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func issueOriginCertificateFromFlags(args []string) (CertRecord, error) {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	name := flagValue(args, "--name")
	if name == "" {
		return CertRecord{}, errors.New("请输入证书名称")
	}
	domains, err := normalizeOriginDomains(splitCSV(flagValue(args, "--domains")))
	if err != nil {
		return CertRecord{}, err
	}
	days, err := parseUint16Flag(args, "--renew-before-days")
	if err != nil {
		return CertRecord{}, err
	}
	token, err := cloudflareTokenFromFlags(args)
	if err != nil {
		return CertRecord{}, err
	}
	writeACMEProgress("lock", "等待证书操作锁", "正在等待当前源站证书操作完成")
	lock, err := lockCertificateFiles(ctx)
	if err != nil {
		return CertRecord{}, err
	}
	defer lock.Close()
	name = sanitizeSiteCertsName(name)
	previous, err := readCertRecord(name)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return CertRecord{}, err
	}
	dir := filepath.Dir(certRecordPath(name))
	record := CertRecord{
		ID: name, Name: name, Hosts: domains, CertDir: dir, CertType: cloudflareOriginCertType,
		CertPath: filepath.Join(dir, "server.crt"), KeyPath: filepath.Join(dir, "server.key"),
		IssuedAt: previous.IssuedAt, RenewBeforeDays: days, AutoRenewEnabled: flagBool(args, "--auto-renew"),
	}
	if token == "" && previous.CertType == cloudflareOriginCertType && previous.AutoRenewEnabled {
		token, err = readCloudflareToken(dir, cloudflareTokenFile)
		if err != nil {
			return CertRecord{}, err
		}
	}
	if err := validateOriginRenewal(record); err != nil {
		return CertRecord{}, err
	}
	return issueOriginCertificate(ctx, record, token, cloudflareOriginIssuer(), mustNginxPaths(), record.AutoRenewEnabled)
}

func normalizeOriginDomains(domains []string) ([]string, error) {
	return normalizeCertificateDNSNames(domains, 200)
}

func normalizeCertificateDNSNames(domains []string, limit int) ([]string, error) {
	var normalized []string
	for _, domain := range domains {
		domain = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(domain)), ".")
		host := strings.TrimPrefix(domain, "*.")
		if len(domain) > 253 || !strings.Contains(host, ".") || net.ParseIP(host) != nil {
			return nil, fmt.Errorf("这里需要完整域名或单层通配符域名：%s", domain)
		}
		for _, label := range strings.Split(host, ".") {
			if !originDNSLabel.MatchString(label) {
				return nil, fmt.Errorf("无效的域名：%s（国际化域名请使用 Punycode）", domain)
			}
		}
		if !slices.Contains(normalized, domain) {
			normalized = append(normalized, domain)
		}
	}
	if len(normalized) == 0 || len(normalized) > limit {
		return nil, fmt.Errorf("证书需要 1 到 %d 个域名", limit)
	}
	return normalized, nil
}

func parseCloudflareToken(input []byte) (string, error) {
	token := strings.TrimSpace(string(input))
	if token == "" || len(input) > cloudflareTokenMaxLength || strings.ContainsAny(token, "\r\n\t ") {
		return "", errors.New("请输入有效的 Cloudflare API Token")
	}
	return token, nil
}

func cloudflareTokenFromFlags(args []string) (string, error) {
	if !flagBool(args, "--cloudflare-token-stdin") {
		return "", nil
	}
	data, err := io.ReadAll(io.LimitReader(os.Stdin, cloudflareTokenMaxLength+1))
	if err != nil {
		return "", errors.New("无法读取 Cloudflare API Token")
	}
	return parseCloudflareToken(data)
}

func readCloudflareToken(certDir, filename string) (string, error) {
	file, err := os.OpenFile(filepath.Join(certDir, filename), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return "", errors.New("远端没有保存 Cloudflare API Token，请在申请或自动续期设置中输入")
	}
	if err != nil {
		return "", fmt.Errorf("读取远端 Cloudflare API Token：%w", err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 {
		return "", errors.New("远端 Cloudflare API Token 文件必须是权限为 0600 的普通文件")
	}
	data, err := io.ReadAll(io.LimitReader(file, cloudflareTokenMaxLength+1))
	if err != nil {
		return "", fmt.Errorf("读取远端 Cloudflare API Token：%w", err)
	}
	return parseCloudflareToken(data)
}

func cloudflareCredentialFile(record CertRecord) string {
	if record.CertType == cloudflareOriginCertType {
		return cloudflareTokenFile
	}
	if record.CertType == "public" && record.CloudflareDNS {
		return cloudflareDNSTokenFile
	}
	return ""
}

func cloudflareTokenForVerification(args []string) (string, error) {
	token, err := cloudflareTokenFromFlags(args)
	if err != nil || token != "" {
		return token, err
	}
	var filename string
	switch flagValue(args, "--method") {
	case "dns":
		filename = cloudflareDNSTokenFile
	case "origin":
		filename = cloudflareTokenFile
	default:
		return "", errors.New("请选择 Cloudflare 签发方式")
	}
	name := flagValue(args, "--name")
	record, err := readCertRecord(name)
	if errors.Is(err, os.ErrNotExist) || (err == nil && cloudflareCredentialFile(record) != filename) {
		return "", errors.New("该证书未保存此签发方式的 Cloudflare API Token，请先输入 Token")
	}
	if err != nil {
		return "", fmt.Errorf("读取远端证书记录：%w", err)
	}
	return readCloudflareToken(filepath.Dir(certRecordPath(name)), filename)
}

func verifyCloudflareTokenFromFlags(args []string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	method := flagValue(args, "--method")
	if method != "dns" && method != "origin" {
		return errors.New("请选择 Cloudflare 签发方式")
	}
	token, err := cloudflareTokenForVerification(args)
	if err != nil {
		return err
	}
	if method == "origin" {
		return verifyCloudflareToken(ctx, cloudflareHTTPClient(), cloudflareTokenVerifyAPI, token)
	}
	domains := splitCSV(flagValue(args, "--domains"))
	if len(domains) == 0 {
		record, err := readCertRecord(flagValue(args, "--name"))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("读取远端证书记录：%w", err)
		}
		domains = record.Hosts
	}
	if len(domains) == 0 {
		return errors.New("请先填写要校验的域名")
	}
	domains, err = normalizeCertificateDNSNames(domains, 100)
	if err != nil {
		return err
	}
	return newCloudflareDNSClient(token).verifyAccess(ctx, domains)
}

func verifyCloudflareToken(ctx context.Context, client *http.Client, endpoint, token string) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("无法连接 Cloudflare 校验 API Token：%w", err)
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
		return errors.New("Cloudflare 拒绝了此 API Token，请检查 Token 状态和访问限制")
	}
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("Cloudflare API Token 校验失败（HTTP %d）", response.StatusCode)
	}
	var result struct {
		Success bool `json:"success"`
		Result  struct {
			Status string `json:"status"`
		} `json:"result"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 64*1024)).Decode(&result); err != nil {
		return errors.New("无法解析 Cloudflare API Token 校验结果")
	}
	if !result.Success || result.Result.Status != "active" {
		return errors.New("Cloudflare API Token 未生效、已停用或已过期")
	}
	return nil
}

func lockCertificateFiles(ctx context.Context) (*os.File, error) {
	return lockCertificateOperation(ctx, filepath.Join(remoteDataDir(), dataLayout.Runtime.CloudflareOriginLock))
}

func lockCertificateOperation(ctx context.Context, path string) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return file, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EINTR) {
			file.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			file.Close()
			return nil, fmt.Errorf("等待证书操作锁：%w", ctx.Err())
		case <-ticker.C:
		}
	}
}

type originCertificateIssuer struct {
	client   *http.Client
	endpoint string
}

func cloudflareOriginIssuer() originCertificateIssuer {
	return originCertificateIssuer{
		client:   cloudflareHTTPClient(),
		endpoint: cloudflareOriginAPI,
	}
}

func cloudflareHTTPClient() *http.Client {
	return &http.Client{
		Timeout:       30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func (issuer originCertificateIssuer) request(ctx context.Context, csrDER []byte, domains []string, token string) (string, error) {
	payload, err := json.Marshal(struct {
		CSR       string   `json:"csr"`
		Hostnames []string `json:"hostnames"`
		Type      string   `json:"request_type"`
		Validity  int      `json:"requested_validity"`
	}{string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: csrDER})), domains, "origin-ecc", cloudflareOriginValidity})
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, issuer.endpoint, bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	response, err := issuer.client.Do(req)
	if err != nil {
		// net/http can include a malformed header's value in its errors.
		return "", fmt.Errorf("无法连接 Cloudflare 签发 API：%s", strings.ReplaceAll(err.Error(), token, "[已隐藏]"))
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
		return "", fmt.Errorf("Cloudflare 拒绝签发（HTTP %d）。请检查 API Token 是否有效、包含目标域名，并拥有 Zone → SSL and Certificates → Edit 权限", response.StatusCode)
	}
	var result struct {
		Success bool `json:"success"`
		Errors  []struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"errors"`
		Result struct {
			Certificate string `json:"certificate"`
		} `json:"result"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&result); err != nil {
		return "", fmt.Errorf("Cloudflare 返回无法解析的签发结果（HTTP %d）", response.StatusCode)
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 || !result.Success || result.Result.Certificate == "" {
		if len(result.Errors) > 0 {
			failure := result.Errors[0]
			return "", fmt.Errorf("Cloudflare 签发失败（HTTP %d，错误 %d）：%s", response.StatusCode, failure.Code, strings.ReplaceAll(failure.Message, token, "[已隐藏]"))
		}
		return "", fmt.Errorf("Cloudflare 未返回源站证书（HTTP %d）", response.StatusCode)
	}
	return strings.TrimSpace(result.Result.Certificate) + "\n", nil
}

func issueOriginCertificate(ctx context.Context, record CertRecord, token string, issuer originCertificateIssuer, paths nginxPaths, installSchedule bool) (CertRecord, error) {
	if token == "" {
		return CertRecord{}, errors.New("请输入 Cloudflare API Token，权限需为 Zone → SSL and Certificates → Edit")
	}
	writeACMEProgress("origin-csr", "生成私钥和 CSR", "证书私钥保留在远端服务器")
	keyPEM, csrDER, err := createPublicCertCSR(record.Hosts)
	if err != nil {
		return CertRecord{}, err
	}
	writeACMEProgress("origin-request", "向 Cloudflare 申请源站证书", "正在提交域名和 CSR")
	certPEM, err := issuer.request(ctx, csrDER, record.Hosts, token)
	if err != nil {
		return CertRecord{}, err
	}
	cert, err := validateIssuedDNSCertificate(certPEM, keyPEM, record.Hosts, time.Now())
	if err != nil {
		return CertRecord{}, err
	}
	if err := ctx.Err(); err != nil {
		return CertRecord{}, err
	}
	record.LastRenewError = ""
	if installSchedule {
		configureManagedRenewal(&record, installAutoRenewTask)
	}
	expiresAt := uint64(cert.NotAfter.Unix())
	now := uint64(time.Now().Unix())
	record.ExpiresAt, record.UpdatedAt = &expiresAt, now
	if record.IssuedAt == 0 {
		record.IssuedAt = now
	}
	writeACMEProgress("save", "保存并部署证书", "正在替换远端证书文件并重载运行中的 helper Nginx")
	if err := deployManagedCertificate(paths, record, certPEM, keyPEM, token); err != nil {
		return CertRecord{}, err
	}
	finishCertificateDeployment(&record)
	writeACMEProgress("done", "申请完成", "Cloudflare 源站证书已保存到远端")
	return record, nil
}

func validateIssuedDNSCertificate(certPEM, keyPEM string, domains []string, now time.Time) (*x509.Certificate, error) {
	pair, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
	if err != nil {
		return nil, errors.New("签发的证书无效或与源站私钥不匹配")
	}
	cert, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil || now.Before(cert.NotBefore) || !now.Before(cert.NotAfter) {
		return nil, errors.New("签发的证书不在有效期内")
	}
	for _, domain := range domains {
		if ip := net.ParseIP(domain); ip != nil && slices.ContainsFunc(cert.IPAddresses, ip.Equal) {
			continue
		}
		if !slices.ContainsFunc(cert.DNSNames, func(name string) bool { return strings.EqualFold(name, domain) }) {
			return nil, fmt.Errorf("签发的证书缺少域名 %s", domain)
		}
	}
	return cert, nil
}

func renewOriginCertificate(name string, force bool) (CertRecord, error) {
	ctx := context.Background()
	lock, err := lockCertificateFiles(ctx)
	if err != nil {
		return CertRecord{Name: name}, err
	}
	defer lock.Close()
	record, err := readCertRecord(name)
	if err != nil {
		return CertRecord{Name: name}, err
	}
	return renewOriginCertificateLocked(ctx, record, force, cloudflareOriginIssuer(), mustNginxPaths())
}

func renewOriginCertificateLocked(ctx context.Context, record CertRecord, force bool, issuer originCertificateIssuer, paths nginxPaths) (CertRecord, error) {
	return renewCloudflareCertificateLocked(ctx, record, force, cloudflareTokenFile, func(ctx context.Context, record CertRecord, token string) (CertRecord, error) {
		return issueOriginCertificate(ctx, record, token, issuer, paths, false)
	})
}

func renewCloudflareCertificateLocked(ctx context.Context, record CertRecord, force bool, credentialFile string, issue func(context.Context, CertRecord, string) (CertRecord, error)) (CertRecord, error) {
	if cloudflareCredentialFile(record) != credentialFile || !record.AutoRenewEnabled {
		if force {
			return record, errors.New("请在申请窗口输入 Cloudflare API Token，或先开启自动续期")
		}
		return record, nil
	}
	if !force && !certRenewalDue(record, time.Now()) {
		return record, nil
	}
	attemptAt := uint64(time.Now().Unix())
	record.LastRenewAttemptAt = &attemptAt
	token, err := readCloudflareToken(record.CertDir, credentialFile)
	if err == nil {
		var renewed CertRecord
		renewed, err = issue(ctx, record, token)
		if err == nil {
			return renewed, nil
		}
	}
	record.LastRenewError = err.Error()
	return record, errors.Join(err, publishCertificateFiles(record.CertDir, record, nil, nil, nil))
}

func saveCloudflareAutoRenewConfig(name, expectedCredentialFile string, args []string) (CertRecord, error) {
	token, err := cloudflareTokenFromFlags(args)
	if err != nil {
		return CertRecord{}, err
	}
	lock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return CertRecord{}, err
	}
	defer lock.Close()
	record, err := readCertRecord(name)
	if err != nil {
		return CertRecord{}, err
	}
	if cloudflareCredentialFile(record) != expectedCredentialFile {
		return CertRecord{}, errors.New("证书类型已更改，请刷新证书列表")
	}
	if flagBool(args, "--enabled") {
		record.AutoRenewEnabled = true
	}
	if flagBool(args, "--disabled") {
		record.AutoRenewEnabled = false
	}
	days, err := parseUint16Flag(args, "--renew-before-days")
	if err != nil {
		return CertRecord{}, err
	}
	if days != 0 {
		record.RenewBeforeDays = days
	}
	if record.CloudflareDNS {
		if record.RenewBeforeDays > 89 {
			return CertRecord{}, errors.New("提前续期天数不能超过 89 天")
		}
	} else if err := validateOriginRenewal(record); err != nil {
		return CertRecord{}, err
	}
	if record.AutoRenewEnabled {
		if token == "" {
			token, err = readCloudflareToken(record.CertDir, expectedCredentialFile)
			if err != nil {
				return CertRecord{}, err
			}
		}
		if err := installAutoRenewTask(); err != nil {
			return CertRecord{}, fmt.Errorf("安装自动续期任务：%w", err)
		}
	}
	record.LastRenewError = ""
	record.UpdatedAt = uint64(time.Now().Unix())
	if err := publishCertificateFiles(record.CertDir, record, &token, nil, nil); err != nil {
		return CertRecord{}, err
	}
	return record, nil
}

func validateOriginRenewal(record CertRecord) error {
	if record.RenewBeforeDays >= cloudflareOriginValidity {
		return errors.New("提前续期天数必须小于 Cloudflare 源站证书有效期（365 天）")
	}
	return nil
}

func deployManagedCertificate(paths nginxPaths, record CertRecord, certPEM, keyPEM, token string) error {
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return err
	}
	defer lock.Close()
	files := []certificateFile{
		{name: "server.crt", content: []byte(certPEM)},
		{name: "server.key", content: []byte(keyPEM)},
	}
	if record.CertType == "public" {
		files = append(files, certificateFile{name: "ca.crt", content: []byte(certPEM)})
	}
	return publishCertificateFiles(record.CertDir, record, &token, files, func() error {
		if _, running := readRunningNginxPID(paths.pid); !running {
			return nil
		}
		if err := testNginxConfig(paths); err != nil {
			return err
		}
		return signalNginx(paths, "reload")
	})
}

type certificateFile struct {
	name    string
	content []byte // nil removes the file on commit.
}

func publishCertificateFiles(dir string, record CertRecord, token *string, files []certificateFile, reload func() error) error {
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	if token != nil {
		for _, filename := range []string{cloudflareTokenFile, cloudflareDNSTokenFile} {
			var secret []byte
			if filename == cloudflareCredentialFile(record) && record.AutoRenewEnabled {
				secret = []byte(*token)
			}
			files = append(files, certificateFile{name: filename, content: secret})
		}
	}
	files = append(files, certificateFile{name: "record.json", content: data})
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return replaceCertificateFiles(dir, files, reload)
}

func replaceCertificateFiles(dir string, files []certificateFile, reload func() error) error {
	stage, err := os.MkdirTemp(dir, ".cert-stage-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	backups := make(map[string]string, len(files))
	for _, file := range files {
		backup := filepath.Join(stage, file.name+".old")
		err := os.Link(filepath.Join(dir, file.name), backup)
		if err == nil {
			backups[file.name] = backup
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if file.content != nil {
			if err := os.WriteFile(filepath.Join(stage, file.name), file.content, 0o600); err != nil {
				return err
			}
		}
	}
	rollback := func(committed []certificateFile, cause error) error {
		for _, file := range committed {
			path := filepath.Join(dir, file.name)
			if backup, ok := backups[file.name]; ok {
				cause = errors.Join(cause, os.Rename(backup, path))
			} else if err := os.Remove(path); !errors.Is(err, os.ErrNotExist) {
				cause = errors.Join(cause, err)
			}
		}
		return cause
	}
	for i, file := range files {
		path := filepath.Join(dir, file.name)
		var err error
		if file.content == nil {
			err = os.Remove(path)
			if errors.Is(err, os.ErrNotExist) {
				err = nil
			}
		} else {
			err = os.Rename(filepath.Join(stage, file.name), path)
		}
		if err != nil {
			return rollback(files[:i], err)
		}
	}
	if reload != nil {
		if err := reload(); err != nil {
			return rollback(files, err)
		}
	}
	return nil
}
