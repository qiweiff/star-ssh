package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNginxTarget(t *testing.T) {
	for _, tc := range []struct{ os, version, codename, want string }{
		{"ubuntu", "22.04", "jammy", "ubuntu/jammy"},
		{"debian", "13", "trixie", "debian/trixie"},
		{"alpine", "3.23.2", "", "alpine/v3.23"},
		{"rocky", "9.6", "", "centos/9"},
		{"amzn", "2023", "", "amzn/2023"},
		{"sles", "15.6", "", "sles/15"},
		{"ubuntu", "22.04", "invalid/path", ""},
		{"unknown", "20", "", ""},
	} {
		got := nginxRepository(map[string]string{"ID": tc.os, "VERSION_ID": tc.version, "VERSION_CODENAME": tc.codename})
		if got != tc.want {
			t.Fatalf("%s: got %q, want %q", tc.os, got, tc.want)
		}
	}
}

func TestNginxDebChecksSignedIndexAndPackage(t *testing.T) {
	if keys, err := nginxPGPKeyring(); err != nil || len(keys) == 0 {
		t.Fatalf("missing embedded keyring: %v", err)
	}
	pkg := []byte("sample deb")
	index := []byte("Package: nginx\nArchitecture: arm64\nVersion: 1.30.0-1~jammy\nSHA256: " + nginxDigest(pkg) + "\n")
	release := fmt.Sprintf("Origin: nginx\r\nCodename: jammy\r\nSHA256:\r\n %s %d nginx/binary-arm64/Packages\r\n", nginxDigest(index), len(index))
	if !nginxDebMatches(release, index, pkg, "jammy", "arm64", "1.30.0") {
		t.Fatal("valid signed index with CRLF was rejected")
	}
	if nginxDebMatches(release, index, []byte("modified"), "jammy", "arm64", "1.30.0") ||
		nginxDebMatches(release, append(index, ' '), pkg, "jammy", "arm64", "1.30.0") ||
		nginxDebMatches(release, index, pkg, "jammy", "amd64", "1.30.0") ||
		nginxDebMatches(release, index, pkg, "trixie", "arm64", "1.30.0") ||
		nginxDebMatches(release, index, pkg, "jammy", "arm64", "1.30.1") {
		t.Fatal("accepted an inconsistent package")
	}
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for name, data := range map[string][]byte{"InRelease": []byte(release), "Packages": index, "nginx.deb": pkg} {
		if err := tw.WriteHeader(&tar.Header{Name: name, Size: int64(len(data)), Mode: 0600}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := officialNginxBinary(nginxTarget{"linux-arm64", "ubuntu/jammy"}, buf.Bytes(), "1.30.0"); err == nil || !strings.Contains(err.Error(), "签名验证失败") {
		t.Fatalf("unsigned release file: %v", err)
	}
}

func TestNginxExtractsOnlyBinary(t *testing.T) {
	for _, valid := range []bool{false, true} {
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gz)
		files := []string{"../usr/sbin/nginx", "/usr/sbin/nginx", "etc/nginx/nginx.conf", "usr/sbin/nginx-debug"}
		if valid {
			files = append(files, "./usr/sbin/nginx")
		}
		for _, name := range files {
			if err := tw.WriteHeader(&tar.Header{Name: name, Size: int64(len(name)), Mode: 0755}); err != nil {
				t.Fatal(err)
			}
			if _, err := tw.Write([]byte(name)); err != nil {
				t.Fatal(err)
			}
		}
		if err := tw.Close(); err != nil {
			t.Fatal(err)
		}
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
		data, err := nginxFromArchive(buf.Bytes())
		if (err == nil) != valid || (valid && string(data) != "./usr/sbin/nginx") {
			t.Fatal(valid, err, string(data))
		}
	}
}

func TestNginxSwitchPreservesStoppedSites(t *testing.T) {
	isolateCertData(t)
	paths := mustNginxPaths()
	candidate := []byte("#!/bin/sh\nif [ \"$1\" = -v ]; then echo 'nginx version: nginx/1.30.1'; exit 0; fi\n")
	if err := installManagedNginx(paths, candidate, "1.30.1", "bundled"); err != nil {
		t.Fatal(err)
	}
	site := filepath.Join(paths.confD, "example.conf")
	writeTestNginxFile(t, site, "unchanged", 0600)
	writeTestNginxFile(t, paths.conf, "previous", 0600)
	bad := append(bytes.Clone(candidate), []byte("exit 1\n")...)
	if err := installManagedNginx(paths, bad, "1.30.1", "stable"); err == nil || !strings.Contains(err.Error(), "不兼容") {
		t.Fatalf("config failure: %v", err)
	}
	if err := installManagedNginx(paths, bad, "1.30.2", "stable"); err == nil {
		t.Fatal("mismatched version accepted")
	}
	for path, want := range map[string]string{paths.conf: "previous", paths.bin: string(candidate), paths.bin + ".source": "bundled", site: "unchanged"} {
		if b, err := os.ReadFile(path); err != nil || string(b) != want {
			t.Fatalf("unexpected change in %s: %v", path, err)
		}
	}
	if err := installManagedNginx(paths, candidate, "1.30.1", "stable"); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(site); err != nil || string(b) != "unchanged" {
		t.Fatal("site overwritten")
	}
	if b, err := os.ReadFile(paths.bin + ".source"); err != nil || string(b) != "stable" {
		t.Fatal("source not updated")
	}
	if _, live := readRunningNginxPID(paths.pid); live {
		t.Fatal("started a stopped instance")
	}
	if _, err := installSiteCertsNginx(paths.bin, "stable", "1.30.1", nginxDigest(candidate)); err == nil {
		t.Fatal("accepted non-staging path")
	}
	if _, err := os.Stat(paths.bin); err != nil {
		t.Fatal(err)
	}
}

func TestLiveNginxInstallRollback(t *testing.T) {
	binary := os.Getenv("STAR_SSH_TEST_NGINX")
	if binary == "" {
		t.Skip("requires the bundled nginx")
	}
	isolateCertData(t)
	old := hostServices
	hostServices = serviceManager{root: t.TempDir(), kind: systemd}
	t.Cleanup(func() { hostServices = old })
	paths := mustNginxPaths()
	data, err := os.ReadFile(binary)
	if err != nil {
		t.Fatal(err)
	}
	version, err := nginxVersion(binary)
	if err != nil {
		t.Fatal(err)
	}
	if err := installManagedNginx(paths, data, strings.TrimPrefix(version, "nginx/"), "bundled"); err != nil {
		t.Fatal(err)
	}
	if err := runNginx(paths); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := stopNginxProcess(paths); err != nil {
			t.Error(err)
		}
	})
	waitForNginxTest(t, func() bool { _, live := readRunningNginxPID(paths.pid); return live })
	failed := []byte("#!/bin/sh\ncase \"$*\" in *-v*) echo 'nginx version: nginx/1.31.2';; *-t*) exit 0;; *) exit 1;; esac\n")
	if err := installManagedNginx(paths, failed, "1.31.2", "mainline"); err == nil || !strings.Contains(err.Error(), "已撤销切换") {
		t.Fatalf("startup failure: %v", err)
	}
	waitForNginxTest(t, func() bool { pid, live := readRunningNginxPID(paths.pid); return live && isNginxExecutable(paths, pid) })
	// A successful parent without a surviving master must be rolled back too.
	noMaster := bytes.ReplaceAll(failed, []byte("exit 1"), []byte("exit 0"))
	if err := installManagedNginx(paths, noMaster, "1.31.2", "mainline"); err == nil || !strings.Contains(err.Error(), "未检测到") || !strings.Contains(err.Error(), "已撤销切换") {
		t.Fatalf("missing master: %v", err)
	}
	if _, err := os.Stat(hostServices.path(nginxService(paths))); !os.IsNotExist(err) {
		t.Fatal("switch registered a manually started instance")
	}
	if b, err := os.ReadFile(paths.bin); err != nil || !bytes.Equal(b, data) {
		t.Fatal("original not restored")
	}
	if b, err := os.ReadFile(paths.bin + ".source"); err != nil || string(b) != "bundled" {
		t.Fatal("marker not restored")
	}
}
