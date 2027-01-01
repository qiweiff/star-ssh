package main

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestStoreValidationDistinguishesUnavailableSystemBus(t *testing.T) {
	fallback := errors.New("version check failed")
	for _, output := range []string{
		"Failed to connect to system scope bus via local transport: No such file or directory",
		"Failed to connect to bus: No such file or directory",
	} {
		err := storeValidationError(output+" secret", errors.New("exit 1"), fallback)
		if !strings.Contains(err.Error(), "D-Bus") || strings.Contains(err.Error(), "secret") {
			t.Fatalf("unexpected diagnostic: %v", err)
		}
	}
	if err := storeValidationError("secret", context.DeadlineExceeded, fallback); !strings.Contains(err.Error(), "超时") {
		t.Fatal(err)
	}
	if storeValidationError("1.0", nil, fallback) != fallback {
		t.Fatal("a different version should keep the original error")
	}
}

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
	if !ownStoreUnit(properties, expected, true) || !ownStoreUnit("LoadState=not-found\nFragmentPath=\nDropInPaths=", expected, false) {
		t.Fatal("expected unit unavailable")
	}
	for _, foreign := range []string{properties + "/etc/systemd/system/custom.conf", strings.Replace(properties, "/etc/", "/usr/lib/", 1), strings.Replace(properties, "loaded", "masked", 1), ""} {
		if ownStoreUnit(foreign, expected, true) {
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
		if storePath.MatchString(p) {
			t.Fatal("unexpected unit path")
		}
	}
	if validStoreUpload("../upload-"+strings.Repeat("f", 32)+".zip", "zip") || storeRelease.MatchString("release-1.2.3-7/..") {
		t.Fatal("escaped path accepted")
	}
}

func TestXrayFailedTransferPreservesActiveRelease(t *testing.T) {
	dir := t.TempDir()
	previous := "release-1.2.3-123"
	if err := switchStoreRelease(dir, previous); err != nil {
		t.Fatal(err)
	}
	name := "upload-" + strings.Repeat("a", 32) + ".zip"
	if err := os.WriteFile(filepath.Join(dir, name), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := xrayAdapter.install(storeSpecs["xray"], storeStatus{Dir: dir}, []storeService{xrayAdapter.service(dir, "xray")}, previous, name, "1.2.4", strings.Repeat("0", 64)); err == nil {
		t.Fatal("accepted wrong digest")
	}
	if dest, err := os.Readlink(filepath.Join(dir, "active")); err != nil || dest != previous {
		t.Fatal("previous release lost")
	}
	if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
		t.Fatal("upload not removed")
	}
}

func TestStoreServiceRegistryAndRouting(t *testing.T) {
	names := map[string]bool{}
	for app, spec := range storeSpecs {
		if len(spec.Services) == 0 {
			if spec.Archive != "" {
				t.Fatalf("%s lacks services", app)
			}
			continue
		}
		adapter, ok := storeAdapters[spec.Adapter]
		if !ok || spec.Archive == "" || adapter.extract == nil || spec.LiveUpgrade && len(spec.Services) != 1 {
			t.Fatal("invalid service package", app)
		}
		paths := map[string]bool{}
		for _, id := range spec.Services {
			svc := adapter.service("/example", id)
			if names[id] || paths[svc.config] || svc.id != id || svc.unit.name != "star-ssh-"+id || svc.check == nil {
				t.Fatal("invalid service", id)
			}
			names[id], paths[svc.config] = true, true
			for _, verb := range []string{"read", "start", "stop", "restart", "enable", "disable", "logs"} {
				r, err := parseStoreRequest([]string{app, id, verb})
				if err != nil || r.service != id || r.action != verb {
					t.Fatal(app, id, verb, err)
				}
			}
		}
	}
	for _, args := range [][]string{{"frp", "frps", "status"}, {"frp", "frps", "uninstall"}, {"xray", "frpc", "read"}, {"tool-x", "xray", "logs"}, {"tool-x", "start"}, {"nginx", "status"}, {"xray", "xray", "apply"}, {"frp", "frpc;id", "stop"}} {
		if _, err := parseStoreRequest(args); err == nil {
			t.Fatal("allowed wrong scope", args)
		}
	}
}

func TestStorePackageRequiresAllServicesIdleUnlessLiveUpgrade(t *testing.T) {
	spec := storeSpec{Services: []string{"first", "second"}}
	for _, test := range []struct {
		first, second, want string
		idle                bool
	}{
		{"failed", "stopped", "failed", true}, {"running", "failed", "running", false},
		{"stopped", "running", "running", false}, {"running", "starting", "starting", false},
		{"stopping", "running", "stopping", false}, {"stopped", "stopped", "stopped", true},
	} {
		st := storeStatus{Services: map[string]storeServiceStatus{"first": {State: test.first}, "second": {State: test.second}}}
		st.State = storePackageState(st.Services)
		if st.State != test.want {
			t.Fatal("wrong aggregate", test)
		}
		for _, action := range []string{"prepare", "install", "uninstall"} {
			req := storeRequest{action: action, params: []string{"file", "version", "digest", "@" + st.State}}
			if (st.allowPackageAction(spec, req) == nil) != test.idle {
				t.Fatal("package guard", test, action)
			}
		}
	}
	st := storeStatus{Version: "1.0.0", State: "running", Services: map[string]storeServiceStatus{"xray": {State: "running", Configured: true}}}
	if st.allowPackageAction(storeSpecs["xray"], storeRequest{action: "prepare"}) != nil ||
		st.allowPackageAction(storeSpecs["xray"], storeRequest{action: "uninstall"}) == nil {
		t.Fatal("single-service live upgrade")
	}
}

func TestStoreSnapshotScopedAndRecheckedBeforePublish(t *testing.T) {
	st := storeStatus{Dir: t.TempDir(), Version: "1.0.0", Services: map[string]storeServiceStatus{
		"one": {State: "stopped"}, "two": {State: "stopped"},
	}}
	one := storeService{id: "one", config: filepath.Join(st.Dir, "one.json")}
	two := storeService{id: "two", config: filepath.Join(st.Dir, "two.json")}
	a, _ := one.snapshot(st)
	b, _ := two.snapshot(st)
	if a.Revision == b.Revision {
		t.Fatal("revision shared across services")
	}
	one.check = func(_, _, _ string) (storeAttachments, error) {
		return nil, os.WriteFile(one.config, []byte(`{"external":true}`), 0644)
	}
	noop := func() error { return nil }
	for _, rev := range []string{b.Revision, a.Revision} {
		_, err := one.configure(st, storeRequest{action: "apply", params: []string{rev}}, strings.NewReader("{}"), noop, noop)
		if err != errStoreChanged {
			t.Fatal("unsafe apply", err)
		}
	}
	if file, e := os.ReadFile(one.config); e != nil || string(file) != `{"external":true}` {
		t.Fatal("overwrote concurrent edit")
	}
}

func TestStoreRechecksAfterValidationAndBeforeUninstall(t *testing.T) {
	previous := hostServices
	hostServices = testServiceManager(t, systemd)
	t.Cleanup(func() { hostServices = previous })
	dir := t.TempDir()
	const current = "release-1.0.0-123"
	if err := os.Mkdir(filepath.Join(dir, current), 0755); err != nil {
		t.Fatal(err)
	}
	if err := switchStoreRelease(dir, current); err != nil {
		t.Fatal(err)
	}
	script := `#!/bin/sh
root="$STAR_SSH_TEST_SERVICE_ROOT"
case "$2" in
    --property=FragmentPath,DropInPaths,LoadState)
        printf 'LoadState=loaded\nFragmentPath=%s/etc/systemd/system/%s\nDropInPaths=\n' "$root" "$3";;
    --property=ActiveState)
        if [ -e "$root/$4.running" ]; then echo active; else echo inactive; fi;;
    *) echo "$1" >> "$root/operations";;
esac
`
	if err := os.WriteFile(filepath.Join(hostServices.root, "bin", "systemctl"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	svc := xrayAdapter.service(dir, "xray")
	unit := hostServices.path(svc.unit)
	st := storeStatus{Dir: dir, Version: "1.0.0", Services: map[string]storeServiceStatus{"xray": {State: "stopped", Configured: true}}}
	for _, path := range []string{unit, svc.config} {
		if err := os.WriteFile(unit, []byte(svc.unit.customUnit), 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(svc.config, []byte("{}"), 0644); err != nil {
			t.Fatal(err)
		}
		if err := svc.unchanged(filepath.Join(dir, "active"), current, "stopped"); err != nil {
			t.Fatal(err)
		}
		svc.check = func(_, _, _ string) (storeAttachments, error) {
			return nil, os.WriteFile(path, []byte("changed"), 0644)
		}
		if _, err := svc.run(st, current, storeRequest{action: "enable"}, nil); !errors.Is(err, errStoreChanged) {
			t.Fatalf("missed change to %s: %v", path, err)
		}
	}

	// A sibling starts during a lock wait. Neither unit may be removed.
	st = storeStatus{Dir: dir, Services: map[string]storeServiceStatus{}}
	spec := storeSpecs["frp"]
	adapter := frpAdapter
	for _, name := range spec.Services {
		unit := adapter.service(dir, name).unit
		if err := os.WriteFile(hostServices.path(unit), []byte(unit.customUnit), 0644); err != nil {
			t.Fatal(err)
		}
	}
	adapter.lock = func(_ string) (io.Closer, error) {
		return nil, os.WriteFile(filepath.Join(hostServices.root, "star-ssh-frpc.service.running"), nil, 0600)
	}
	if _, err := adapter.command(spec, st, storeRequest{action: "uninstall"}, nil); !errors.Is(err, errStoreChanged) {
		t.Fatal(err)
	}
	ops, err := os.ReadFile(filepath.Join(hostServices.root, "operations"))
	if err != nil || strings.TrimSpace(string(ops)) != "is-enabled\nis-enabled" {
		t.Fatal("unexpected service mutation", string(ops), err)
	}
}

func TestStoreFailedInstallOnlyRemovesItsOwnInitialConfig(t *testing.T) {
	dir := t.TempDir()
	active := filepath.Join(dir, "active")
	for _, mode := range []string{"rollback", "external edit", "replacement", "published"} {
		data := []byte("{}")
		staged, err := stageStoreConfig(dir, data)
		if err != nil {
			t.Fatal(err)
		}
		dest := filepath.Join(dir, mode)
		if err = os.Link(staged, dest); err != nil {
			t.Fatal(err)
		}
		cfg := initialConfig{staged, dest, data}
		switch mode {
		case "external edit":
			err = os.WriteFile(dest, []byte("external"), 0600)
		case "replacement":
			err = writeAtomicFile(dest, data, 0600)
		case "published":
			err = switchStoreRelease(dir, "next")
		}
		if err != nil {
			t.Fatal(err)
		}
		cfg.cleanup(active, "next")
		_, err = os.Stat(dest)
		if (mode == "rollback") != errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s: %v", mode, err)
		}
	}
}
