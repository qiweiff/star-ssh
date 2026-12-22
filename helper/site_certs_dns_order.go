package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"golang.org/x/crypto/acme"
)

type dnsVerification struct {
	Name      string `json:"name"`
	Value     string `json:"value"`
	authz     *acme.Authorization
	challenge *acme.Challenge
}
type manualChallenge struct {
	OrderID string            `json:"orderId"`
	Records []dnsVerification `json:"records"`
}
type pendingManualOrder struct {
	ID, URI, AccountID, CA, Revision string
	Domains                          []string
	Expires                          time.Time
}

func manualOrderPath(name string) string {
	return filepath.Join(remoteDataDir(), dataLayout.Persistent.ACME, "manual", sanitizeSiteCertsName(name)+".json")
}

func manualRecordRevision(name string) (string, error) {
	data, _, err := readRegularFile(certRecordPath(name))
	if errors.Is(err, os.ErrNotExist) {
		return "missing", nil
	}
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", sha256.Sum256(data)), nil
}

// Keep at most one order per certificate. Never accept an ACME order URL
// supplied by the desktop, and never mix challenges from different orders.
func managedOrder(ctx context.Context, client *acme.Client, ca acmeCA, req managedCertRequest) (*acme.Order, error) {
	if req.OrderID == "" {
		return createACMEOrder(ctx, client, ca, req.Domains)
	}
	writeACMEProgress("create-order", "继续验证", "正在读取原 ACME 订单")
	data, _, err := readRegularFile(manualOrderPath(req.Name))
	var p pendingManualOrder
	if err != nil || json.Unmarshal(data, &p) != nil || p.ID != req.OrderID || p.CA != req.CA ||
		p.AccountID != ca.AccountID || !slices.Equal(p.Domains, req.Domains) || time.Now().After(p.Expires) {
		return nil, errors.New("验证信息已过期或申请内容已改变，请重新获取 TXT 记录")
	}
	revision, err := manualRecordRevision(req.Name)
	if err != nil || p.Revision != revision {
		return nil, errors.New("等待验证期间同名证书已发生变化，请刷新证书列表并重新申请")
	}
	order, err := client.GetOrder(ctx, p.URI)
	if err != nil {
		return nil, fmt.Errorf("读取 ACME 订单：%w", err)
	}
	if order.Status != acme.StatusPending && order.Status != acme.StatusReady {
		return nil, errors.New("订单已失效，请重新获取 TXT 记录")
	}
	// A POST-as-GET response need not repeat the order Location header.
	order.URI = p.URI
	return order, nil
}

func saveManualChallenge(req managedCertRequest, order *acme.Order, records []dnsVerification) (*manualChallenge, error) {
	id, err := certificateID()
	if err != nil {
		return nil, err
	}
	expires := time.Now().Add(24 * time.Hour)
	if !order.Expires.IsZero() && order.Expires.Before(expires) {
		expires = order.Expires
	}
	revision, err := manualRecordRevision(req.Name)
	if err != nil {
		return nil, err
	}
	p := pendingManualOrder{ID: id, Revision: revision, URI: order.URI, AccountID: req.Settings.ACMEAccountID, CA: req.CA, Domains: req.Domains, Expires: expires}
	data, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	path := manualOrderPath(req.Name)
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	if err := writeAtomicFile(path, data, 0600); err != nil {
		return nil, err
	}
	return &manualChallenge{OrderID: id, Records: records}, nil
}

func dnsVerifications(ctx context.Context, client dns01ACMEClient, order *acme.Order, domains []string) ([]dnsVerification, error) {
	var items []dnsVerification
	for _, uri := range order.AuthzURLs {
		authz, err := client.GetAuthorization(ctx, uri)
		if err != nil {
			return nil, fmt.Errorf("读取 ACME 授权：%w", err)
		}
		if authz.Status == acme.StatusValid {
			continue
		}
		domain := strings.TrimPrefix(strings.ToLower(authz.Identifier.Value), "*.")
		if len(domains) > 0 && (!slices.Contains(domains, domain) && !slices.Contains(domains, "*."+domain)) {
			return nil, errors.New("ACME 授权域名与申请不匹配")
		}
		ch := acmeChallenge(authz, "dns-01")
		if authz.Status != acme.StatusPending || ch == nil {
			return nil, fmt.Errorf("%s 当前无法进行 DNS-01 验证（%s）", domain, authz.Status)
		}
		value, err := client.DNS01ChallengeRecord(ch.Token)
		if err != nil {
			return nil, err
		}
		// Apex and wildcard can require different values at the same TXT name.
		items = append(items, dnsVerification{Name: "_acme-challenge." + domain, Value: value, authz: authz, challenge: ch})
	}
	return items, nil
}

func confirmDNSVerifications(ctx context.Context, client dns01ACMEClient, items []dnsVerification) error {
	if len(items) == 0 {
		return nil
	}
	writeACMEProgress("submit-challenge", "提交验证请求", "正在通知证书颁发机构检查 TXT 记录")
	for _, v := range items {
		if _, err := client.Accept(ctx, v.challenge); err != nil {
			return fmt.Errorf("提交 %s 的 DNS-01 验证：%w", v.Name, err)
		}
	}
	writeACMEProgress("wait-auth", "等待验证结果", "证书颁发机构正在验证域名")
	for _, v := range items {
		auth, err := client.WaitAuthorization(ctx, v.authz.URI)
		if err != nil {
			return fmt.Errorf("验证 %s 的 DNS TXT 记录：%w", v.Name, err)
		}
		if auth.Status != acme.StatusValid {
			return fmt.Errorf("%s 验证状态为 %s", v.Name, auth.Status)
		}
	}
	return nil
}

func reportDNSCleanup(cleanupErr error, issueErr *error, warning *string) {
	if cleanupErr == nil {
		return
	}
	writeACMEProgress("wait-auth", "检查临时记录", cleanupErr.Error())
	if *issueErr != nil {
		*issueErr = errors.Join(*issueErr, cleanupErr)
	} else if warning != nil {
		*warning = cleanupErr.Error()
	}
}

var manualTXTLookup = lookupChallengeTXT

func authorizeManagedDNS(ctx context.Context, client dns01ACMEClient, order *acme.Order, req managedCertRequest, dns certAccount, token string, warning *string) (manual *manualChallenge, err error) {
	items, err := dnsVerifications(ctx, client, order, req.Domains)
	if err != nil || len(items) == 0 {
		return nil, err
	}
	if req.Settings.Method == "manual" {
		if req.OrderID == "" {
			return saveManualChallenge(req, order, items)
		}
		writeACMEProgress("wait-dns", "检查 TXT 记录", "正在查询域名解析结果")
		for _, item := range items {
			values, err := manualTXTLookup(ctx, item.Name+".", "")
			if err != nil || !slices.Contains(values, item.Value) {
				return nil, fmt.Errorf("%s 暂未查到所需 TXT 值，请核对解析并稍后重试", item.Name)
			}
		}
		return nil, confirmDNSVerifications(ctx, client, items)
	}
	if dns.Provider == "cloudflare" {
		token = dns.Secret
	}
	if token != "" {
		return nil, authorizeCloudflareChallenges(ctx, client, items, newCloudflareDNSClient(token), warning)
	}
	writeACMEProgress("write-dns", "添加 DNS 验证记录", dns.Name)
	records, cleanup, err := publishDNSVerifications(ctx, dns, items)
	defer func() { reportDNSCleanup(cleanup(), &err, warning) }()
	if err != nil {
		return nil, err
	}
	writeACMEProgress("wait-dns", "等待 DNS 生效", "正在查询本次申请的 TXT 记录")
	if err := newCloudflareDNSClient("").waitForTXT(ctx, records); err != nil {
		return nil, err
	}
	return nil, confirmDNSVerifications(ctx, client, items)
}
