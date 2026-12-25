package main

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func xrayFixture(t *testing.T, extra string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	binary := make([]byte, 32)
	copy(binary, []byte("\x7fELF\x02\x01"))
	binary[18] = 62
	for _, name := range []string{"xray", "geoip.dat", "geosite.dat", extra} {
		f, err := w.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = f.Write(binary); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestXrayExtractsOnlyKnownFiles(t *testing.T) {
	base := t.TempDir()
	stage := filepath.Join(base, "release")
	if err := os.Mkdir(stage, 0700); err != nil {
		t.Fatal(err)
	}
	data := xrayFixture(t, "../outside")
	if err := extractXray(data, stage, "amd64"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(base, "outside")); !os.IsNotExist(err) {
		t.Fatal("unexpected file outside staging directory")
	}
	if info, err := os.Stat(filepath.Join(stage, "xray")); err != nil || info.Mode().Perm() != 0755 {
		t.Fatal("missing executable permission")
	}
	if err := extractXray(data, t.TempDir(), "arm64"); err == nil {
		t.Fatal("wrong ELF accepted")
	}
	if err := extractXray(xrayFixture(t, "xray"), t.TempDir(), "amd64"); err == nil {
		t.Fatal("duplicate binary accepted")
	}
}

func TestXrayRejectsExternalUnits(t *testing.T) {
	const expected = "/etc/systemd/system/star-ssh-xray.service"
	properties := "LoadState=loaded\nFragmentPath=" + expected + "\nDropInPaths="
	if !ownXrayUnit(properties, expected, true) || !ownXrayUnit("LoadState=not-found\nFragmentPath=\nDropInPaths=", expected, false) {
		t.Fatal("expected unit unavailable")
	}
	for _, foreign := range []string{properties + "/etc/systemd/system/custom.conf", strings.Replace(properties, "/etc/", "/usr/lib/", 1), strings.Replace(properties, "loaded", "masked", 1), ""} {
		if ownXrayUnit(foreign, expected, true) {
			t.Errorf("external unit accepted: %s", foreign)
		}
	}
}

func TestXrayServiceIsolation(t *testing.T) {
	unit := xrayService("/opt/star-ssh-apps/xray").systemdUnit()
	for _, s := range []string{"DynamicUser=yes", "NoNewPrivileges=yes", "BindReadOnlyPaths=/opt/star-ssh-apps/xray/active:", "RuntimeDirectoryMode=0700", "CapabilityBoundingSet=\n"} {
		if !strings.Contains(unit, s) {
			t.Fatalf("missing %q", s)
		}
	}
	for _, p := range []string{"/srv/store\nUser=root", "/srv/:foo", "/srv/%s", "/srv/dir with spaces"} {
		if xrayPath.MatchString(p) {
			t.Fatal("unexpected unit path")
		}
	}
	if xrayUpload.MatchString("../upload-"+strings.Repeat("f", 32)+".zip") || xrayRelease.MatchString("release-1.2.3-7/..") {
		t.Fatal("escaped path accepted")
	}
}

func TestXrayFailedTransferPreservesActiveRelease(t *testing.T) {
	dir := t.TempDir()
	previous := "release-1.2.3-123"
	if err := switchXray(dir, previous); err != nil {
		t.Fatal(err)
	}
	name := "upload-" + strings.Repeat("a", 32) + ".zip"
	if err := os.WriteFile(filepath.Join(dir, name), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := (storeStatus{Dir: dir}).install(xrayService(dir), previous, name, "1.2.4", strings.Repeat("0", 64)); err == nil {
		t.Fatal("accepted wrong digest")
	}
	if dest, err := os.Readlink(filepath.Join(dir, "active")); err != nil || dest != previous {
		t.Fatal("previous release lost")
	}
	if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
		t.Fatal("upload not removed")
	}
}
