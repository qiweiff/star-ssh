package main

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/crypto/acme"
)

const defaultRenewBeforeDays uint16 = 30

var zeroSSLEABURL = "https://api.zerossl.com/acme/eab-credentials-email"

type acmeAccountFile struct {
	URI    string `json:"uri"`
	KeyPEM string `json:"keyPem"`
}

type RenewDueResult struct {
	Checked []CertRecord `json:"checked"`
	Renewed []CertRecord `json:"renewed"`
	Failed  []CertRecord `json:"failed"`
}

func issuePublicCertificateFromFlags(args []string) (CertRecord, error) {
	name := flagValue(args, "--name")
	domains := splitCSV(flagValue(args, "--domains"))
	httpPort, err := parseUint16Flag(args, "--http-port")
	if err != nil {
		return CertRecord{}, err
	}
	renewBeforeDays, err := parseUint16Flag(args, "--renew-before-days")
	if err != nil {
		return CertRecord{}, err
	}
	if renewBeforeDays == 0 {
		renewBeforeDays = defaultRenewBeforeDays
	}
	return issuePublicCertificate(PublicIssueOptions{
		Name:             name,
		Domains:          domains,
		HTTPPort:         httpPort,
		Staging:          flagBool(args, "--staging"),
		AutoRenewEnabled: flagBool(args, "--auto-renew"),
		RenewBeforeDays:  renewBeforeDays,
		CA:               flagValue(args, "--ca"),
		Email:            flagValue(args, "--email"),
		EABKID:           flagValue(args, "--eab-kid"),
		EABHMAC:          flagValue(args, "--eab-hmac"),
	})
}

type PublicIssueOptions struct {
	Name             string
	Domains          []string
	HTTPPort         uint16
	Staging          bool
	AutoRenewEnabled bool
	RenewBeforeDays  uint16
	CA               string
	Email            string
	EABKID           string
	EABHMAC          string
	RenewingRecord   *CertRecord
}

type acmeCA struct {
	AccountID    string
	ID           string
	Title        string
	DirectoryURL string
	StagingURL   string
	Website      string
	NeedsEAB     bool
	NeedsEmail   bool
	AutoEAB      bool
	SupportsIP   bool
}

func knownACMECAs() []acmeCA {
	return []acmeCA{
		{
			ID:           "letsencrypt",
			Title:        "Let's Encrypt",
			DirectoryURL: acme.LetsEncryptURL,
			StagingURL:   "https://acme-staging-v02.api.letsencrypt.org/directory",
			Website:      "https://letsencrypt.org",
			SupportsIP:   true,
		},
		{
			ID:           "litessl",
			Title:        "LiteSSL",
			DirectoryURL: "https://acme.litessl.com/acme/v2/directory",
			Website:      "https://litessl.cn",
			NeedsEAB:     true,
			NeedsEmail:   true,
		},
		{
			ID:           "buypass",
			Title:        "Buypass",
			DirectoryURL: "https://api.buypass.com/acme/directory",
			StagingURL:   "https://api.test4.buypass.no/acme/directory",
			Website:      "https://www.buypass.com",
			NeedsEmail:   true,
			SupportsIP:   true,
		},
		{
			ID:           "zerossl",
			Title:        "ZeroSSL",
			DirectoryURL: "https://acme.zerossl.com/v2/DV90",
			Website:      "https://zerossl.com",
			NeedsEAB:     true,
			AutoEAB:      true,
			SupportsIP:   true,
		},
	}
}

func resolveACMECA(id string) (acmeCA, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	switch id {
	case "", "le", "lets-encrypt":
		id = "letsencrypt"
	case "lite", "lite-ssl":
		id = "litessl"
	case "bp":
		id = "buypass"
	case "zero", "zero-ssl":
		id = "zerossl"
	}
	for _, ca := range knownACMECAs() {
		if ca.ID == id {
			return ca, nil
		}
	}
	return acmeCA{}, fmt.Errorf("unsupported ACME CA %q; use letsencrypt, litessl, buypass or zerossl", id)
}

func caDirectoryURL(ca acmeCA, staging bool) string {
	if staging {
		return ca.StagingURL
	}
	return ca.DirectoryURL
}

func acmeAccountFileName(ca acmeCA, staging bool) string {
	if ca.AccountID != "" {
		return "profile-" + ca.AccountID + ".json"
	}
	if staging {
		return ca.ID + "-staging-account.json"
	}
	return ca.ID + "-account.json"
}

func issuePublicCertificate(options PublicIssueOptions) (CertRecord, error) {
	name := sanitizeSiteCertsName(options.Name)
	if name == "" {
		return CertRecord{}, fmt.Errorf("missing --name")
	}
	if len(options.Domains) == 0 {
		return CertRecord{}, fmt.Errorf("missing --domains")
	}
	if options.HTTPPort == 0 {
		return CertRecord{}, fmt.Errorf("missing --http-port")
	}
	if options.RenewBeforeDays == 0 {
		options.RenewBeforeDays = defaultRenewBeforeDays
	}
	ca, err := resolveACMECA(options.CA)
	if err != nil {
		return CertRecord{}, err
	}
	options.CA = ca.ID
	options.Email = resolveACMEEmail(options)
	if options.Staging && strings.TrimSpace(ca.StagingURL) == "" {
		return CertRecord{}, fmt.Errorf("%s does not provide a staging ACME environment", ca.Title)
	}
	for _, domain := range options.Domains {
		if strings.HasPrefix(domain, "*.") {
			return CertRecord{}, fmt.Errorf("通配符证书需要 DNS-01，请选择 Let's Encrypt（Cloudflare DNS）")
		}
		if !ca.SupportsIP && net.ParseIP(domain) != nil {
			return CertRecord{}, fmt.Errorf("%s does not issue certificates for IP addresses", ca.Title)
		}
	}
	if err := requireNewACMEAccountCredentials(options, ca); err != nil {
		return CertRecord{}, err
	}

	record, err := withACMEOperationLock(func() (CertRecord, error) {
		return issuePublicCertificateLocked(name, options, ca)
	})
	if err != nil {
		return CertRecord{}, annotateACMEIssueError(ca, err)
	}
	return record, nil
}

func annotateACMEIssueError(ca acmeCA, err error) error {
	if err == nil || !isACMERateLimited(err) {
		return err
	}
	switch ca.ID {
	case "letsencrypt":
		return fmt.Errorf("%w; Let's Encrypt 对该域名限额已满，请稍后再试或改选 ZeroSSL", err)
	case "zerossl":
		return fmt.Errorf("%w; ZeroSSL 对该域名限额已满，请稍后再试或改选 Let's Encrypt", err)
	default:
		return err
	}
}

func isACMERateLimited(err error) bool {
	if err == nil {
		return false
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "ratelimited") ||
		strings.Contains(text, "rate limited") ||
		strings.Contains(text, "too many certificates")
}

func issuePublicCertificateLocked(name string, options PublicIssueOptions, ca acmeCA) (CertRecord, error) {
	writeACMEProgress("prepare-nginx", "准备验证环境", "正在写入 HTTP-01 配置并重载 helper nginx")
	challenge, err := writeAcmeChallengeConfig(name, options.Domains, options.HTTPPort, true)
	if err != nil {
		return CertRecord{}, err
	}
	if challenge.AttachedTo != "" {
		writeACMEProgress("prepare-nginx", "准备验证环境", "HTTP-01 已挂到现有网站配置 "+filepath.Base(challenge.AttachedTo)+"，续期不再占用独立的 acme-*.conf")
	}
	directoryURL := caDirectoryURL(ca, options.Staging)
	writeACMEProgress("reach-acme", "探测 "+ca.Title, "正在从这台服务器访问 "+ca.Title+" ACME 目录；本机能 ping 通不代表服务器能 HTTPS 访问")
	if err := probeACMEDirectoryURL(acmeHTTPClient(), directoryURL); err != nil {
		return CertRecord{}, err
	}

	certPEM, keyPEM, expiresAt, err := requestACMECertificate(context.Background(), name, options, ca, nil)
	if err != nil {
		return CertRecord{}, err
	}

	now := uint64(time.Now().Unix())
	certDir := filepath.Join(remoteDataDir(), dataLayout.Persistent.Certs, name)
	record := CertRecord{
		ID:               name,
		Name:             name,
		Hosts:            options.Domains,
		CertDir:          certDir,
		KeyPath:          filepath.Join(certDir, "server.key"),
		CertPath:         filepath.Join(certDir, "server.crt"),
		CaCertPath:       filepath.Join(certDir, "ca.crt"),
		CertType:         "public",
		ExpiresAt:        expiresAt,
		IssuedAt:         now,
		UpdatedAt:        now,
		AutoRenewEnabled: options.AutoRenewEnabled,
		RenewBeforeDays:  options.RenewBeforeDays,
		RenewalHTTPPort:  options.HTTPPort,
		ACMEStaging:      options.Staging,
		ACMECA:           ca.ID,
		ACMEEmail:        strings.TrimSpace(options.Email),
	}
	if existing, err := readCertRecord(name); err == nil {
		record.IssuedAt = existing.IssuedAt
	}
	writeACMEProgress("save", "保存并部署证书", "正在把证书写入远端目录")
	if err := deployACMECertificate(record, certPEM, keyPEM, options.RenewingRecord); err != nil {
		return CertRecord{}, err
	}
	if record.AutoRenewEnabled {
		writeACMEProgress("auto-renew", "安装自动续期", "正在安装 cron 定时续期任务")
		if err := installAutoRenewTask(); err != nil {
			record.LastRenewError = "auto renew task install failed: " + err.Error()
			_ = writeHTTPRenewalStatus(record)
		}
	}
	writeACMEProgress("done", "申请完成", "公网证书已签发并部署")
	return record, nil
}

func deployACMECertificate(record CertRecord, certPEM, keyPEM string, renewing *CertRecord) error {
	certLock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return err
	}
	defer certLock.Close()
	if renewing != nil {
		current, err := readCertRecord(renewing.Name)
		if err != nil {
			return err
		}
		if !sameHTTPRecord(current, *renewing) {
			return errors.New("证书或续期设置已更改，将在下次任务重新检查")
		}
	}
	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return err
	}
	defer lock.Close()

	if err := os.MkdirAll(record.CertDir, 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(record.CertPath, []byte(certPEM), 0o600); err != nil {
		return fmt.Errorf("write certificate: %w", err)
	}
	if err := os.WriteFile(record.KeyPath, []byte(keyPEM), 0o600); err != nil {
		return fmt.Errorf("write private key: %w", err)
	}
	if err := os.WriteFile(record.CaCertPath, []byte(certPEM), 0o600); err != nil {
		return fmt.Errorf("write ca certificate bundle: %w", err)
	}
	if err := writeCertRecord(record); err != nil {
		return err
	}
	_, _ = controlNginxLocked(paths, "reload")
	return nil
}

func withACMEOperationLock(run func() (CertRecord, error)) (CertRecord, error) {
	lockPath := filepath.Join(remoteDataDir(), dataLayout.Persistent.ACME, "operation.lock")
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		return CertRecord{}, err
	}
	file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return CertRecord{}, fmt.Errorf("open ACME operation lock: %w", err)
	}
	defer file.Close()
	writeACMEProgress("lock", "等待证书操作锁", "如果上次申请超时，远端 helper 可能还占着锁")
	deadline := time.Now().Add(20 * time.Second)
	for {
		err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			killed := killStaleACMEIssueProcess()
			err = syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
			if err != nil {
				detail := "another certificate operation is still running on this server"
				if killed {
					detail += "; sent SIGTERM to the previous helper process, retry in a few seconds"
				}
				return CertRecord{}, fmt.Errorf("%s", detail)
			}
			break
		}
		writeACMEProgress("lock", "等待证书操作锁", "上次申请可能仍在运行，正在等待锁释放")
		time.Sleep(time.Second)
	}
	defer func() {
		_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
	}()
	if err := writeACMEIssuePID(); err != nil {
		return CertRecord{}, err
	}
	defer removeACMEIssuePID()
	return run()
}

func acmeIssuePIDPath() string {
	return filepath.Join(remoteDataDir(), dataLayout.Persistent.ACME, "issue.pid")
}

func writeACMEIssuePID() error {
	return os.WriteFile(acmeIssuePIDPath(), []byte(strconv.Itoa(os.Getpid())), 0o600)
}

func removeACMEIssuePID() {
	_ = os.Remove(acmeIssuePIDPath())
}

func killStaleACMEIssueProcess() bool {
	data, err := os.ReadFile(acmeIssuePIDPath())
	if err != nil {
		return false
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || pid <= 0 || pid == os.Getpid() {
		return false
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	_ = process.Signal(syscall.SIGTERM)
	time.Sleep(500 * time.Millisecond)
	_ = process.Signal(syscall.SIGKILL)
	return true
}

func renewPublicCertificate(name string, force bool) (CertRecord, error) {
	record, err := readCertRecord(name)
	if err != nil {
		return CertRecord{}, err
	}
	if record.Settings != nil {
		return renewManagedCertificate(record, force)
	}
	if record.CertType == cloudflareOriginCertType {
		return renewOriginCertificate(name, force)
	}
	if record.CloudflareDNS {
		return renewCloudflareDNSCertificate(name, force)
	}
	if record.CertType != "public" {
		return record, fmt.Errorf("only public certificates can be renewed")
	}
	if !force && !certRenewalDue(record, time.Now()) {
		return record, nil
	}
	attemptAt := uint64(time.Now().Unix())
	renewed, err := issuePublicCertificate(PublicIssueOptions{
		Name:             record.Name,
		Domains:          record.Hosts,
		HTTPPort:         record.RenewalHTTPPort,
		Staging:          record.ACMEStaging,
		AutoRenewEnabled: record.AutoRenewEnabled,
		RenewBeforeDays:  record.RenewBeforeDays,
		CA:               record.ACMECA,
		Email:            record.ACMEEmail,
		RenewingRecord:   &record,
	})
	if err != nil {
		record.LastRenewAttemptAt = &attemptAt
		record.LastRenewError = err.Error()
		_ = writeHTTPRenewalStatus(record)
		return record, err
	}
	renewed.LastRenewAttemptAt = &attemptAt
	renewed.LastRenewError = ""
	_ = writeHTTPRenewalStatus(renewed)
	return renewed, nil
}

func sameHTTPRecord(current, previous CertRecord) bool {
	return current.CertType == "public" && !current.CloudflareDNS && current.UpdatedAt == previous.UpdatedAt
}

func writeHTTPRenewalStatus(record CertRecord) error {
	lock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return err
	}
	defer lock.Close()
	current, err := readCertRecord(record.Name)
	if err != nil || !sameHTTPRecord(current, record) {
		return err
	}
	current.LastRenewAttemptAt, current.LastRenewError = record.LastRenewAttemptAt, record.LastRenewError
	return writeCertRecord(current)
}

// Cron writes this result to renew.log. Keep user scripts out of the log.
func renewalSummary(record CertRecord) CertRecord {
	record.Settings = nil
	return record
}

func renewDuePublicCertificates() (RenewDueResult, error) {
	records, err := listCertRecords()
	if err != nil {
		return RenewDueResult{}, err
	}
	result := RenewDueResult{}
	for _, record := range records {
		if (record.CertType != "public" && record.CertType != cloudflareOriginCertType) || !record.AutoRenewEnabled {
			continue
		}
		result.Checked = append(result.Checked, renewalSummary(record))
		if !certRenewalDue(record, time.Now()) {
			continue
		}
		renewed, err := renewPublicCertificate(record.Name, false)
		if err != nil {
			result.Failed = append(result.Failed, renewalSummary(renewed))
			continue
		}
		result.Renewed = append(result.Renewed, renewalSummary(renewed))
	}
	return result, nil
}

func saveAutoRenewConfig(args []string) (CertRecord, error) {
	name := flagValue(args, "--name")
	record, err := readCertRecord(name)
	if err != nil {
		return CertRecord{}, err
	}
	if credentialFile := cloudflareCredentialFile(record); credentialFile != "" {
		return saveCloudflareAutoRenewConfig(name, credentialFile, args)
	}
	if flagBool(args, "--cloudflare-token-stdin") {
		return CertRecord{}, fmt.Errorf("证书类型已更改，请刷新证书列表")
	}
	lock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return CertRecord{}, err
	}
	defer lock.Close()
	record, err = readCertRecord(name)
	if err != nil {
		return CertRecord{}, err
	}
	if cloudflareCredentialFile(record) != "" {
		return CertRecord{}, errors.New("证书的验证方式已更改，请刷新证书列表")
	}
	if record.CertType != "public" {
		return record, fmt.Errorf("only public certificates support auto renew")
	}
	if record.Settings != nil && record.Settings.Method == "manual" && flagBool(args, "--enabled") {
		return record, errors.New("手动 DNS 验证需要重新添加 TXT 记录，不能自动续期")
	}
	if flagBool(args, "--enabled") {
		record.AutoRenewEnabled = true
	}
	if flagBool(args, "--disabled") {
		record.AutoRenewEnabled = false
	}
	if days, err := parseUint16Flag(args, "--renew-before-days"); err != nil {
		return CertRecord{}, err
	} else if days > 0 {
		record.RenewBeforeDays = days
	}
	if port, err := parseUint16Flag(args, "--http-port"); err != nil {
		return CertRecord{}, err
	} else if port > 0 && (record.Settings == nil || record.Settings.Method == "http") {
		record.RenewalHTTPPort = port
	}
	if record.AutoRenewEnabled {
		if err := installAutoRenewTask(); err != nil {
			return record, err
		}
	}
	record.LastRenewError = ""
	record.UpdatedAt = uint64(time.Now().Unix())
	return record, writeCertRecord(record)
}

func certRenewalDue(record CertRecord, now time.Time) bool {
	if record.ExpiresAt == nil {
		return true
	}
	days := record.RenewBeforeDays
	if days == 0 {
		days = defaultRenewBeforeDays
	}
	renewAt := time.Unix(int64(*record.ExpiresAt), 0).Add(-time.Duration(days) * 24 * time.Hour)
	return !now.Before(renewAt)
}

func requestACMECertificate(ctx context.Context, name string, options PublicIssueOptions, ca acmeCA, dns *cloudflareDNSClient) (string, string, *uint64, error) {
	timeout := 10 * time.Minute
	if dns != nil {
		timeout = 8 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	writeACMEProgress("register-account", "连接证书颁发机构", "正在准备 "+ca.Title+" 账号")
	client, err := loadOrCreateACMEClient(ctx, options, ca)
	if err != nil {
		return "", "", nil, err
	}
	order, err := createACMEOrder(ctx, client, ca, options.Domains)
	if err != nil {
		return "", "", nil, err
	}
	if dns != nil {
		err = authorizeCloudflareDNSOrder(ctx, client, order, dns)
	} else {
		err = authorizeHTTPOrder(ctx, client, order, name, options.HTTPPort, ca.Title)
	}
	if err != nil {
		return "", "", nil, err
	}
	return finalizeACMEOrder(ctx, client, order, options.Domains, ca.Title, "EC256")
}

func finalizeACMEOrder(ctx context.Context, client *acme.Client, order *acme.Order, domains []string, title, keyType string) (string, string, *uint64, error) {
	writeACMEProgress("wait-order", "等待订单就绪", "正在等待 ACME 订单进入可签发状态")
	var err error
	order, err = client.WaitOrder(ctx, order.URI)
	if err != nil {
		return "", "", nil, fmt.Errorf("wait ACME order: %w", err)
	}
	if order.Status != acme.StatusReady && order.Status != acme.StatusValid {
		return "", "", nil, fmt.Errorf("unexpected ACME order status: %s", order.Status)
	}
	keyPEM, csrDER, err := createCertificateCSR(domains, keyType)
	if err != nil {
		return "", "", nil, err
	}
	writeACMEProgress("finalize", "签发并下载证书", "正在向 "+title+" 提交 CSR 并下载证书")
	derChain, _, err := client.CreateOrderCert(ctx, order.FinalizeURL, csrDER, true)
	if err != nil {
		return "", "", nil, fmt.Errorf("finalize ACME order: %w", err)
	}
	certPEM := pemEncodeChain(derChain)
	return certPEM, keyPEM, certNotAfterFromPEM(certPEM), nil
}

func authorizeHTTPOrder(ctx context.Context, client *acme.Client, order *acme.Order, name string, port uint16, issuer string) error {
	for _, url := range order.AuthzURLs {
		authz, err := client.GetAuthorization(ctx, url)
		if err != nil {
			return fmt.Errorf("read ACME authorization: %w", err)
		}
		if authz.Status == acme.StatusValid {
			continue
		}
		if authz.Status != acme.StatusPending {
			return fmt.Errorf("ACME authorization for %s is %s", authz.Identifier.Value, authz.Status)
		}
		challenge := acmeChallenge(authz, "http-01")
		if challenge == nil {
			return fmt.Errorf("no HTTP-01 challenge for %s", authz.Identifier.Value)
		}
		response, err := client.HTTP01ChallengeResponse(challenge.Token)
		if err != nil {
			return fmt.Errorf("create HTTP-01 challenge response: %w", err)
		}
		writeACMEProgress("write-challenge", "写入验证文件", "正在为 "+authz.Identifier.Value+" 放置 HTTP-01 挑战文件")
		if _, err := writeAcmeChallenge(name, challenge.Token, response, false); err != nil {
			return err
		}
		defer clearAcmeChallenge(name, challenge.Token)
		verifyHost := authz.Identifier.Value
		writeACMEProgress("verify-local", "本机验证预检", "正在检查 helper nginx 是否能提供 "+verifyHost+" 的验证文件")
		if err := verifyLocalHTTP01Challenge(verifyHost, port, challenge.Token, response); err != nil {
			return err
		}
		writeACMEProgress("verify-public", "公网验证预检", "正在从公网访问 http://"+verifyHost+"/.well-known/acme-challenge/")
		if err := verifyPublicHTTP01Challenge(verifyHost, port, challenge.Token, response); err != nil {
			return err
		}
		writeACMEProgress("submit-challenge", "提交验证请求", "正在通知 "+issuer+" 检查 "+verifyHost)
		if _, err := client.Accept(ctx, challenge); err != nil {
			return fmt.Errorf("submit ACME challenge: %w", err)
		}
		writeACMEProgress("wait-auth", "等待验证结果", issuer+" 正在查询 "+verifyHost+" 的验证文件")
		authz, err = client.WaitAuthorization(ctx, authz.URI)
		if err != nil {
			return fmt.Errorf("wait ACME authorization: %w", err)
		}
		if authz.Status != acme.StatusValid {
			return fmt.Errorf("ACME authorization for %s is %s", authz.Identifier.Value, authz.Status)
		}
	}
	return nil
}

func formatACMEProgress(step, title, detail string) string {
	payload, err := json.Marshal(map[string]string{
		"step":   step,
		"title":  title,
		"detail": detail,
	})
	if err != nil {
		return ""
	}
	return "starssh-progress:" + string(payload)
}

func writeACMEProgress(step, title, detail string) {
	line := formatACMEProgress(step, title, detail)
	if line == "" {
		return
	}
	_, _ = fmt.Fprintln(os.Stderr, line)
}

func createACMEOrder(ctx context.Context, client *acme.Client, ca acmeCA, domains []string) (*acme.Order, error) {
	const attempts = 3
	var lastErr error
	for attempt := 1; attempt <= attempts; attempt++ {
		detail := "正在向 " + ca.Title + " 为 " + strings.Join(domains, ", ") + " 提交 newOrder"
		if attempt > 1 {
			detail = fmt.Sprintf("第 %d/%d 次尝试：上次等待 %s 响应头超时，正在重新提交 newOrder", attempt, attempts, ca.Title)
		}
		writeACMEProgress("create-order", "创建证书订单", detail)
		orderCtx, cancel := context.WithTimeout(ctx, 3*time.Minute)
		order, err := client.AuthorizeOrder(orderCtx, acmeIDs(domains))
		cancel()
		if err == nil {
			return order, nil
		}
		lastErr = err
		if !isACMETemporaryNetError(err) || attempt == attempts {
			break
		}
		time.Sleep(time.Duration(attempt) * 2 * time.Second)
	}
	return nil, fmt.Errorf("create ACME order: %w", lastErr)
}

func isACMETemporaryNetError(err error) bool {
	if err == nil {
		return false
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "timeout") ||
		strings.Contains(text, "temporary") ||
		strings.Contains(text, "connection reset") ||
		strings.Contains(text, "connection refused") ||
		strings.Contains(text, "broken pipe") ||
		strings.Contains(text, "tls handshake") ||
		strings.Contains(text, "eof")
}

func acmeIDs(domains []string) []acme.AuthzID {
	ids := make([]acme.AuthzID, 0, len(domains))
	for _, domain := range domains {
		if net.ParseIP(domain) != nil {
			ids = append(ids, acme.AuthzID{Type: "ip", Value: domain})
		} else {
			ids = append(ids, acme.AuthzID{Type: "dns", Value: domain})
		}
	}
	return ids
}

func acmeChallenge(authz *acme.Authorization, kind string) *acme.Challenge {
	for _, challenge := range authz.Challenges {
		if challenge.Type == kind {
			return challenge
		}
	}
	return nil
}

var acmeHTTPClient = newACMEHTTPClient

func newACMEHTTPClient() *http.Client {
	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	return &http.Client{
		Timeout: 60 * time.Second,
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
				return dialer.DialContext(ctx, "tcp4", addr)
			},
			ForceAttemptHTTP2:     false,
			TLSNextProto:          map[string]func(string, *tls.Conn) http.RoundTripper{},
			DisableKeepAlives:     true,
			MaxIdleConns:          10,
			IdleConnTimeout:       30 * time.Second,
			TLSHandshakeTimeout:   15 * time.Second,
			ExpectContinueTimeout: 0,
			ResponseHeaderTimeout: 45 * time.Second,
		},
	}
}

func acmeRetryBackoff(n int, _ *http.Request, resp *http.Response) time.Duration {
	if resp == nil || n >= 2 {
		return 0
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		return 0
	}
	return time.Second
}

func probeACMEDirectoryURL(client *http.Client, directoryURL string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, directoryURL, nil)
	if err != nil {
		return err
	}
	request.Header.Set("User-Agent", "star-ssh-helper")
	response, err := client.Do(request)
	if err != nil {
		return fmt.Errorf("this server cannot reach %s over HTTPS within 20s (ICMP ping from another machine is not enough): %w", directoryURL, err)
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64*1024))
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("ACME directory %s returned HTTP %d", directoryURL, response.StatusCode)
	}
	return nil
}

func loadOrCreateACMEClient(ctx context.Context, options PublicIssueOptions, ca acmeCA) (*acme.Client, error) {
	path := acmeAccountPath(ca, options.Staging)
	lock, err := lockCertificateOperation(ctx, path+".lock")
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	account, key, err := readACMEAccount(path)
	if err != nil {
		key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			return nil, fmt.Errorf("generate ACME account key: %w", err)
		}
	}
	client := &acme.Client{
		Key:          key,
		DirectoryURL: caDirectoryURL(ca, options.Staging),
		UserAgent:    "star-ssh-helper",
		HTTPClient:   acmeHTTPClient(),
		RetryBackoff: acmeRetryBackoff,
	}
	if account.URI == "" {
		acct, err := newACMEAccount(options, ca)
		if err != nil {
			return nil, err
		}
		if ca.AutoEAB && acct.ExternalAccountBinding == nil {
			writeACMEProgress("register-account", "连接证书颁发机构", "正在向 "+ca.Title+" 自动注册账号")
			eab, err := fetchZeroSSLEAB(options.Email)
			if err != nil {
				return nil, err
			}
			acct.ExternalAccountBinding = eab
		}
		registered, err := client.Register(ctx, acct, acme.AcceptTOS)
		if err != nil && !errors.Is(err, acme.ErrAccountAlreadyExists) {
			return nil, fmt.Errorf("register ACME account with %s: %w", ca.Title, err)
		}
		if registered != nil && registered.URI != "" {
			account.URI = registered.URI
		} else if client.KID != "" {
			account.URI = string(client.KID)
		}
		if account.URI == "" {
			return nil, fmt.Errorf("register ACME account with %s: missing account URL", ca.Title)
		}
		ecdsaKey, ok := key.(*ecdsa.PrivateKey)
		if !ok {
			return nil, fmt.Errorf("ACME account key is not ECDSA")
		}
		if err := writeACMEAccount(path, account, ecdsaKey); err != nil {
			return nil, err
		}
	}
	client.KID = acme.KeyID(account.URI)
	return client, nil
}

func requireNewACMEAccountCredentials(options PublicIssueOptions, ca acmeCA) error {
	if _, err := os.Stat(acmeAccountPath(ca, options.Staging)); err == nil {
		return nil
	}
	_, err := newACMEAccount(options, ca)
	return err
}

func resolveACMEEmail(options PublicIssueOptions) string {
	if email := strings.TrimSpace(options.Email); email != "" {
		return email
	}
	for _, domain := range options.Domains {
		domain = strings.TrimSpace(domain)
		if domain == "" || net.ParseIP(domain) != nil || strings.HasPrefix(domain, "*.") {
			continue
		}
		return "acme@" + domain
	}
	return ""
}

func newACMEAccount(options PublicIssueOptions, ca acmeCA) (*acme.Account, error) {
	email := resolveACMEEmail(options)
	if ca.NeedsEmail && email == "" {
		return nil, fmt.Errorf("%s requires --email to register an ACME account", ca.Title)
	}
	eab, err := parseExternalAccountBinding(options.EABKID, options.EABHMAC)
	if err != nil {
		return nil, err
	}
	if ca.NeedsEAB && eab == nil && !ca.AutoEAB {
		return nil, fmt.Errorf("%s requires External Account Binding; create EAB KID and HMAC at %s, then pass --eab-kid and --eab-hmac", ca.Title, ca.Website)
	}
	acct := &acme.Account{ExternalAccountBinding: eab}
	if email != "" {
		acct.Contact = []string{"mailto:" + email}
	}
	return acct, nil
}

func fetchZeroSSLEAB(email string) (*acme.ExternalAccountBinding, error) {
	email = strings.TrimSpace(email)
	if email == "" {
		return nil, fmt.Errorf("ZeroSSL automatic account registration needs a contact email")
	}
	form := url.Values{"email": {email}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, zeroSSLEABURL, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("User-Agent", "star-ssh-helper")
	response, err := acmeHTTPClient().Do(request)
	if err != nil {
		return nil, fmt.Errorf("request ZeroSSL EAB credentials: %w", err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 64*1024))
	if err != nil {
		return nil, fmt.Errorf("read ZeroSSL EAB response: %w", err)
	}
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("ZeroSSL EAB API returned HTTP %d", response.StatusCode)
	}
	var parsed struct {
		Success any    `json:"success"`
		KID     string `json:"eab_kid"`
		HMAC    string `json:"eab_hmac_key"`
		Error   string `json:"error"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, fmt.Errorf("parse ZeroSSL EAB response: %w", err)
	}
	if !zeroSSLSuccess(parsed.Success) || parsed.KID == "" || parsed.HMAC == "" {
		detail := strings.TrimSpace(parsed.Error)
		if detail == "" {
			detail = "missing EAB credentials"
		}
		return nil, fmt.Errorf("ZeroSSL EAB API: %s", detail)
	}
	return parseExternalAccountBinding(parsed.KID, parsed.HMAC)
}

func zeroSSLSuccess(value any) bool {
	switch typed := value.(type) {
	case bool:
		return typed
	case float64:
		return typed != 0
	case string:
		return typed == "1" || strings.EqualFold(typed, "true")
	default:
		return false
	}
}

func parseExternalAccountBinding(kid, hmac string) (*acme.ExternalAccountBinding, error) {
	kid = strings.TrimSpace(kid)
	hmac = strings.TrimSpace(hmac)
	if kid == "" && hmac == "" {
		return nil, nil
	}
	if kid == "" || hmac == "" {
		return nil, fmt.Errorf("EAB requires both --eab-kid and --eab-hmac")
	}
	key, err := decodeEABHMAC(hmac)
	if err != nil {
		return nil, err
	}
	return &acme.ExternalAccountBinding{KID: kid, Key: key}, nil
}

func decodeEABHMAC(value string) ([]byte, error) {
	value = strings.TrimSpace(value)
	encodings := []*base64.Encoding{
		base64.RawURLEncoding,
		base64.URLEncoding,
		base64.RawStdEncoding,
		base64.StdEncoding,
	}
	var lastErr error
	for _, encoding := range encodings {
		key, err := encoding.DecodeString(value)
		if err == nil && len(key) > 0 {
			return key, nil
		}
		lastErr = err
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("empty key")
	}
	return nil, fmt.Errorf("decode EAB HMAC: %w", lastErr)
}

func readACMEAccount(path string) (acmeAccountFile, crypto.Signer, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return acmeAccountFile{}, nil, err
	}
	var account acmeAccountFile
	if err := json.Unmarshal(data, &account); err != nil {
		return acmeAccountFile{}, nil, err
	}
	block, _ := pem.Decode([]byte(account.KeyPEM))
	if block == nil {
		return acmeAccountFile{}, nil, fmt.Errorf("missing ACME account key PEM")
	}
	key, err := x509.ParseECPrivateKey(block.Bytes)
	if err != nil {
		return acmeAccountFile{}, nil, err
	}
	return account, key, nil
}

func writeACMEAccount(path string, account acmeAccountFile, key *ecdsa.PrivateKey) error {
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return err
	}
	account.KeyPEM = string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}))
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(account, "", "  ")
	if err != nil {
		return err
	}
	return writeAtomicFile(path, data, 0o600)
}

func acmeAccountPath(ca acmeCA, staging bool) string {
	return filepath.Join(remoteDataDir(), dataLayout.Persistent.ACME, "accounts", acmeAccountFileName(ca, staging))
}

func createPublicCertCSR(domains []string) (string, []byte, error) {
	return createCertificateCSR(domains, "EC256")
}

func createCertificateCSR(domains []string, keyType string) (string, []byte, error) {
	var key crypto.Signer
	var err error
	switch keyType {
	case "EC256":
		key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	case "EC384":
		key, err = ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	case "RSA2048", "RSA3072", "RSA4096":
		bits, _ := strconv.Atoi(keyType[3:])
		key, err = rsa.GenerateKey(rand.Reader, bits)
	default:
		return "", nil, errors.New("不支持的证书密钥算法")
	}
	if err != nil {
		return "", nil, fmt.Errorf("generate certificate key: %w", err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return "", nil, fmt.Errorf("marshal certificate key: %w", err)
	}
	dnsNames := []string{}
	ipAddresses := []net.IP{}
	for _, domain := range domains {
		if ip := net.ParseIP(domain); ip != nil {
			ipAddresses = append(ipAddresses, ip)
		} else {
			dnsNames = append(dnsNames, domain)
		}
	}
	request := &x509.CertificateRequest{
		Subject:     pkix.Name{CommonName: domains[0]},
		DNSNames:    dnsNames,
		IPAddresses: ipAddresses,
	}
	csrDER, err := x509.CreateCertificateRequest(rand.Reader, request, key)
	if err != nil {
		return "", nil, fmt.Errorf("create certificate CSR: %w", err)
	}
	keyPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}))
	return keyPEM, csrDER, nil
}

func pemEncodeChain(derChain [][]byte) string {
	var builder strings.Builder
	for _, der := range derChain {
		_ = pem.Encode(&builder, &pem.Block{Type: "CERTIFICATE", Bytes: der})
	}
	return builder.String()
}

func certNotAfterFromPEM(certPEM string) *uint64 {
	block, _ := pem.Decode([]byte(certPEM))
	if block == nil {
		return nil
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil
	}
	value := uint64(cert.NotAfter.Unix())
	return &value
}

func verifyLocalHTTP01Challenge(host string, httpPort uint16, token string, expected string) error {
	if err := checkHTTPChallengePort(mustNginxPaths(), httpPort); err != nil {
		return err
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/.well-known/acme-challenge/%s", httpPort, token)
	status, body, err := requestHTTP01Challenge(url, host)
	if err != nil {
		return fmt.Errorf("无法连接本机 Nginx 验证入口 127.0.0.1:%d（%s）：%w", httpPort, host, err)
	}
	if status != http.StatusOK {
		return fmt.Errorf("本机 HTTP 验证失败（%s，端口 %d），返回 HTTP %d。请检查该域名的 server_name、listen 和验证目录配置。", host, httpPort, status)
	}
	if strings.TrimSpace(body) != expected {
		return fmt.Errorf("本机 HTTP 验证失败（%s，端口 %d），返回的验证文件内容不匹配", host, httpPort)
	}
	return nil
}

func verifyPublicHTTP01Challenge(host string, httpPort uint16, token string, expected string) error {
	url := fmt.Sprintf("http://%s/.well-known/acme-challenge/%s", host, token)
	status, body, err := requestHTTP01Challenge(url, host)
	if err != nil {
		return fmt.Errorf("could not request ACME challenge from %s: %w", host, err)
	}
	if status != http.StatusOK {
		return fmt.Errorf("ACME challenge preflight returned %d %s from %s. Helper nginx served the challenge locally on 127.0.0.1:%d, so this is an outer nginx/OpenResty forwarding issue. Forward /.well-known/acme-challenge/ to http://127.0.0.1:%d without a trailing slash, and preserve Host with `proxy_set_header Host $host;`. Response body: %s", status, http.StatusText(status), url, httpPort, httpPort, shortHTTPBody(body))
	}
	if strings.TrimSpace(body) != expected {
		return fmt.Errorf("ACME challenge preflight content mismatch from %s. Helper nginx served the correct content locally on 127.0.0.1:%d, so check whether outer nginx/OpenResty rewrites the path or Host header. Response body: %s", url, httpPort, shortHTTPBody(body))
	}
	return nil
}

func requestHTTP01Challenge(url string, host string) (int, string, error) {
	client := http.Client{Timeout: 8 * time.Second}
	request, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return 0, "", err
	}
	request.Host = host
	response, err := client.Do(request)
	if err != nil {
		return 0, "", err
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	return response.StatusCode, string(body), nil
}

func shortHTTPBody(body string) string {
	body = strings.TrimSpace(body)
	if body == "" {
		return "<empty>"
	}
	if len(body) > 180 {
		return body[:180] + "..."
	}
	return body
}

func installAutoRenewTask() error {
	if err := os.MkdirAll(filepath.Join(remoteDataDir(), dataLayout.Persistent.ACME), 0o700); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return fmt.Errorf("安装自动续期任务需要 root 权限")
	}
	content := fmt.Sprintf("SHELL=/bin/sh\nPATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n17 3 * * * root %s site-certs cert renew-due --scheduled\n", helperBinPath())
	return writeAtomicFile("/etc/cron.d/star-ssh-cert-renew", []byte(content), 0o644)
}

func openRenewalLog() (*os.File, error) {
	dir, err := managedDataDirectory(remoteDataDir(), dataLayout.Persistent.ACME, true)
	if err != nil {
		return nil, err
	}
	return os.OpenFile(filepath.Join(dir, "renew.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND|syscall.O_NOFOLLOW, 0600)
}
