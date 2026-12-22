package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

func TestManagedDNSProviders(t *testing.T) {
	// Exercise the libdns adapters with fake HTTP responses. No DNS, cloud
	// accounts or public endpoints are used, including for zone discovery.
	for _, provider := range []string{"alidns", "tencentcloud", "huaweicloud"} {
		t.Run(provider, func(t *testing.T) {
			old := http.DefaultClient
			defer func() { http.DefaultClient = old }()
			created, deleted := 0, 0
			const name = "_acme-challenge.web.example.org"
			const huaweiSet = `{"id":"new-set","type":"TXT","name":"_acme-challenge.web.example.org.","records":["\"apex\"","\"wildcard\""]}`
			http.DefaultClient = &http.Client{Transport: testDNSRoundTripper(func(req *http.Request) (*http.Response, error) {
				response := func(b string) (*http.Response, error) {
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(b)), Header: make(http.Header)}, nil
				}
				switch provider {
				case "alidns":
					if err := req.ParseForm(); err != nil {
						t.Fatal(err)
					}
					action := req.Header.Get("X-Acs-Action")
					if action == "" {
						action = req.Form.Get("Action")
					}
					switch action {
					case "DescribeDomains":
						return response(`{"Domains":{"Domain":[{"DomainName":"example.org","VersionCode":"version_free"}]}}`)
					case "AddDomainRecord":
						if req.Form.Get("DomainName") != "example.org" || req.Form.Get("RR") != "_acme-challenge.web" || req.Form.Get("Value") != "apex" || req.Form.Get("Type") != "TXT" {
							t.Error("incorrect AliDNS TXT request")
						}
						created++
						return response(`{"RecordId":"new-record"}`)
					case "DeleteDomainRecord":
						if req.Form.Get("RecordId") != "new-record" {
							t.Error("wrong AliDNS record deleted")
						}
						deleted++
						return response(`{"RecordId":"new-record"}`)
					}
				case "tencentcloud":
					var body struct {
						Domain, SubDomain, Value, RecordType string
						RecordID                             int
					}
					if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
						t.Fatal(err)
					}
					switch req.Header.Get("X-TC-Action") {
					case "CreateRecord":
						if body.Domain != "example.org" || body.SubDomain != "_acme-challenge.web" || body.Value != "apex" || body.RecordType != "TXT" {
							t.Error("incorrect DNSPod TXT request")
						}
						created++
						return response(`{"Response":{"RequestId":"created","RecordId":123}}`)
					case "DescribeRecord":
						if body.RecordID != 123 {
							t.Fatal("wrong DNSPod record queried")
						}
						return response(`{"Response":{"RequestId":"checked","RecordInfo":{"Id":123,"SubDomain":"_acme-challenge.web","RecordType":"TXT","Value":"apex"}}}`)
					case "DeleteRecord":
						if body.RecordID != 123 {
							t.Error("wrong DNSPod record deleted")
						}
						deleted++
						if deleted > 1 {
							return response(`{"Response":{"RequestId":"failed","Error":{"Code":"Denied"}}}`)
						}
						return response(`{"Response":{"RequestId":"deleted"}}`)
					}
				case "huaweicloud":
					switch req.Method + " " + req.URL.Path {
					case "GET /v2/zones":
						return response(`{"zones":[{"id":"zone","name":"example.org."}]}`)
					case "POST /v2/zones/zone/recordsets":
						var body struct {
							Name, Type string
							Records    []string
						}
						if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
							t.Fatal(err)
						}
						if body.Name != name+"." || body.Type != "TXT" || !sameTXTSet(body.Records, []string{`"apex"`, `"wildcard"`}) {
							t.Errorf("wrong Huawei record set %v", body)
						}
						created++
						return response(huaweiSet)
					case "GET /v2/zones/zone/recordsets/new-set":
						if deleted > 0 {
							return response(`{"id":"new-set","type":"TXT","name":"_acme-challenge.web.example.org.","records":["other"]}`)
						}
						return response(huaweiSet)
					case "DELETE /v2/zones/zone/recordsets/new-set":
						deleted++
						return response(huaweiSet)
					}
				}
				t.Fatalf("unexpected request %s %s", req.Method, req.URL.Path)
				return nil, nil
			})}
			a := certAccount{certAccountInfo: certAccountInfo{Provider: provider, Zone: "example.org"}, AccessID: "example", Secret: "test-only"}
			items := []dnsVerification{{Name: name, Value: "apex"}}
			if provider == "huaweicloud" {
				items = append(items, dnsVerification{Name: name, Value: "wildcard"})
			}
			records, cleanup, err := publishDNSVerifications(context.Background(), a, items)
			if err != nil || len(records) != len(items) || created != 1 || deleted != 0 {
				t.Fatalf("publish failed: %v created=%d deleted=%d", err, created, deleted)
			}
			if err := cleanup(); err != nil {
				t.Fatal(err)
			}
			if provider == "huaweicloud" && cleanup() == nil {
				t.Fatal("removed a changed Huawei record set")
			}
			if deleted != 1 {
				t.Fatalf("expected one cleanup, got %d", deleted)
			}
			if provider == "tencentcloud" && cleanup() == nil {
				t.Fatal("missed DNSPod HTTP 200 failure")
			}
		})
	}
}
