package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestStoreCommandsRequireAppAndFixedOperation(t *testing.T) {
	for _, args := range [][]string{nil, {"status"}, {"xray", "apply"}, {"xray", "install"}, {"nginx", "start"}, {"tool-../x", "status"}, {"tool-x;echo", "status"}, {"tool-", "status"}} {
		if _, err := storeCommand(args, nil); err == nil {
			t.Fatalf("accepted %q", args)
		}
	}
}

func TestBinaryInstallAndUninstall(t *testing.T) {
	st := storeStatus{Dir: t.TempDir(), Arch: runtime.GOARCH, State: "stopped"}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	name := "upload-" + strings.Repeat("1", 32) + ".bin"
	install := func(version, expected string, content []byte) error {
		if err := os.WriteFile(filepath.Join(st.Dir, name), content, 0600); err != nil {
			t.Fatal(err)
		}
		_, err := binaryCommand(st, []string{"install", name, version, fmt.Sprintf("%x", sha256.Sum256(content)), expected})
		return err
	}
	if err = install("1.0.0", "@stopped", data); err != nil {
		t.Fatal(err)
	}
	if install("2.0.0", "1.0.0@stopped", []byte("not an ELF")) == nil {
		t.Fatal("installed script")
	}
	if install("2.0.0", "@stopped", data) == nil {
		t.Fatal("accepted stale selection")
	}
	if _, err = binaryCommand(st, []string{"start"}); err == nil {
		t.Fatal("tool must not be executed")
	}
	v, err := binaryCommand(st, []string{"status"})
	if err != nil || v.(storeStatus).Version != "1.0.0" {
		t.Fatal("lost previous release", v, err)
	}
	if err = install("2.0.0", "1.0.0@stopped", data); err != nil {
		t.Fatal(err)
	}
	if _, err = binaryCommand(st, []string{"uninstall"}); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Lstat(filepath.Join(st.Dir, "active")); !os.IsNotExist(err) {
		t.Fatal("stale link")
	}
}

func TestStoreConfigValidationAndRollback(t *testing.T) {
	st := storeStatus{Dir: t.TempDir(), Version: "1.0.0", Services: map[string]storeServiceStatus{"xray": {State: "running", Configured: true}}}
	svc := xrayAdapter.service(st.Dir, "xray")
	path := filepath.Join(st.Dir, "config.json")
	active := filepath.Join(st.Dir, "active")
	if err := os.Mkdir(active, 0755); err != nil {
		t.Fatal(err)
	}
	key := filepath.Join(active, "starssh-tls-previous.key")
	if err := os.WriteFile(key, []byte("previous"), 0644); err != nil {
		t.Fatal(err)
	}
	const oldConfig = `{"previous":true}`
	const nextConfig = `{"next":true}`
	if err := os.WriteFile(path, []byte(oldConfig), 0644); err != nil {
		t.Fatal(err)
	}
	snapshot, _ := svc.snapshot(st)
	count := 0
	invalid := false
	svc.check = func(bin, staged, _ string) (storeAttachments, error) {
		content, err := os.ReadFile(staged)
		if err != nil || string(content) != nextConfig {
			t.Fatal("not testing the proposed content")
		}
		if invalid {
			return nil, errors.New("bad config")
		}
		return func() (func() error, error) {
			return replaceXrayTLS(bin, map[string][]byte{"starssh-tls-new.key": []byte("next")})
		}, nil
	}
	restart := func() error {
		count++
		if count == 1 {
			return errors.New("cannot start")
		}
		return nil
	}
	run := func(action, revision, data string) error {
		_, err := svc.configure(st, storeRequest{action: action, params: []string{revision}}, strings.NewReader(data), func() error { return nil }, restart)
		return err
	}
	if err := run("validate", snapshot.Revision, nextConfig); err != nil {
		t.Fatal(err)
	}
	if run("apply", "stale", nextConfig) == nil || run("apply", snapshot.Revision, "invalid") == nil {
		t.Fatal("unsafe apply")
	}
	invalid = true
	if run("apply", snapshot.Revision, nextConfig) == nil {
		t.Fatal("accepted failed validation")
	}
	if now, _ := svc.snapshot(st); now != snapshot || count != 0 {
		t.Fatal("validation changed the service")
	}
	invalid = false
	if run("apply", snapshot.Revision, nextConfig) == nil {
		t.Fatal("ignored failed restart")
	}
	if now, _ := svc.snapshot(st); now != snapshot || count != 2 {
		t.Fatal("no rollback")
	}
	if prior, e := os.ReadFile(key); e != nil || string(prior) != "previous" {
		t.Fatal("lost previously deployed certificate")
	}
	if _, e := os.Lstat(filepath.Join(active, "starssh-tls-new.key")); !os.IsNotExist(e) {
		t.Fatal("leaked unapplied key")
	}
	if err := run("apply", snapshot.Revision, nextConfig); err != nil || count != 3 {
		t.Fatal(err)
	}
	if _, e := os.Lstat(key); !os.IsNotExist(e) {
		t.Fatal("stale key")
	}
	if run("apply", snapshot.Revision, nextConfig) == nil {
		t.Fatal("stale edit after another save")
	}
	st.Services["xray"] = storeServiceStatus{State: "stopped", Configured: true}
	snapshot, _ = svc.snapshot(st)
	if err := run("apply", snapshot.Revision, nextConfig); err != nil || count != 3 {
		t.Fatal("unexpected start", err)
	}
}

func storeTestCertificate(t *testing.T, name string) {
	t.Helper()
	isolateCertData(t)
	server := httptest.NewTLSServer(nil)
	defer server.Close()
	pair := server.TLS.Certificates[0]
	key, err := x509.MarshalPKCS8PrivateKey(pair.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	if err = writeCertRecord(CertRecord{Name: name, CertType: "public"}); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Dir(certRecordPath(name))
	for filename, block := range map[string]*pem.Block{
		"server.crt": {Type: "CERTIFICATE", Bytes: pair.Certificate[0]},
		"server.key": {Type: "PRIVATE KEY", Bytes: key},
	} {
		if err = os.WriteFile(filepath.Join(dir, filename), pem.EncodeToMemory(block), 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestStoreXrayTLSStaging(t *testing.T) {
	storeTestCertificate(t, "test")
	base := t.TempDir()
	active := filepath.Join(base, "active")
	if err := os.Mkdir(active, 0755); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"xray", "geoip.dat", "geosite.dat"} {
		if err := os.WriteFile(filepath.Join(active, file), []byte("asset"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(base, "config.json")
	data := []byte(`{"inbounds":[{"streamSettings":{"tlsSettings":{"certificates":[{"certificateFile":"/run/star-ssh-xray/app/starssh-tls-dGVzdA.crt","keyFile":"/run/star-ssh-xray/app/starssh-tls-dGVzdA.key"}]}}}]}`)
	if err := os.WriteFile(path, data, 0644); err != nil {
		t.Fatal(err)
	}
	bundle, err := prepareXrayTLS(active, path)
	if err != nil || bundle == nil {
		t.Fatal("failed to stage", err)
	}
	if len(bundle.files) != 2 {
		t.Fatal("expected pair")
	}
	if _, err = os.Lstat(filepath.Join(active, "starssh-tls-dGVzdA.key")); !os.IsNotExist(err) {
		t.Fatal("published key during validation")
	}
	test, err := os.ReadFile(filepath.Join(bundle.dir, "test.json"))
	if err != nil || !bytes.Contains(test, []byte("/run/star-ssh-xray-check/app/")) {
		t.Fatal("staged paths")
	}
	record := certRecordPath("test")
	if err = os.Rename(record, record+".old"); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(record+".old", record); err != nil {
		t.Fatal(err)
	}
	if _, err = xrayTLSFiles(data); err == nil {
		t.Fatal("followed symlink")
	}
}

func TestStoreXrayTLSRejectsUnknownCertificate(t *testing.T) {
	isolateCertData(t)
	input := []byte(`{"inbounds":[{"streamSettings":{"tlsSettings":{"certificates":[{"certificateFile":"/run/star-ssh-xray/app/starssh-tls-dGVzdA.crt","keyFile":"/run/star-ssh-xray/app/starssh-tls-dGVzdA.key"}]}}}]}`)
	if !json.Valid(input) {
		t.Fatal("test fixture")
	}
	if _, err := xrayTLSFiles(input); err == nil {
		t.Fatal("unknown certificate")
	}
	if _, err := xrayTLSFiles(bytes.ReplaceAll(input, []byte("dGVzdA"), []byte("../bad"))); err == nil {
		t.Fatal("accepted path")
	}
}

func TestStoreProtectsActiveCertificate(t *testing.T) {
	storeTestCertificate(t, "test")
	dir := filepath.Join(remoteDataDir(), dataLayout.Persistent.Apps, "xray")
	active := filepath.Join(dir, "release-1.2.3-0")
	if err := os.MkdirAll(active, 0700); err != nil {
		t.Fatal(err)
	}
	if err := switchStoreRelease(dir, filepath.Base(active)); err != nil {
		t.Fatal(err)
	}
	certDir := filepath.Dir(certRecordPath("test"))
	config := filepath.Join(dir, "config.json")
	data := []byte(`{"inbounds":[{"streamSettings":{"tlsSettings":{"certificates":[{"certificateFile":"/run/star-ssh-xray/app/starssh-tls-dGVzdA.crt","keyFile":"/run/star-ssh-xray/app/starssh-tls-dGVzdA.key"}]}}}]}`)
	if err := os.WriteFile(config, data, 0644); err != nil {
		t.Fatal(err)
	}
	expectBlocked := func(err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "Xray-core") {
			t.Fatalf("reference check: %v", err)
		}
	}
	expectBlocked(deleteCertRecord("test"))
	expectBlocked(replaceCertRecord(CertRecord{Name: "test", CertType: "external"}))
	_, err := deleteCertDir(certDir)
	expectBlocked(err)
	aliasDir := filepath.Join(t.TempDir(), "cert")
	if err = os.Symlink(certDir, aliasDir); err != nil {
		t.Fatal(err)
	}
	alias := CertRecord{Name: "alias", CertType: "external", CertPath: filepath.Join(aliasDir, "server.crt"), KeyPath: filepath.Join(certDir, "server.key")}
	if err = replaceCertRecord(alias); err != nil {
		t.Fatal(err)
	}
	_, err = deleteExternalCert(alias.Name, alias.CertPath, alias.KeyPath)
	expectBlocked(err)
	link := filepath.Join(t.TempDir(), "server.key")
	if err = os.Symlink(alias.KeyPath, link); err != nil {
		t.Fatal(err)
	}
	if err = checkXrayExternalCertificateFiles(link); err != nil {
		t.Fatal("a final symlink can be unlinked safely", err)
	}
	expectBlocked(checkXrayExternalCertificateFiles(link, alias.KeyPath))
	if err = deleteCertRecord("other"); err != nil {
		t.Fatal(err)
	}
	if r, e := readCertRecord("test"); e != nil || r.CertType != "public" {
		t.Fatal("changed referenced certificate", e)
	}

	// A manually edited file doesn't remove the private key from the mounted release.
	if err = os.WriteFile(config, []byte("{}"), 0644); err != nil {
		t.Fatal(err)
	}
	if err = writeXrayTLS(active, map[string][]byte{"starssh-tls-dGVzdA.key": []byte("fixture")}); err != nil {
		t.Fatal(err)
	}
	expectBlocked(deleteCertRecord("test"))
	expectBlocked(checkXrayExternalCertificateFiles(filepath.Join(active, "starssh-tls-dGVzdA.key")))
	if err = writeXrayTLS(active, nil); err != nil {
		t.Fatal(err)
	}
	if err = checkXrayCertificateReferences(certDir); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(config, data, 0644); err != nil {
		t.Fatal(err)
	}
	if err = os.Remove(filepath.Join(dir, "active")); err != nil {
		t.Fatal(err)
	}
	if _, err = deleteCertDir(certDir); err != nil {
		t.Fatal("retained config pinned a certificate after uninstall", err)
	}
}
