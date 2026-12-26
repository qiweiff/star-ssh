package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/acme"
)

func isolateCertData(t *testing.T) {
	t.Helper()
	root := t.TempDir()
	old := remoteDataDir
	remoteDataDir = func() string { return root }
	t.Cleanup(func() { remoteDataDir = old })
}

func TestDNSProfileLifecycle(t *testing.T) {
	isolateCertData(t)
	a := certAccount{certAccountInfo: certAccountInfo{Name: "Web", Kind: "dns", Provider: "alidns", Zone: "example.com"}, AccessID: "sensitive-id", Secret: "sensitive-secret"}
	entries, err := changeCertAccount("save", a)
	if err != nil || len(entries) != 1 {
		t.Fatal(entries, err)
	}
	a.ID = entries[0].ID
	b, err := json.Marshal(entries)
	if err != nil || strings.Contains(string(b), "sensitive") {
		t.Fatal("credentials exposed in account list")
	}
	path := filepath.Join(certAccountDir(), a.ID+".json")
	if stat, err := os.Stat(path); err != nil || stat.Mode().Perm() != 0600 {
		t.Fatalf("profile permissions: %v, %v", stat, err)
	}
	a.Name = "Updated"
	a.Secret = "rotated"
	a.AccessID = ""
	if _, err := changeCertAccount("save", a); err != nil {
		t.Fatal(err)
	}
	loaded, err := readCertAccount(a.ID)
	if err != nil || loaded.Secret != "rotated" || loaded.AccessID != "sensitive-id" {
		t.Fatal("rotation lost credential", err)
	}
	if _, err := readCertAccount("../outside"); err == nil {
		t.Fatal("accepted invalid ID")
	}
	r := CertRecord{Name: "web", CertType: "public", Settings: &certificateSettings{Method: "dns", DNSAccountID: a.ID}}
	if err := writeCertRecord(r); err != nil {
		t.Fatal(err)
	}
	if _, err := changeCertAccount("delete", a); err == nil {
		t.Fatal("deleted an in-use DNS account")
	}
	r.Settings = nil
	if err := writeCertRecord(r); err != nil {
		t.Fatal(err)
	}
	if entries, err := changeCertAccount("delete", a); err != nil || len(entries) != 0 {
		t.Fatal(entries, err)
	}
}

func TestManagedCertificateValidation(t *testing.T) {
	isolateCertData(t)
	var hosts []string
	for i := 0; i < 200; i++ {
		hosts = append(hosts, fmt.Sprintf("web%d.example.org", i))
	}
	if _, err := normalizeManagedDomains(hosts, "origin"); err != nil {
		t.Fatal("origin limit", err)
	}
	if _, err := normalizeManagedDomains(hosts, "dns"); err == nil {
		t.Fatal("ACME limit")
	}
	if _, err := normalizeManagedDomains([]string{"*.example.com"}, "http"); err == nil {
		t.Fatal("accepted wildcard over HTTP")
	}
	if _, err := normalizeManagedDomains([]string{"127.0.0.1"}, "dns"); err == nil {
		t.Fatal("accepted an IP through DNS")
	}
	if _, err := dnsChallengeZone(context.Background(), "badexample.org", "example.org"); err == nil {
		t.Fatal("accepted unrelated name")
	}
	if zone, err := dnsChallengeZone(context.Background(), "www.example.org", "example.org"); err != nil || zone != "example.org." {
		t.Fatal(zone, err)
	}
	if _, _, err := managedACME(managedCertRequest{CA: "custom"}); err == nil {
		t.Fatal("allowed a missing custom account")
	}
	for _, url := range []string{"http://ca.example.org", "https://u:p@example.org", "https://ca.example.org?secret=foo"} {
		a := certAccount{certAccountInfo: certAccountInfo{Name: "Test", Kind: "acme", Email: "info@example.org", Provider: "custom", DirectoryURL: url}}
		if err := a.validate(); err == nil {
			t.Fatal("accepted unsafe directory")
		}
	}
	r := CertRecord{Name: "demo", CertType: "public", Settings: &certificateSettings{Method: "manual", Script: "echo private-script"}}
	if err := writeCertRecord(r); err != nil {
		t.Fatal(err)
	}
	if _, err := saveAutoRenewConfig([]string{"--name", "demo", "--enabled"}); err == nil {
		t.Fatal("enabled automatic renewal for manual DNS")
	}
	if _, err := renewPublicCertificate("demo", true); err == nil {
		t.Fatal("renewed manual certificate unattended")
	}
	if summary := renewalSummary(r); summary.Settings != nil || r.Settings.Script == "" {
		t.Fatal("script leaked to cron summary or was lost")
	}
}

func TestManagedCertificateKeys(t *testing.T) {
	for _, algorithm := range []string{"EC256", "EC384", "RSA2048"} {
		key, csr, err := createCertificateCSR([]string{"example.test", "192.0.2.1"}, algorithm)
		if err != nil {
			t.Fatal(err)
		}
		req, err := x509.ParseCertificateRequest(csr)
		if err != nil || req.CheckSignature() != nil || !slices.Equal(req.DNSNames, []string{"example.test"}) || len(req.IPAddresses) != 1 {
			t.Fatal("invalid CSR", err)
		}
		block, _ := pem.Decode([]byte(key))
		private, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			t.Fatal(err)
		}
		switch k := private.(type) {
		case *ecdsa.PrivateKey:
			if !k.PublicKey.Equal(req.PublicKey) || fmt.Sprintf("EC%d", k.Params().BitSize) != algorithm {
				t.Fatal("incorrect elliptic curve")
			}
		case *rsa.PrivateKey:
			if !k.PublicKey.Equal(req.PublicKey) || k.N.BitLen() != 2048 || algorithm != "RSA2048" {
				t.Fatal("incorrect RSA key")
			}
		default:
			t.Fatal("unknown key type")
		}
	}
	if _, _, err := createCertificateCSR([]string{"example.org"}, "unknown"); err == nil {
		t.Fatal("accepted unsupported algorithm")
	}
}

func TestCertificateDeployment(t *testing.T) {
	isolateCertData(t)
	dir := filepath.Dir(certRecordPath("web"))
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	a, b := t.TempDir(), t.TempDir()
	settings := &certificateSettings{Directories: []string{a, b}, Script: `test -s "$STARSSH_CERT_PATH"
test -s "$STARSSH_KEY_PATH"
printf '%s' "$STARSSH_CERT_NAME" > done`}
	r := CertRecord{CertDir: dir, Name: "web", CertType: "public", CertPath: filepath.Join(dir, "server.crt"), KeyPath: filepath.Join(dir, "server.key"), Settings: settings}
	if err := os.WriteFile(r.CertPath, []byte("chain"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(r.KeyPath, []byte("new-key"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := validateCertificateDeployment(settings, true); err != nil {
		t.Fatal(err)
	}
	finishCertificateDeployment(&r)
	if data, err := os.ReadFile(filepath.Join(dir, "done")); err != nil || string(data) != "web" || r.DeployError != "" {
		t.Fatal("hook did not run", err, r.DeployError)
	}
	for _, target := range []string{a, b} {
		for name, want := range map[string]string{"fullchain.pem": "chain", "privkey.pem": "new-key"} {
			data, mode, err := readRegularFile(filepath.Join(target, name))
			if err != nil || string(data) != want || mode.Perm() != 0600 {
				t.Fatal(name, mode, err)
			}
		}
	}
	settings.Script = "echo secret-output >&2\nexit 4"
	finishCertificateDeployment(&r)
	saved, err := readCertRecord(r.Name)
	if err != nil || !strings.Contains(saved.DeployError, "exit status 4") || strings.Contains(saved.DeployError, "secret-output") {
		t.Fatal("missing or unsafe warning", err, saved.DeployError)
	}
	if data, err := os.ReadFile(r.CertPath); err != nil || string(data) != "chain" {
		t.Fatal("lost issued certificate", err)
	}
	badDir := t.TempDir()
	if err := os.Symlink(r.KeyPath, filepath.Join(badDir, "privkey.pem")); err != nil {
		t.Fatal(err)
	}
	for _, dirs := range [][]string{{"/"}, {"relative"}, {a, a}, {badDir}} {
		if err := validateCertificateDeployment(&certificateSettings{Directories: dirs}, true); err == nil {
			t.Fatalf("unsafe directory accepted %v", dirs)
		}
	}
	settings.Script = "touch should-not-run"
	settings.Directories = []string{badDir}
	if err := deployCertificateCopies(r); err == nil {
		t.Fatal("deployment followed a symlink")
	}
	if _, err := os.Stat(filepath.Join(dir, "should-not-run")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("hook ran after failure")
	}
}

func TestManualDNSOrderBinding(t *testing.T) {
	isolateCertData(t)
	req := managedCertRequest{Name: "web", CA: "letsencrypt", Domains: []string{"example.com", "*.example.com"}, Settings: certificateSettings{Method: "manual", KeyType: "EC256"}}
	order := &acme.Order{URI: "https://ca.example.org/order/1", AuthzURLs: []string{"apex", "wildcard"}}
	manual, err := authorizeManagedDNS(context.Background(), testDNSACME{}, order, req, certAccount{}, "", nil)
	if err != nil || manual == nil || len(manual.Records) != 2 || manual.Records[0].Name != manual.Records[1].Name || manual.Records[0].Value == manual.Records[1].Value {
		t.Fatal("lost one of the challenges", err)
	}
	req.OrderID = manual.OrderID
	if _, err := managedOrder(context.Background(), nil, acmeCA{AccountID: "different"}, req); err == nil {
		t.Fatal("accepted changed account")
	}
	if err := writeCertRecord(CertRecord{Name: "web", CertType: "public"}); err != nil {
		t.Fatal(err)
	}
	if _, err := managedOrder(context.Background(), nil, acmeCA{}, req); err == nil || !strings.Contains(err.Error(), "发生变化") {
		t.Fatal("overwrote changed cert", err)
	}
	req.Domains = []string{"other.example"}
	if _, err := managedOrder(context.Background(), nil, acmeCA{}, req); err == nil {
		t.Fatal("accepted changed domains")
	}
}

// Use a private ACME directory, synthetic DNS and temporary files. The second
// request must reuse the account and order even when a resolver is still stale.
func TestManagedManualIssuance(t *testing.T) {
	isolateCertData(t)
	signer, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var accountCount, orderCount, nonce atomic.Int32
	var validated atomic.Bool
	var chain string
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		base := "https://" + r.Host
		w.Header().Set("Replay-Nonce", fmt.Sprint(nonce.Add(1)))
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/directory":
			json.NewEncoder(w).Encode(map[string]string{"newNonce": base + "/nonce", "newAccount": base + "/account", "newOrder": base + "/new"})
		case "/nonce":
			w.WriteHeader(200)
		case "/account":
			accountCount.Add(1)
			w.Header().Set("Location", base+"/account/1")
			w.WriteHeader(201)
			fmt.Fprint(w, `{"status":"valid"}`)
		case "/new", "/order":
			status := "pending"
			if r.URL.Path == "/new" {
				orderCount.Add(1)
				w.Header().Set("Location", base+"/order")
				w.WriteHeader(201)
			}
			if validated.Load() {
				status = "ready"
			}
			fmt.Fprintf(w, `{"status":%q,"authorizations":[%q],"finalize":%q}`, status, base+"/auth", base+"/finalize")
		case "/auth":
			status := "pending"
			if validated.Load() {
				status = "valid"
			}
			fmt.Fprintf(w, `{"identifier":{"type":"dns","value":"example.org"},"status":%q,"challenges":[{"type":"dns-01","url":%q,"token":"dns-challenge","status":%q}]}`, status, base+"/challenge", status)
		case "/challenge":
			validated.Store(true)
			fmt.Fprint(w, `{"type":"dns-01","status":"valid","token":"dns-challenge"}`)
		case "/finalize":
			var jws struct{ Payload string }
			var body struct{ CSR string }
			json.NewDecoder(r.Body).Decode(&jws)
			payload, _ := base64.RawURLEncoding.DecodeString(jws.Payload)
			json.Unmarshal(payload, &body)
			der, _ := base64.RawURLEncoding.DecodeString(body.CSR)
			csr, err := x509.ParseCertificateRequest(der)
			if err != nil || csr.CheckSignature() != nil {
				http.Error(w, "bad csr", 400)
				return
			}
			template := &x509.Certificate{SerialNumber: big.NewInt(10), DNSNames: csr.DNSNames, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(48 * time.Hour)}
			encoded, err := x509.CreateCertificate(rand.Reader, template, template, csr.PublicKey, signer)
			if err != nil {
				http.Error(w, err.Error(), 400)
				return
			}
			chain = pemEncodeChain([][]byte{encoded})
			fmt.Fprintf(w, `{"status":"valid","certificate":%q}`, base+"/certificate")
		case "/certificate":
			w.Header().Set("Content-Type", "application/pem-certificate-chain")
			fmt.Fprint(w, chain)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	oldClient, oldLookup := acmeHTTPClient, manualTXTLookup
	acmeHTTPClient = server.Client
	defer func() { acmeHTTPClient, manualTXTLookup = oldClient, oldLookup }()
	var txt []string
	manualTXTLookup = func(ctx context.Context, name, server string) ([]string, error) {
		if name != "_acme-challenge.example.org." {
			t.Fatal("unexpected lookup", name)
		}
		return txt, nil
	}
	accounts, err := changeCertAccount("save", certAccount{certAccountInfo: certAccountInfo{
		Name: "Private CA", Provider: "custom", Kind: "acme", Email: "test@example.org", DirectoryURL: server.URL + "/directory",
	}})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	request := managedCertRequest{Name: "demo", Domains: []string{"example.org"}, CA: "custom", Settings: certificateSettings{
		ACMEAccountID: accounts[0].ID, KeyType: "EC384", Method: "manual", Directories: []string{dir}, Script: "exit 7",
	}}
	result, err := issueManagedCertificate(request)
	if err != nil || result.Manual == nil || len(result.Manual.Records) != 1 {
		t.Fatal("missing manual records", result, err)
	}
	request.OrderID = result.Manual.OrderID
	if _, err := issueManagedCertificate(request); err == nil || !strings.Contains(err.Error(), "TXT") || validated.Load() {
		t.Fatal("accepted stale DNS", err)
	}
	txt = []string{result.Manual.Records[0].Value}
	result, err = issueManagedCertificate(request)
	if err != nil || result.Manual != nil || !strings.Contains(result.Warning, "exit status 7") {
		t.Fatal("expected success with hook warning", result, err)
	}
	record, err := readCertRecord("demo")
	if err != nil || record.AutoRenewEnabled || record.Settings.ACMEAccountID != accounts[0].ID || record.DeployError != result.Warning {
		t.Fatal("missing saved settings", err)
	}
	if data, err := os.ReadFile(filepath.Join(dir, "fullchain.pem")); err != nil || string(data) != chain {
		t.Fatal("wrong chain", err)
	}
	if _, err := os.Stat(manualOrderPath(request.Name)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("stale order left after success")
	}
	if orderCount.Load() != 1 || accountCount.Load() != 1 {
		t.Fatal("created duplicate accounts or orders")
	}

	// Simulate the next unattended run with an existing CA authorization.
	// A missing deployment mount must not prevent replacing the primary key.
	profiles, err := changeCertAccount("save", certAccount{certAccountInfo: certAccountInfo{
		Kind: "dns", Provider: "cloudflare", Name: "DNS",
	}, Secret: "dummy-token"})
	if err != nil {
		t.Fatal(err)
	}
	for _, profile := range profiles {
		if profile.Kind == "dns" {
			record.Settings.DNSAccountID = profile.ID
		}
	}
	record.Settings.Method = "dns"
	record.Settings.Directories = []string{filepath.Join(dir, "unmounted")}
	record.Settings.Script = "touch hook-ran"
	record.AutoRenewEnabled = true
	if err := writeCertRecord(record); err != nil {
		t.Fatal(err)
	}
	original := chain
	results, err := renewDuePublicCertificates()
	if err != nil || len(results.Renewed) != 1 || len(results.Failed) != 0 || results.Renewed[0].Settings != nil || results.Renewed[0].DeployError == "" {
		t.Fatal("scheduled renewal failed to preserve warning", err)
	}
	if data, err := os.ReadFile(record.CertPath); err != nil || string(data) == original || string(data) != chain {
		t.Fatal("primary certificate not renewed", err)
	}
	if _, err := os.Stat(filepath.Join(record.CertDir, "hook-ran")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("executed hook after failed push")
	}
	if orderCount.Load() != 2 || accountCount.Load() != 1 {
		t.Fatal("renewal did not reuse the custom account")
	}

	t.Run("ESA renewal with expired authorization", func(t *testing.T) {
		api := mockESADNS(t, "example.org", "_acme-challenge.example.org")
		profiles, err := changeCertAccount("save", testESAAccount(api.zone))
		if err != nil {
			t.Fatal(err)
		}
		current, err := readCertRecord("demo")
		if err != nil {
			t.Fatal(err)
		}
		for _, profile := range profiles {
			if profile.Provider == "esa" {
				current.Settings.DNSAccountID = profile.ID
			}
		}
		current.Settings.Directories, current.Settings.Script = nil, ""
		if err := writeCertRecord(current); err != nil {
			t.Fatal(err)
		}
		validated.Store(false)
		renewal, err := renewDuePublicCertificates()
		if err != nil || len(renewal.Renewed) != 1 || !validated.Load() || len(api.added) != 1 || !slices.Equal(api.removed, []string{"101"}) {
			t.Fatalf("ESA renewal failed: %v, %v, %+v", renewal.Failed, err, api)
		}
		updated, err := readCertRecord("demo")
		if err != nil || !updated.AutoRenewEnabled || updated.Settings.DNSAccountID != current.Settings.DNSAccountID {
			t.Fatal("lost DNS profile during renewal", err)
		}
	})
}

func TestManagedRenewalFailures(t *testing.T) {
	isolateCertData(t)
	settings := &certificateSettings{Method: "dns", Directories: []string{filepath.Join(t.TempDir(), "unmounted")}}
	if err := validateCertificateDeployment(settings, true); err == nil {
		t.Fatal("invalid directory not detected on initial issue")
	}
	if err := validateCertificateDeployment(settings, false); err != nil {
		t.Fatal("missing directory blocked cron", err)
	}
	dir := filepath.Dir(certRecordPath("demo"))
	record := CertRecord{Name: "demo", CertType: "public", CloudflareDNS: true, CertDir: dir, Settings: settings, AutoRenewEnabled: true}
	configureManagedRenewal(&record, func() error { return errors.New("cron unavailable") })
	token := "unused-token"
	if err := publishCertificateFiles(dir, record, &token, []certificateFile{{name: "server.crt", content: []byte("issued")}}, nil); err != nil {
		t.Fatal(err)
	}
	saved, err := readCertRecord("demo")
	if err != nil || saved.AutoRenewEnabled || !strings.Contains(saved.LastRenewError, "cron unavailable") {
		t.Fatal("schedule failure not retained", err)
	}
	if _, err := os.Stat(filepath.Join(dir, cloudflareDNSTokenFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("token saved without schedule")
	}
	if contents, err := os.ReadFile(filepath.Join(dir, "server.crt")); err != nil || string(contents) != "issued" {
		t.Fatal("certificate lost after cron failure", err)
	}
}
