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
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/libdns/alidns"
	"github.com/libdns/huaweicloud"
	"github.com/libdns/libdns"
	"github.com/libdns/tencentcloud"
)

func dnsChallengeZone(ctx context.Context, host, configured string) (string, error) {
	if configured != "" {
		if host != configured && !strings.HasSuffix(host, "."+configured) {
			return "", fmt.Errorf("%s 不在 DNS 账户指定的区域 %s 中", host, configured)
		}
		return configured + ".", nil
	}
	for name := host; strings.Contains(name, "."); {
		ns, err := net.DefaultResolver.LookupNS(ctx, name+".")
		if err == nil && len(ns) > 0 {
			return name + ".", nil
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		_, name, _ = strings.Cut(name, ".")
	}
	return "", fmt.Errorf("未找到 %s 的 DNS 托管区域，请在账户中指定根域名", host)
}

// Only use action names from the client, never from a provider response.
type dnsPermissionError struct{ action string }

func (e *dnsPermissionError) Error() string {
	return "DNS 服务商拒绝访问，请检查密钥、服务器时间和 " + e.action + " 权限"
}

// Providers can include request URLs, signatures or keys in errors. Do not
// forward their response bodies to the desktop or the renewal log.
func publishDNSVerifications(ctx context.Context, a certAccount, items []dnsVerification) ([]cloudflareChallengeRecord, func() error, error) {
	var provider *alidns.Provider
	var esa *esaDNSClient
	var huawei *huaweicloud.Client
	var undo []func(context.Context) error
	cleanup := func() error {
		var failed bool
		var denied *dnsPermissionError
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		for i := len(undo) - 1; i >= 0; i-- {
			if err := undo[i](ctx); err != nil {
				failed = true
				if denied == nil {
					errors.As(err, &denied)
				}
			}
		}
		if failed {
			message := "部分 TXT 记录未能清理，请登录 DNS 控制台核对"
			if denied != nil {
				return fmt.Errorf("%s。%w", message, denied)
			}
			return errors.New(message)
		}
		return nil
	}
	switch a.Provider {
	case "alidns":
		provider = &alidns.Provider{CredentialInfo: alidns.CredentialInfo{AccessKeyID: a.AccessID, AccessKeySecret: a.Secret}}
	case "esa":
		endpoint, err := esaEndpoint(a.Region)
		if err != nil {
			return nil, cleanup, err
		}
		esa = &esaDNSClient{endpoint: endpoint, account: a, sites: make(map[string]int64)}
	case "tencentcloud":
		// DNSPod uses the record ID returned on creation, see publishDNSPodTXT.
	case "huaweicloud":
		if a.Region == "" {
			a.Region = "cn-south-1"
		}
		huawei = huaweicloud.NewClient(a.AccessID, a.Secret, a.Region)
	default:
		return nil, cleanup, errors.New("不支持的 DNS 账户")
	}
	grouped := make(map[string][]string)
	var records []cloudflareChallengeRecord
	for _, item := range items {
		grouped[item.Name] = append(grouped[item.Name], item.Value)
		records = append(records, cloudflareChallengeRecord{name: item.Name, content: item.Value})
	}
	for name, values := range grouped {
		zone, err := dnsChallengeZone(ctx, strings.TrimPrefix(name, "_acme-challenge."), a.Zone)
		if err != nil {
			return nil, cleanup, err
		}
		failure := fmt.Errorf("无法在 %s 添加 TXT 记录，请检查 DNS 账户权限、托管区域和已有记录", name)
		if huawei != nil {
			// Huawei uses a single RRset for both the wildcard and its apex. Only
			// create a new set. Never replace a record set belonging to another client.
			quoted := make([]string, 0, len(values))
			for _, value := range values {
				quoted = append(quoted, strconv.Quote(value))
			}
			created, err := huawei.AppendRecord(ctx, zone, huaweicloud.RecordSet{Name: name + ".", Type: "TXT", Ttl: 300, Records: quoted})
			if err != nil || created.Id == "" {
				return nil, cleanup, failure
			}
			undo = append(undo, func(ctx context.Context) error {
				set, err := huaweiRecordSet(ctx, a, zone, created.Id)
				if err != nil || set.Id != created.Id || set.Type != "TXT" || strings.TrimSuffix(set.Name, ".") != name || !sameTXTSet(set.Records, quoted) {
					return errors.New("TXT 记录集已变化")
				}
				_, err = huawei.DeleteRecord(ctx, zone, created.Id)
				return err
			})
			continue
		}
		for _, value := range values {
			if esa != nil {
				remove, err := esa.publishTXT(ctx, zone, name, value)
				if err != nil {
					return nil, cleanup, err
				}
				undo = append(undo, remove)
				continue
			}
			txt := libdns.TXT{Name: libdns.RelativeName(name+".", zone), Text: value, TTL: 10 * time.Minute}
			if a.Provider == "tencentcloud" {
				remove, err := publishDNSPodTXT(ctx, a, zone, txt)
				if err != nil {
					return nil, cleanup, failure
				}
				undo = append(undo, remove)
				continue
			}
			added, err := provider.AppendRecords(ctx, zone, []libdns.Record{txt})
			if err != nil || len(added) != 1 {
				return nil, cleanup, failure
			}
			undo = append(undo, func(ctx context.Context) error {
				_, err := provider.DeleteRecords(ctx, zone, added)
				return err
			})
		}
	}
	return records, cleanup, nil
}

func sameTXTSet(actual, want []string) bool {
	a, b := slices.Clone(actual), slices.Clone(want)
	slices.Sort(a)
	slices.Sort(b)
	return slices.Equal(a, b)
}

func readDNSResponse(req *http.Request, out any) error {
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return errors.New("DNS API 请求失败")
	}
	return json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(out)
}

// Look up the specific record set, not the first page of a large zone.
func huaweiRecordSet(ctx context.Context, a certAccount, zone, id string) (huaweicloud.RecordSet, error) {
	signer := huaweicloud.Signer{Key: a.AccessID, Secret: a.Secret}
	get := func(path string, out any) error {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://dns."+a.Region+".myhuaweicloud.com/v2/zones"+path, nil)
		if err != nil {
			return err
		}
		if err := signer.Sign(req); err != nil {
			return err
		}
		return readDNSResponse(req, out)
	}
	var zones huaweicloud.ListZonesResponse
	var set huaweicloud.RecordSet
	if err := get("?name="+url.QueryEscape(strings.TrimSuffix(zone, "."))+"&search_mode=equal", &zones); err != nil || len(zones.Zones) != 1 || zones.Zones[0].Id == "" {
		return set, errors.New("未找到托管区域")
	}
	err := get("/"+url.PathEscape(zones.Zones[0].Id)+"/recordsets/"+url.PathEscape(id), &set)
	return set, err
}

// libdns's generic DNSPod DeleteRecords cannot report an API-level error
// returned with HTTP 200. Reuse its signer, retain the new ID, check the
// record again and only then delete it, checking Response.Error each time.
type dnsPodReply struct {
	Response struct {
		Error      *struct{ Code string }
		RecordID   uint64
		RequestID  string
		RecordInfo struct {
			ID                           uint64
			SubDomain, RecordType, Value string
		}
	}
}

func dnsPodRequest(ctx context.Context, a certAccount, action string, fields map[string]any) (dnsPodReply, error) {
	var reply dnsPodReply
	data, err := json.Marshal(fields)
	if err != nil {
		return reply, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://dnspod.tencentcloudapi.com/", bytes.NewReader(data))
	if err != nil {
		return reply, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-TC-Version", "2021-03-23")
	tencentcloud.SignRequest(a.AccessID, a.Secret, "", req, action, string(data))
	if err := readDNSResponse(req, &reply); err != nil {
		return reply, err
	}
	if reply.Response.Error != nil || reply.Response.RequestID == "" {
		return reply, errors.New("DNSPod 请求失败")
	}
	return reply, nil
}

func publishDNSPodTXT(ctx context.Context, a certAccount, zone string, txt libdns.TXT) (func(context.Context) error, error) {
	domain := strings.TrimSuffix(zone, ".")
	result, err := dnsPodRequest(ctx, a, "CreateRecord", map[string]any{"Domain": domain, "SubDomain": txt.Name, "RecordType": "TXT", "RecordLine": "默认", "Value": txt.Text, "TTL": int(txt.TTL.Seconds())})
	id := result.Response.RecordID
	if err != nil || id == 0 {
		return nil, errors.New("DNSPod 添加记录失败")
	}
	return func(ctx context.Context) error {
		target := map[string]any{"Domain": domain, "RecordId": id}
		read, err := dnsPodRequest(ctx, a, "DescribeRecord", target)
		current := read.Response.RecordInfo
		if err != nil || current.ID != id || current.RecordType != "TXT" || current.SubDomain != txt.Name || current.Value != txt.Text {
			return errors.New("TXT 记录已变化")
		}
		_, err = dnsPodRequest(ctx, a, "DeleteRecord", target)
		return err
	}, nil
}
