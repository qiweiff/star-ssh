package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/crypto/acme"
)

const cloudflareDNSAPI = "https://api.cloudflare.com/client/v4"

var publicChallengeDNSResolvers = [...]string{
	"https://1.1.1.1/dns-query",
	"https://dns.google/resolve",
}

type cloudflareDNSClient struct {
	http        *http.Client
	endpoint    string
	token       string
	zones       map[string]cloudflareDNSZone
	lookupCNAME func(context.Context, string) (string, error)
	lookupTXT   func(context.Context, string, string) ([]string, error)
}

type cloudflareDNSZone struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	NameServers []string `json:"name_servers"`
}

type cloudflareChallengeRecord struct {
	zone    cloudflareDNSZone
	id      string
	name    string
	content string
}

func newCloudflareDNSClient(token string) *cloudflareDNSClient {
	return &cloudflareDNSClient{
		http: cloudflareHTTPClient(), endpoint: cloudflareDNSAPI, token: token,
		zones: make(map[string]cloudflareDNSZone), lookupCNAME: net.DefaultResolver.LookupCNAME,
		lookupTXT: lookupChallengeTXT,
	}
}

func (dns *cloudflareDNSClient) call(ctx context.Context, method, path string, body, result any) error {
	var data []byte
	if body != nil {
		var err error
		data, err = json.Marshal(body)
		if err != nil {
			return err
		}
	}
	request, err := http.NewRequestWithContext(ctx, method, dns.endpoint+path, bytes.NewReader(data))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+dns.token)
	request.Header.Set("Content-Type", "application/json")
	response, err := dns.http.Do(request)
	if err != nil {
		return fmt.Errorf("连接 Cloudflare DNS API：%s", dns.redact(err.Error()))
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
		return fmt.Errorf("Cloudflare 拒绝访问（HTTP %d）。请检查 Token 的 Zone → DNS → Edit、Zone → Zone → Read 权限和域名范围", response.StatusCode)
	}
	if method == http.MethodDelete && response.StatusCode == http.StatusNotFound {
		return nil
	}
	var envelope struct {
		Success bool            `json:"success"`
		Result  json.RawMessage `json:"result"`
		Errors  []struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"errors"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&envelope); err != nil {
		return fmt.Errorf("Cloudflare DNS API 返回无法解析的数据（HTTP %d）", response.StatusCode)
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 || !envelope.Success {
		if len(envelope.Errors) > 0 {
			first := envelope.Errors[0]
			return fmt.Errorf("Cloudflare DNS API（HTTP %d，错误 %d）：%s", response.StatusCode, first.Code, dns.redact(first.Message))
		}
		return fmt.Errorf("Cloudflare DNS API 失败（HTTP %d）", response.StatusCode)
	}
	if result != nil {
		return json.Unmarshal(envelope.Result, result)
	}
	return nil
}

func (dns *cloudflareDNSClient) redact(message string) string {
	return strings.ReplaceAll(message, dns.token, "[已隐藏]")
}

func (dns *cloudflareDNSClient) zoneForName(ctx context.Context, name string) (cloudflareDNSZone, error) {
	for suffix := name; strings.Contains(suffix, "."); {
		if zone, cached := dns.zones[suffix]; cached {
			if zone.ID != "" {
				return zone, nil
			}
		} else {
			query := url.Values{"name": {suffix}, "status": {"active"}}
			var zones []cloudflareDNSZone
			if err := dns.call(ctx, http.MethodGet, "/zones?"+query.Encode(), nil, &zones); err != nil {
				return cloudflareDNSZone{}, err
			}
			for _, zone := range zones {
				if zone.ID != "" && strings.EqualFold(zone.Name, suffix) {
					dns.zones[suffix] = zone
					return zone, nil
				}
			}
			dns.zones[suffix] = cloudflareDNSZone{}
		}
		_, suffix, _ = strings.Cut(suffix, ".")
	}
	return cloudflareDNSZone{}, fmt.Errorf("找不到 %s 所属的 Cloudflare DNS 区域。请检查该区域是否已启用，以及 Token 是否包含该区域和 Zone → Zone → Read 权限", name)
}

func (dns *cloudflareDNSClient) challengeZone(ctx context.Context, hostname string) (string, cloudflareDNSZone, error) {
	name := "_acme-challenge." + strings.TrimPrefix(hostname, "*.")
	alias, err := dns.lookupCNAME(ctx, name+".")
	if err != nil {
		var dnsErr *net.DNSError
		if !errors.As(err, &dnsErr) || !dnsErr.IsNotFound {
			return "", cloudflareDNSZone{}, fmt.Errorf("查询 %s 的 CNAME：%w", name, err)
		}
	}
	if alias != "" {
		name = strings.ToLower(strings.TrimSuffix(alias, "."))
	}
	// A challenge label is normally a record within a zone. The delegated target can also be a zone apex.
	zoneName := strings.TrimPrefix(name, "_acme-challenge.")
	zone, err := dns.zoneForName(ctx, zoneName)
	return name, zone, err
}

func (dns *cloudflareDNSClient) verifyAccess(ctx context.Context, domains []string) error {
	checkedZones := make(map[string]bool)
	for _, domain := range domains {
		_, zone, err := dns.challengeZone(ctx, domain)
		if err != nil {
			return fmt.Errorf("定位 %s 的 DNS 验证区域：%w", domain, err)
		}
		if checkedZones[zone.ID] {
			continue
		}
		// DNS Write also grants list access. Use a read-only request to test the zone scope.
		path := dnsRecordsPath(zone.ID) + "?per_page=1"
		if err := dns.call(ctx, http.MethodGet, path, nil, nil); err != nil {
			return fmt.Errorf("读取 %s 的 DNS 记录（%s）：%w", zone.Name, domain, err)
		}
		checkedZones[zone.ID] = true
	}
	return nil
}

func (dns *cloudflareDNSClient) publish(ctx context.Context, hostname, value string) (cloudflareChallengeRecord, error) {
	name, zone, err := dns.challengeZone(ctx, hostname)
	if err != nil {
		return cloudflareChallengeRecord{}, err
	}
	body := struct {
		Type    string `json:"type"`
		Name    string `json:"name"`
		Content string `json:"content"`
		TTL     int    `json:"ttl"`
	}{"TXT", name, strconv.Quote(value), 60}
	var created struct {
		ID string `json:"id"`
	}
	if err := dns.call(ctx, http.MethodPost, dnsRecordsPath(zone.ID), body, &created); err != nil {
		return cloudflareChallengeRecord{}, fmt.Errorf("创建 %s 的 TXT 记录：%w", name, err)
	}
	if created.ID == "" {
		return cloudflareChallengeRecord{}, fmt.Errorf("Cloudflare 未返回 %s 的 TXT 记录 ID", name)
	}
	return cloudflareChallengeRecord{zone: zone, id: created.ID, name: name, content: value}, nil
}

func dnsRecordsPath(zoneID string) string {
	return "/zones/" + url.PathEscape(zoneID) + "/dns_records"
}

func (dns *cloudflareDNSClient) cleanup(records []cloudflareChallengeRecord) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	for _, record := range records {
		path := dnsRecordsPath(record.zone.ID) + "/" + url.PathEscape(record.id)
		err := dns.call(ctx, http.MethodDelete, path, nil, nil)
		if err != nil && ctx.Err() == nil {
			err = dns.call(ctx, http.MethodDelete, path, nil, nil)
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "清理 Cloudflare TXT 记录 %s（ID %s）失败：%v\n", record.name, record.id, err)
		}
	}
}

func lookupChallengeTXT(ctx context.Context, name, server string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if server == "" {
		return net.DefaultResolver.LookupTXT(ctx, name)
	}
	resolver := net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort(server, "53"))
		},
	}
	return resolver.LookupTXT(ctx, name)
}

func (dns *cloudflareDNSClient) lookupPublicTXT(ctx context.Context, name, endpoint string) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	query := url.Values{"name": {name}, "type": {"TXT"}}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"?"+query.Encode(), nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Accept", "application/dns-json")
	response, err := dns.http.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("public DNS HTTP status %d", response.StatusCode)
	}
	var result struct {
		Status int `json:"Status"`
		Answer []struct {
			Name string `json:"name"`
			Type int    `json:"type"`
			Data string `json:"data"`
		} `json:"Answer"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 64<<10)).Decode(&result); err != nil {
		return nil, err
	}
	if result.Status != 0 {
		return nil, fmt.Errorf("public DNS response code %d", result.Status)
	}
	owner := strings.TrimSuffix(name, ".")
	var values []string
	for _, answer := range result.Answer {
		if answer.Type != 16 || !strings.EqualFold(strings.TrimSuffix(answer.Name, "."), owner) {
			continue
		}
		// An ACME TXT value fits in one DNS character-string. DoH APIs may quote it.
		value := answer.Data
		if unquoted, err := strconv.Unquote(value); err == nil {
			value = unquoted
		}
		values = append(values, value)
	}
	return values, nil
}

func (dns *cloudflareDNSClient) challengeTXTVisible(ctx context.Context, record cloudflareChallengeRecord, server string) bool {
	name := record.name + "."
	if server != "" {
		values, err := dns.lookupTXT(ctx, name, server)
		if err == nil && len(values) > 0 {
			return slices.Contains(values, record.content)
		}
	}
	// HTTPS also works when the SSH host cannot reach external DNS servers on port 53.
	for _, endpoint := range publicChallengeDNSResolvers {
		if ctx.Err() != nil {
			return false
		}
		values, err := dns.lookupPublicTXT(ctx, name, endpoint)
		if err == nil && slices.Contains(values, record.content) {
			return true
		}
	}
	values, err := dns.lookupTXT(ctx, name, "")
	return err == nil && slices.Contains(values, record.content)
}

func (dns *cloudflareDNSClient) waitForTXT(ctx context.Context, records []cloudflareChallengeRecord) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	for _, record := range records {
		servers := record.zone.NameServers
		if len(servers) == 0 {
			servers = []string{""}
		}
		for _, server := range servers {
			for {
				if dns.challengeTXTVisible(ctx, record, server) {
					break
				}
				select {
				case <-ctx.Done():
					return fmt.Errorf("等待 %s 的 DNS TXT 记录生效：%w", record.name, ctx.Err())
				case <-time.After(3 * time.Second):
				}
			}
		}
	}
	return nil
}

type dns01ACMEClient interface {
	GetAuthorization(context.Context, string) (*acme.Authorization, error)
	DNS01ChallengeRecord(string) (string, error)
	Accept(context.Context, *acme.Challenge) (*acme.Challenge, error)
	WaitAuthorization(context.Context, string) (*acme.Authorization, error)
}

func authorizeCloudflareDNSOrder(ctx context.Context, client dns01ACMEClient, order *acme.Order, dns *cloudflareDNSClient) error {
	type pendingChallenge struct {
		authz     *acme.Authorization
		challenge *acme.Challenge
	}
	var pending []pendingChallenge
	var records []cloudflareChallengeRecord
	defer func() { dns.cleanup(records) }()
	for _, authzURL := range order.AuthzURLs {
		authz, err := client.GetAuthorization(ctx, authzURL)
		if err != nil {
			return fmt.Errorf("读取 ACME 授权：%w", err)
		}
		if authz.Status == acme.StatusValid {
			continue
		}
		challenge := acmeChallenge(authz, "dns-01")
		if authz.Status != acme.StatusPending || challenge == nil {
			return fmt.Errorf("%s 没有待完成的 DNS-01 验证：%s", authz.Identifier.Value, authz.Status)
		}
		value, err := client.DNS01ChallengeRecord(challenge.Token)
		if err != nil {
			return err
		}
		writeACMEProgress("write-dns", "添加 DNS 验证记录", "正在为 "+authz.Identifier.Value+" 添加临时 TXT 记录")
		record, err := dns.publish(ctx, authz.Identifier.Value, value)
		if err != nil {
			return err
		}
		records = append(records, record)
		pending = append(pending, pendingChallenge{authz, challenge})
	}
	if len(pending) == 0 {
		return nil
	}
	writeACMEProgress("wait-dns", "等待 DNS 生效", "正在查询本次申请的 TXT 记录")
	if err := dns.waitForTXT(ctx, records); err != nil {
		return err
	}
	writeACMEProgress("submit-challenge", "提交验证请求", "正在通知 Let's Encrypt 检查 TXT 记录")
	for _, item := range pending {
		if _, err := client.Accept(ctx, item.challenge); err != nil {
			return fmt.Errorf("提交 %s 的 DNS-01 验证：%w", item.authz.Identifier.Value, err)
		}
	}
	writeACMEProgress("wait-auth", "等待验证结果", "Let's Encrypt 正在验证域名")
	for _, item := range pending {
		authz, err := client.WaitAuthorization(ctx, item.authz.URI)
		if err != nil {
			return fmt.Errorf("验证 %s 的 DNS TXT 记录：%w", item.authz.Identifier.Value, err)
		}
		if authz.Status != acme.StatusValid {
			return fmt.Errorf("%s 的 DNS 验证状态为 %s", item.authz.Identifier.Value, authz.Status)
		}
	}
	return nil
}

func issueCloudflareDNSCertificateFromFlags(args []string) (CertRecord, error) {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	name := flagValue(args, "--name")
	if name == "" {
		return CertRecord{}, errors.New("请输入证书名称")
	}
	domains, err := normalizeCertificateDNSNames(splitCSV(flagValue(args, "--domains")), 100)
	if err != nil {
		return CertRecord{}, err
	}
	days, err := parseUint16Flag(args, "--renew-before-days")
	if err != nil {
		return CertRecord{}, err
	}
	if days == 0 {
		days = defaultRenewBeforeDays
	}
	if days > 89 {
		return CertRecord{}, errors.New("提前续期天数不能超过 89 天")
	}
	token, err := cloudflareTokenFromFlags(args)
	if err != nil {
		return CertRecord{}, err
	}
	writeACMEProgress("lock", "等待证书操作锁", "正在等待当前证书操作完成")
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
	if token == "" && previous.CloudflareDNS && previous.AutoRenewEnabled {
		token, err = readCloudflareToken(previous.CertDir, cloudflareDNSTokenFile)
		if err != nil {
			return CertRecord{}, err
		}
	}
	dir := filepath.Dir(certRecordPath(name))
	record := CertRecord{
		ID: name, Name: name, Hosts: domains, CertDir: dir, CertType: "public", CloudflareDNS: true,
		CertPath: filepath.Join(dir, "server.crt"), KeyPath: filepath.Join(dir, "server.key"),
		CaCertPath: filepath.Join(dir, "ca.crt"), ACMECA: "letsencrypt", ACMEStaging: flagBool(args, "--staging"),
		IssuedAt: previous.IssuedAt, RenewBeforeDays: days, AutoRenewEnabled: flagBool(args, "--auto-renew"),
		ACMEEmail: flagValue(args, "--email"),
	}
	return issueCloudflareDNSCertificate(ctx, record, token, record.AutoRenewEnabled)
}

func issueCloudflareDNSCertificate(ctx context.Context, record CertRecord, token string, installSchedule bool) (CertRecord, error) {
	if token == "" {
		return CertRecord{}, errors.New("请输入 Cloudflare API Token，权限为 Zone → DNS → Edit 和 Zone → Zone → Read")
	}
	ca, err := resolveACMECA("letsencrypt")
	if err != nil {
		return CertRecord{}, err
	}
	options := PublicIssueOptions{Domains: record.Hosts, Staging: record.ACMEStaging, Email: record.ACMEEmail}
	writeACMEProgress("reach-acme", "连接 Let's Encrypt", "正在探测远端服务器与 ACME 目录的连接")
	if err := probeACMEDirectoryURL(acmeHTTPClient(), caDirectoryURL(ca, options.Staging)); err != nil {
		return CertRecord{}, err
	}
	certPEM, keyPEM, _, err := requestACMECertificate(ctx, record.Name, options, ca, newCloudflareDNSClient(token))
	if err != nil {
		return CertRecord{}, annotateACMEIssueError(ca, err)
	}
	cert, err := validateIssuedDNSCertificate(certPEM, keyPEM, record.Hosts, time.Now())
	if err != nil {
		return CertRecord{}, err
	}
	if err := ctx.Err(); err != nil {
		return CertRecord{}, err
	}
	if installSchedule {
		writeACMEProgress("auto-renew", "安装自动续期", "正在注册远端 cron 任务")
		if err := installAutoRenewTask(); err != nil {
			return CertRecord{}, fmt.Errorf("安装自动续期任务：%w", err)
		}
	}
	if record.IssuedAt == 0 {
		record.IssuedAt = uint64(time.Now().Unix())
	}
	expiresAt := uint64(cert.NotAfter.Unix())
	record.ExpiresAt = &expiresAt
	record.UpdatedAt = uint64(time.Now().Unix())
	record.LastRenewError = ""
	writeACMEProgress("save", "保存并部署证书", "正在更新远端证书文件并重载运行中的 helper Nginx")
	if err := deployCloudflareCertificate(mustNginxPaths(), record, certPEM, keyPEM, token); err != nil {
		return CertRecord{}, err
	}
	writeACMEProgress("done", "申请完成", "Let's Encrypt 公网证书已签发并部署")
	return record, nil
}

func renewCloudflareDNSCertificate(name string, force bool) (CertRecord, error) {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	lock, err := lockCertificateFiles(ctx)
	if err != nil {
		return CertRecord{Name: name}, err
	}
	defer lock.Close()
	record, err := readCertRecord(name)
	if err != nil {
		return CertRecord{Name: name}, err
	}
	return renewCloudflareCertificateLocked(ctx, record, force, cloudflareDNSTokenFile, func(ctx context.Context, record CertRecord, token string) (CertRecord, error) {
		return issueCloudflareDNSCertificate(ctx, record, token, false)
	})
}
