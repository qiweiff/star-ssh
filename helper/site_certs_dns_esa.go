package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// ESA hosts DNS for sites onboarded with NS, independently of AliDNS.
type esaDNSClient struct {
	endpoint string
	account  certAccount
	sites    map[string]int64
}

func esaEndpoint(region string) (string, error) {
	switch region {
	case "", "cn-hangzhou":
		return "https://esa.cn-hangzhou.aliyuncs.com/", nil
	case "ap-southeast-1":
		return "https://esa.ap-southeast-1.aliyuncs.com/", nil
	default:
		return "", errors.New("请选择有效的阿里云 ESA 接入点")
	}
}

// These ESA RPCs use a query string and an empty body, including the POSTs.
// https://help.aliyun.com/zh/sdk/product-overview/v3-request-structure-and-signature
func signESARequest(req *http.Request, accessID, secret string) {
	const algorithm = "ACS3-HMAC-SHA256"
	const signed = "host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version"
	payloadHash := fmt.Sprintf("%x", sha256.Sum256(nil))
	req.Header.Set("X-Acs-Content-Sha256", payloadHash)
	var headers strings.Builder
	for _, key := range strings.Split(signed, ";") {
		value := req.Header.Get(key)
		if key == "host" {
			value = req.URL.Host
		}
		fmt.Fprintf(&headers, "%s:%s\n", key, value)
	}
	canonical := strings.Join([]string{req.Method, req.URL.EscapedPath(), req.URL.RawQuery, headers.String(), signed, payloadHash}, "\n")
	mac := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(mac, "%s\n%x", algorithm, sha256.Sum256([]byte(canonical)))
	req.Header.Set("Authorization", fmt.Sprintf("%s Credential=%s,SignedHeaders=%s,Signature=%x", algorithm, accessID, signed, mac.Sum(nil)))
}

type esaReply struct {
	RequestID  string
	Code       string
	RecordID   int64
	TotalCount int
	Sites      []struct {
		SiteID     int64
		SiteName   string
		AccessType string
		Status     string
	}
	Records []struct {
		SiteID     int64
		RecordID   int64
		RecordName string
		RecordType string
		Data       struct{ Value string }
	}
}

func (c *esaDNSClient) request(ctx context.Context, method, action string, query url.Values) (esaReply, error) {
	var reply esaReply
	nonce, err := certificateID()
	if err != nil {
		return reply, errors.New("无法生成阿里云 ESA 请求编号")
	}
	req, err := http.NewRequestWithContext(ctx, method, c.endpoint, nil)
	if err != nil {
		return reply, errors.New("阿里云 ESA 接入点无效")
	}
	req.URL.RawQuery = strings.ReplaceAll(query.Encode(), "+", "%20")
	req.Header.Set("X-Acs-Action", action)
	req.Header.Set("X-Acs-Version", "2024-09-10")
	req.Header.Set("X-Acs-Date", time.Now().UTC().Format(time.RFC3339))
	req.Header.Set("X-Acs-Signature-Nonce", nonce)
	signESARequest(req, c.account.AccessID, c.account.Secret)
	client := &http.Client{
		Timeout:       15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	res, err := client.Do(req)
	if err != nil {
		return reply, fmt.Errorf("无法连接阿里云 ESA（%s），请检查服务器网络和接入点", action)
	}
	defer res.Body.Close()
	// Do not propagate signed URLs, service messages or credential details.
	decodeErr := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&reply)
	if res.StatusCode == http.StatusForbidden || res.StatusCode == http.StatusUnauthorized || reply.Code == "NoPermission" {
		return reply, &dnsPermissionError{action: "esa:" + action}
	}
	if res.StatusCode != http.StatusOK || decodeErr != nil || reply.Code != "" || reply.RequestID == "" {
		return reply, fmt.Errorf("阿里云 ESA 调用 %s 失败，请检查站点和 DNS 记录配置", action)
	}
	return reply, nil
}

func (c *esaDNSClient) siteID(ctx context.Context, zone string) (int64, error) {
	zone = strings.TrimSuffix(zone, ".")
	if id := c.sites[zone]; id != 0 {
		return id, nil
	}
	reply, err := c.request(ctx, http.MethodGet, "ListSites", url.Values{
		"SiteName": {zone}, "SiteSearchType": {"exact"},
	})
	if err != nil {
		return 0, err
	}
	if len(reply.Sites) != 1 || !strings.EqualFold(reply.Sites[0].SiteName, zone) || reply.Sites[0].SiteID <= 0 {
		return 0, fmt.Errorf("未能在阿里云 ESA 中确定站点 %s，请核对账户和托管根域名", zone)
	}
	site := reply.Sites[0]
	if site.AccessType != "NS" {
		return 0, fmt.Errorf("%s 未使用 ESA 的 NS 托管，请选择实际管理该域名解析的 DNS 服务商", zone)
	}
	if site.Status != "active" {
		return 0, fmt.Errorf("阿里云 ESA 站点 %s 尚未激活或已下线", zone)
	}
	c.sites[zone] = site.SiteID
	return site.SiteID, nil
}

func (c *esaDNSClient) publishTXT(ctx context.Context, zone, name, value string) (func(context.Context) error, error) {
	siteID, err := c.siteID(ctx, zone)
	if err != nil {
		return nil, err
	}
	site := strconv.FormatInt(siteID, 10)
	data, err := json.Marshal(map[string]string{"Value": value})
	if err != nil {
		return nil, err
	}
	reply, err := c.request(ctx, http.MethodPost, "CreateRecord", url.Values{
		"SiteId": {site}, "RecordName": {name}, "Type": {"TXT"}, "Ttl": {"1"}, "Data": {string(data)},
	})
	if err != nil {
		return nil, err
	}
	id := reply.RecordID
	if id <= 0 {
		return nil, fmt.Errorf("阿里云 ESA 未返回记录 ID，请检查 %s 的 TXT 记录", name)
	}
	return func(ctx context.Context) error {
		// ListRecords can be scoped to a site. Never delete by name alone:
		// wildcard and apex authorizations can share the same owner.
		for page := 1; ; page++ {
			records, err := c.request(ctx, http.MethodGet, "ListRecords", url.Values{
				"SiteId": {site}, "RecordName": {name}, "RecordMatchType": {"exact"}, "Type": {"TXT"},
				"PageNumber": {strconv.Itoa(page)}, "PageSize": {"500"},
			})
			if err != nil {
				return err
			}
			for _, r := range records.Records {
				if r.RecordID != id {
					continue
				}
				if r.SiteID != siteID || r.RecordType != "TXT" || !strings.EqualFold(r.RecordName, name) || r.Data.Value != value {
					return errors.New("ESA 验证记录已变化")
				}
				_, err = c.request(ctx, http.MethodPost, "DeleteRecord", url.Values{"RecordId": {strconv.FormatInt(id, 10)}})
				return err
			}
			if len(records.Records) == 0 || page*500 >= records.TotalCount {
				return errors.New("未找到本次创建的 ESA 验证记录")
			}
		}
	}, nil
}
