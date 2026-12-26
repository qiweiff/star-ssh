package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/crypto/acme"
)

func TestESASignature(t *testing.T) {
	// Alibaba Cloud's published ACS3 fixed-input example. No network request.
	req, err := http.NewRequest(http.MethodPost, "https://ecs.cn-shanghai.aliyuncs.com/?ImageId=win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd&RegionId=cn-shanghai", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("X-Acs-Action", "RunInstances")
	req.Header.Set("X-Acs-Date", "2023-10-26T10:22:32Z")
	req.Header.Set("X-Acs-Signature-Nonce", "3156853299f313e23d1673dc12e1703d")
	req.Header.Set("X-Acs-Version", "2014-05-26")
	signESARequest(req, "YourAccessKeyId", "YourAccessKeySecret")
	want := "ACS3-HMAC-SHA256 Credential=YourAccessKeyId,SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,Signature=06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0"
	if req.Header.Get("Authorization") != want {
		t.Fatal("ACS3 fixed-input signature mismatch")
	}
}

func testESAAccount(zone string) certAccount {
	return certAccount{certAccountInfo: certAccountInfo{
		Kind: "dns", Name: "ESA", Provider: "esa", Zone: zone,
	}, AccessID: "test-id", Secret: "test-only"}
}

func TestESAAccount(t *testing.T) {
	isolateCertData(t)
	a := testESAAccount("example.org")
	a.Region = "ap-southeast-1"
	list, err := changeCertAccount("save", a)
	if err != nil || len(list) != 1 || list[0].Region != a.Region {
		t.Fatal("ESA account was not saved", err)
	}
	b, _ := json.Marshal(list)
	if strings.Contains(string(b), a.Secret) || strings.Contains(string(b), a.AccessID) {
		t.Fatal("account summary contains credentials")
	}
	if endpoint, err := esaEndpoint(a.Region); err != nil || endpoint != "https://esa.ap-southeast-1.aliyuncs.com/" {
		t.Fatal("incorrect Singapore endpoint")
	}
	a.Region = "example.com"
	if a.validate() == nil {
		t.Fatal("accepted an arbitrary API endpoint")
	}
	a.Region = ""
	a.AccessID = ""
	if a.validate() == nil {
		t.Fatal("accepted missing AccessKey ID")
	}
}

func TestESARejectsInvalidSitesBeforeWriting(t *testing.T) {
	for _, test := range []struct {
		name   string
		status int
		body   string
		want   string
	}{
		{"unrelated", 200, `{"RequestId":"id","Sites":[{"SiteId":1,"SiteName":"other.org","AccessType":"NS","Status":"active"}]}`, "托管根域名"},
		{"cname", 200, `{"RequestId":"id","Sites":[{"SiteId":1,"SiteName":"example.org","AccessType":"CNAME","Status":"active"}]}`, "NS 托管"},
		{"offline", 200, `{"RequestId":"id","Sites":[{"SiteId":1,"SiteName":"example.org","AccessType":"NS","Status":"offline"}]}`, "已下线"},
		{"denied", 400, `{"Code":"NoPermission","Message":"test-only"}`, "esa:ListSites"},
	} {
		t.Run(test.name, func(t *testing.T) {
			old := http.DefaultTransport
			t.Cleanup(func() { http.DefaultTransport = old })
			http.DefaultTransport = testDNSRoundTripper(func(r *http.Request) (*http.Response, error) {
				if r.Header.Get("X-Acs-Action") != "ListSites" {
					t.Fatal("unexpected request for an invalid site")
				}
				return &http.Response{StatusCode: test.status, Body: io.NopCloser(strings.NewReader(test.body))}, nil
			})
			_, _, err := publishDNSVerifications(context.Background(), testESAAccount("example.org"), []dnsVerification{
				{Name: "_acme-challenge.www.example.org", Value: "test-value"},
			})
			if err == nil || !strings.Contains(err.Error(), test.want) || strings.Contains(err.Error(), "test-only") {
				t.Fatalf("expected a safe error containing %q, got %v", test.want, err)
			}
		})
	}
}

// Serve both ESA and the helper's public TXT lookup without live credentials.
type testESADNS struct {
	zone, name          string
	added, removed      []string
	siteLookups         int
	denyAction          string
	denySecond, changed bool
}

func mockESADNS(t *testing.T, zone, name string) *testESADNS {
	t.Helper()
	api := &testESADNS{zone: zone, name: name}
	old := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = old })
	http.DefaultTransport = testDNSRoundTripper(func(r *http.Request) (*http.Response, error) {
		q := r.URL.Query()
		reply := func(status int, body string) (*http.Response, error) {
			return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
		}
		if r.URL.Host == "1.1.1.1" || r.URL.Host == "dns.google" {
			if q.Get("name") != name+"." || q.Get("type") != "TXT" {
				t.Fatal("wrong validation name")
			}
			var answers []string
			for _, v := range api.added {
				answers = append(answers, fmt.Sprintf(`{"Name":%q,"Type":16,"Data":%q}`, name, v))
			}
			return reply(200, `{"Status":0,"Answer":[`+strings.Join(answers, ",")+`]}`)
		}
		if r.URL.Scheme != "https" || r.URL.Host != "esa.cn-hangzhou.aliyuncs.com" || r.URL.Path != "/" ||
			r.Header.Get("X-Acs-Version") != "2024-09-10" || !strings.HasPrefix(r.Header.Get("Authorization"), "ACS3-HMAC-SHA256 Credential=test-id,") ||
			r.Header.Get("X-Acs-Date") == "" || r.Header.Get("X-Acs-Signature-Nonce") == "" || strings.Contains(r.URL.RawQuery, "test-only") {
			t.Fatal("incorrect ESA request")
		}
		if api.denyAction != "" && r.Header.Get("X-Acs-Action") == api.denyAction {
			return reply(400, `{"Code":"NoPermission","Message":"test-only"}`)
		}
		switch r.Method + " " + r.Header.Get("X-Acs-Action") {
		case "GET ListSites":
			api.siteLookups++
			if q.Get("SiteName") != zone || q.Get("SiteSearchType") != "exact" {
				t.Fatal("expected an exact site search")
			}
			return reply(200, fmt.Sprintf(`{"RequestId":"search","Sites":[{"SiteName":%q,"SiteId":9007199254740993,"AccessType":"NS","Status":"active"}]}`, zone))
		case "POST CreateRecord":
			var data struct{ Value string }
			if q.Get("SiteId") != "9007199254740993" || q.Get("Type") != "TXT" || q.Get("RecordName") != name || q.Get("Ttl") != "1" ||
				json.Unmarshal([]byte(q.Get("Data")), &data) != nil || data.Value == "" {
				t.Fatal("incorrect TXT record")
			}
			if api.denySecond && len(api.added) == 1 {
				return reply(403, `{"Code":"Forbidden","Message":"test-only"}`)
			}
			api.added = append(api.added, data.Value)
			return reply(200, fmt.Sprintf(`{"RequestId":"create","RecordId":%d}`, 100+len(api.added)))
		case "GET ListRecords":
			if q.Get("SiteId") != "9007199254740993" || q.Get("RecordName") != name || q.Get("Type") != "TXT" || q.Get("RecordMatchType") != "exact" {
				t.Fatal("cleanup not scoped to challenge owner")
			}
			record := func(id int, value string) string {
				return fmt.Sprintf(`{"SiteId":9007199254740993,"RecordId":%d,"RecordType":"TXT","RecordName":%q,"Data":{"Value":%q}}`, id, name, value)
			}
			rows := []string{record(99, "unrelated")}
			for i, v := range api.added {
				if api.changed {
					v = "replacement"
				}
				rows = append(rows, record(101+i, v))
			}
			return reply(200, `{"RequestId":"read","Records":[`+strings.Join(rows, ",")+`]}`)
		case "POST DeleteRecord":
			api.removed = append(api.removed, q.Get("RecordId"))
			return reply(200, `{"RequestId":"done"}`)
		}
		t.Fatal("unexpected operation")
		return nil, nil
	})
	return api
}

func TestESAApexAndWildcard(t *testing.T) {
	api := mockESADNS(t, "example.com", "_acme-challenge.example.com")
	accepted := 0
	ca := testDNSACME{accepted: func(context.Context, *acme.Challenge) error {
		accepted++
		if len(api.added) != 2 || len(api.removed) != 0 {
			t.Fatal("both TXT values must be available during verification")
		}
		return nil
	}}
	req := managedCertRequest{Domains: []string{"example.com", "*.example.com"}, Settings: certificateSettings{Method: "dns"}}
	var warning string
	_, err := authorizeManagedDNS(context.Background(), ca, &acme.Order{AuthzURLs: []string{"apex", "wildcard"}}, req, testESAAccount(api.zone), "", &warning)
	if err != nil || warning != "" || accepted != 2 || api.siteLookups != 1 || !slices.Equal(api.added, []string{"apex", "wildcard"}) || !slices.Equal(api.removed, []string{"102", "101"}) {
		t.Fatalf("unexpected challenge lifecycle: %v %s %+v", err, warning, api)
	}
}

func TestESACleanupAfterFailure(t *testing.T) {
	for _, changed := range []bool{false, true} {
		t.Run(strconv.FormatBool(changed), func(t *testing.T) {
			api := mockESADNS(t, "example.org", "_acme-challenge.web.example.org")
			api.denySecond = true
			api.changed = changed
			_, cleanup, err := publishDNSVerifications(context.Background(), testESAAccount(api.zone), []dnsVerification{
				{Name: api.name, Value: "first"}, {Name: api.name, Value: "second"},
			})
			if err == nil || strings.Contains(err.Error(), "test-only") || !strings.Contains(err.Error(), "esa:CreateRecord") {
				t.Fatal("expected a sanitized permission error")
			}
			if err := cleanup(); changed {
				if err == nil || len(api.removed) != 0 {
					t.Fatal("overwrote someone else's record")
				}
			} else if err != nil || !slices.Equal(api.removed, []string{"101"}) {
				t.Fatal("failed to roll back the first value", err)
			}
		})
	}
}

func TestESACleanupPermissionWarning(t *testing.T) {
	for _, action := range []string{"ListRecords", "DeleteRecord"} {
		t.Run(action, func(t *testing.T) {
			api := mockESADNS(t, "example.org", "_acme-challenge.web.example.org")
			api.denyAction = action
			_, cleanup, err := publishDNSVerifications(context.Background(), testESAAccount(api.zone), []dnsVerification{
				{Name: api.name, Value: "verification"},
			})
			if err != nil {
				t.Fatal(err)
			}
			var warning string
			reportDNSCleanup(cleanup(), &err, &warning)
			if err != nil || !strings.Contains(warning, "esa:"+action) || strings.Contains(warning, "test-only") || len(api.removed) != 0 {
				t.Fatalf("expected a sanitized cleanup warning for %s, got %q", action, warning)
			}
		})
	}
}
