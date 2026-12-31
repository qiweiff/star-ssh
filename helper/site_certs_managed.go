package main

import (
	"context"
	"errors"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"time"
)

// Only non-credential settings are kept in the certificate record. Cron reads
// the referenced profile again so rotating DNS keys does not require reissue.
type certificateSettings struct {
	Method        string   `json:"method"`
	KeyType       string   `json:"keyType"`
	ACMEAccountID string   `json:"acmeAccountId,omitempty"`
	DNSAccountID  string   `json:"dnsAccountId,omitempty"`
	Directories   []string `json:"directories,omitempty"`
	Script        string   `json:"script,omitempty"`
}

type managedCertRequest struct {
	Name             string              `json:"name"`
	Domains          []string            `json:"domains"`
	CA               string              `json:"ca"`
	HTTPPort         uint16              `json:"httpPort"`
	AutoRenewEnabled bool                `json:"autoRenewEnabled"`
	RenewBeforeDays  uint16              `json:"renewBeforeDays"`
	Settings         certificateSettings `json:"settings"`
	Token            string              `json:"cloudflareToken"`
	OrderID          string              `json:"orderId"`
	clusterID        string
}

type managedCertResult struct {
	ID      string           `json:"id"`
	Manual  *manualChallenge `json:"manual,omitempty"`
	Warning string           `json:"warning,omitempty"`
}

func issueManagedCertificate(req managedCertRequest) (managedCertResult, error) {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	writeACMEProgress("lock", "准备申请证书", "等待其他证书操作完成")
	lock, err := lockCertificateFiles(ctx)
	if err != nil {
		return managedCertResult{}, err
	}
	defer lock.Close()
	name := sanitizeSiteCertsName(req.Name)
	if name != req.Name || len(name) > 128 {
		return managedCertResult{}, errors.New("证书名称无效")
	}
	previous, err := readCertRecord(name)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return managedCertResult{}, err
	}
	record, manual, err := issueManagedLocked(ctx, req, previous, true)
	return managedCertResult{ID: name, Manual: manual, Warning: strings.Trim(strings.Join([]string{record.LastRenewError, record.DeployError}, "；"), "；")}, err
}

// The CA has already issued the certificate. A missing scheduler must not
// discard that certificate or leave a token behind for a disabled job.
func configureManagedRenewal(record *CertRecord, install func() error) {
	writeACMEProgress("auto-renew", "安装自动续期", "注册远端 cron 任务")
	if err := install(); err != nil {
		record.AutoRenewEnabled = false
		record.LastRenewError = "未开启自动续期，安装定时任务失败：" + err.Error()
	}
}

func renewManagedCertificate(previous CertRecord, force bool) (CertRecord, error) {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	lock, err := lockCertificateFiles(ctx)
	if err != nil {
		return previous, err
	}
	defer lock.Close()
	r, err := readCertRecord(previous.Name)
	if err != nil {
		return previous, err
	}
	if !reflect.DeepEqual(previous, r) {
		return r, errors.New("证书或续期设置已发生变化，请重新检查")
	}
	if !force && (!r.AutoRenewEnabled || !certRenewalDue(r, time.Now())) {
		return r, nil
	}
	if r.Settings.Method == "manual" {
		return r, errors.New("手动 DNS 验证请在证书管理中重新申请并添加 TXT 记录")
	}
	ca := r.ACMECA
	if r.CertType == cloudflareOriginCertType {
		ca = "cloudflare-origin"
	}
	req := managedCertRequest{Name: r.Name, Domains: r.Hosts, CA: ca, HTTPPort: r.RenewalHTTPPort,
		AutoRenewEnabled: r.AutoRenewEnabled, RenewBeforeDays: r.RenewBeforeDays, Settings: *r.Settings}
	at := uint64(time.Now().Unix())
	updated, _, err := issueManagedLocked(ctx, req, r, false)
	if err != nil {
		r.LastRenewAttemptAt = &at
		r.LastRenewError = err.Error()
		return r, errors.Join(err, writeCertRecord(r))
	}
	updated.LastRenewAttemptAt = &at
	return updated, writeCertRecord(updated)
}

func managedACME(req managedCertRequest) (PublicIssueOptions, acmeCA, error) {
	options := PublicIssueOptions{Name: req.Name, Domains: req.Domains, CA: req.CA, HTTPPort: req.HTTPPort}
	ca, err := resolveACMECA(req.CA)
	if req.CA == "custom" {
		ca = acmeCA{ID: "custom", Title: "自定义 ACME"}
	} else if err != nil || (req.CA != "letsencrypt" && req.CA != "zerossl") {
		return options, ca, errors.New("请选择证书颁发机构")
	}
	id := req.Settings.ACMEAccountID
	if id != "" {
		a, err := readCertAccount(id)
		if err != nil {
			return options, ca, err
		}
		if a.Kind != "acme" || a.Provider != ca.ID {
			return options, ca, errors.New("ACME 账户与颁发机构不匹配")
		}
		if err := a.validate(); err != nil {
			return options, ca, err
		}
		ca.AccountID = id
		if ca.ID == "custom" {
			ca.DirectoryURL = a.DirectoryURL
			ca.Title = a.Name
		}
		options.Email, options.EABKID, options.EABHMAC = a.Email, a.EABKID, a.EABHMAC
	} else if ca.ID == "custom" {
		return options, ca, errors.New("自定义颁发机构需要选择 ACME 账户")
	}
	options.Email = resolveACMEEmail(options)
	return options, ca, nil
}

func normalizeManagedDomains(domains []string, method string) ([]string, error) {
	if method == "origin" {
		return normalizeOriginDomains(domains)
	}
	if method != "http" {
		return normalizeCertificateDNSNames(domains, 100)
	}
	if len(domains) == 0 || len(domains) > 100 {
		return nil, errors.New("请填写 1 至 100 个域名或 IP")
	}
	var normalized []string
	for _, d := range domains {
		if ip := net.ParseIP(d); ip != nil {
			d = ip.String()
		} else {
			if strings.Contains(d, "*") {
				return nil, errors.New("通配符域名需要使用 DNS 验证")
			}
			names, err := normalizeCertificateDNSNames([]string{d}, 1)
			if err != nil {
				return nil, err
			}
			d = names[0]
		}
		if !slices.Contains(normalized, d) {
			normalized = append(normalized, d)
		}
	}
	return normalized, nil
}

func issueManagedLocked(ctx context.Context, req managedCertRequest, previous CertRecord, install bool) (CertRecord, *manualChallenge, error) {
	var r CertRecord
	s := &req.Settings
	if !slices.Contains([]string{"EC256", "EC384", "RSA2048", "RSA3072", "RSA4096"}, s.KeyType) {
		return r, nil, errors.New("请选择证书密钥算法")
	}
	if req.RenewBeforeDays == 0 {
		req.RenewBeforeDays = defaultRenewBeforeDays
	}
	if req.RenewBeforeDays > 89 {
		return r, nil, errors.New("提前续期天数不能超过 89 天")
	}
	if err := validateCertificateDeployment(s, install && req.OrderID == ""); err != nil {
		return r, nil, err
	}
	domains, err := normalizeManagedDomains(req.Domains, s.Method)
	if err != nil {
		return r, nil, err
	}
	req.Domains = domains
	dir := filepath.Dir(certRecordPath(req.Name))
	r = CertRecord{ID: req.Name, Name: req.Name, Hosts: domains, CertDir: dir, CertPath: filepath.Join(dir, "server.crt"),
		KeyPath: filepath.Join(dir, "server.key"), CertType: "public", Settings: s, ACMECA: req.CA,
		IssuedAt: previous.IssuedAt, AutoRenewEnabled: req.AutoRenewEnabled, RenewBeforeDays: req.RenewBeforeDays}
	if s.Method != "dns" && s.DNSAccountID != "" {
		return r, nil, errors.New("该验证方式不使用 DNS 账户")
	}
	if s.Method != "manual" && req.OrderID != "" {
		return r, nil, errors.New("订单与验证方式不匹配")
	}
	switch s.Method {
	case "origin":
		if req.CA != "cloudflare-origin" || s.KeyType != "EC256" || s.ACMEAccountID != "" {
			return r, nil, errors.New("源站证书的签发设置无效")
		}
		r.CertType = cloudflareOriginCertType
	case "http":
		if req.HTTPPort == 0 {
			return r, nil, errors.New("请输入 HTTP 验证端口")
		}
		r.RenewalHTTPPort = req.HTTPPort
	case "manual":
		if req.AutoRenewEnabled {
			return r, nil, errors.New("手动 DNS 验证不能自动续期")
		}
	case "dns":
		r.CloudflareDNS = s.DNSAccountID == ""
	default:
		return r, nil, errors.New("请指定验证方式")
	}
	token := strings.TrimSpace(req.Token)
	if filename := cloudflareCredentialFile(r); filename != "" {
		if token == "" && previous.AutoRenewEnabled && cloudflareCredentialFile(previous) == filename {
			token, err = readCloudflareToken(dir, filename)
			if err != nil {
				return r, nil, err
			}
		}
		if _, err := parseCloudflareToken([]byte(token)); err != nil {
			return r, nil, err
		}
	} else if token != "" {
		return r, nil, errors.New("当前验证方式不使用 Cloudflare Token")
	}
	if s.Method == "origin" {
		r, err = issueOriginCertificate(ctx, r, token, cloudflareOriginIssuer(), mustNginxPaths(), install && r.AutoRenewEnabled)
		if err != nil {
			return r, nil, err
		}
		return r, nil, nil
	}
	var dns certAccount
	if s.DNSAccountID != "" {
		dns, err = readCertAccount(s.DNSAccountID)
		if err != nil {
			return r, nil, err
		}
		if dns.Kind != "dns" {
			return r, nil, errors.New("请选择 DNS 账户")
		}
		if err := dns.validate(); err != nil {
			return r, nil, err
		}
	}
	options, ca, err := managedACME(req)
	if err != nil {
		return r, nil, err
	}
	r.ACMEEmail = options.Email
	if s.Method == "http" {
		writeACMEProgress("prepare-nginx", "准备 HTTP 验证", "检查远端 Nginx 验证路径")
		if _, err := writeAcmeChallengeConfig(req.Name, domains, req.HTTPPort, true); err != nil {
			return r, nil, err
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 9*time.Minute)
	defer cancel()
	writeACMEProgress("reach-acme", "连接证书颁发机构", ca.Title)
	if err := probeACMEDirectoryURL(acmeHTTPClient(), ca.DirectoryURL); err != nil {
		return r, nil, err
	}
	writeACMEProgress("register-account", "准备 ACME 账户", ca.Title)
	client, err := loadOrCreateACMEClient(ctx, options, ca)
	if err != nil {
		return r, nil, err
	}
	path := finalizationPath(req.Name)
	current, err := currentCertificateDigest(req.Name)
	if err != nil {
		return r, nil, err
	}
	identity := pendingFinalization{Account: string(client.KID), Directory: ca.DirectoryURL, Method: s.Method,
		KeyType: s.KeyType, Hosts: domains, Previous: current, DNSProfile: s.DNSAccountID, ACMEProfile: s.ACMEAccountID, ClusterID: req.clusterID}
	pending, err := loadFinalization(req.Name, identity)
	if err != nil {
		return r, nil, err
	}
	if pending == nil {
		order, err := managedOrder(ctx, client, ca, req)
		if err != nil {
			return r, nil, annotateACMEIssueError(ca, err)
		}
		if s.Method == "http" {
			err = authorizeHTTPOrder(ctx, client, order, req.Name, req.HTTPPort, ca.Title)
		} else {
			var manual *manualChallenge
			manual, err = authorizeManagedDNS(ctx, client, order, req, dns, token, &r.DeployError)
			if manual != nil || err != nil {
				return r, manual, err
			}
		}
		if err != nil {
			return r, nil, err
		}
		identity.Order = order.URI
		pending = &identity
	}
	certPEM, keyPEM, err := pending.finish(ctx, client, path)
	if err != nil {
		return r, nil, annotateACMEIssueError(ca, err)
	}
	cert, err := validateIssuedDNSCertificate(certPEM, keyPEM, domains, time.Now())
	if err != nil {
		return r, nil, err
	}
	if ctx.Err() != nil {
		return r, nil, ctx.Err()
	}
	if install && r.AutoRenewEnabled {
		configureManagedRenewal(&r, installAutoRenewTask)
	}
	expires := uint64(cert.NotAfter.Unix())
	r.ExpiresAt = &expires
	r.UpdatedAt = uint64(time.Now().Unix())
	if r.IssuedAt == 0 {
		r.IssuedAt = r.UpdatedAt
	}
	r.CaCertPath = filepath.Join(dir, "ca.crt")
	pending.Issued = certificateDigest(certPEM)
	r.IssuedDigest = pending.Issued
	if err := pending.save(path); err != nil {
		return r, nil, err
	}
	writeACMEProgress("save", "保存并部署证书", "更新远端证书文件")
	if err := deployManagedCertificate(mustNginxPaths(), r, certPEM, keyPEM, token); err != nil {
		return r, nil, err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		r.DeployError = "证书已签发，未能清理本次签发记录"
	}
	if s.Method == "manual" {
		_ = os.Remove(manualOrderPath(req.Name))
	}
	finishCertificateDeployment(&r)
	writeACMEProgress("done", "签发完成", "证书已保存到远端")
	return r, nil, nil
}
