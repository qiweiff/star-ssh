package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const frpTestServer = `{"auth":{"method":"token","token":"demo-token"},"bindPort":7000,"allowPorts":[{"start":6100,"end":6200},{"single":6300}]}`
const frpTestClient = `{"auth":{"method":"token","token":"test"},"serverAddr":"frp.example.com","serverPort":7000,"proxies":[{"name":"demo","enabled":false,"type":"tcp","localIP":"127.0.0.1","localPort":8080,"remotePort":6190}]}`

func TestFrpFixedServiceActions(t *testing.T) {
	for _, args := range [][]string{
		{"frp", "frpc", "uninstall"}, {"frp", "frps", "install", "file", "1", "hash", "stopped"},
		{"frp", "start"}, {"frp", "frpc", "apply"}, {"frp", "../frps", "start"}, {"frp", "frps", "read", "other"},
	} {
		if _, err := storeCommand(args, nil); err == nil {
			t.Errorf("accepted %v", args)
		}
	}
	for _, role := range storeSpecs["frp"].Services {
		svc := frpService("/srv/app", role)
		unit := svc.systemdUnit()
		if svc.name != "star-ssh-"+role || !strings.Contains(unit, "BindReadOnlyPaths=/srv/app/"+role+".json:") ||
			!strings.Contains(unit, "DynamicUser=yes") || strings.Contains(unit, "Token") ||
			strings.Contains(unit, "AmbientCapabilities=CAP_NET_BIND_SERVICE") != (role == "frps") {
			t.Fatalf("invalid role isolation for %s", role)
		}
	}
}

func TestFrpOnlyAcceptsSupportedConfigurations(t *testing.T) {
	for role, valid := range map[string]string{"frpc": frpTestClient, "frps": frpTestServer} {
		if e := validateFrpJSON(role, []byte(valid)); e != nil {
			t.Fatal(e)
		}
		for _, bad := range []string{
			strings.Replace(valid, "7000", "65536", 1),
			strings.Replace(valid, `"auth":`, `"includes":["/etc/*"],"auth":`, 1),
			strings.Replace(valid, `"token":`, `"tokenSource":{"type":"exec"},"token":`, 1),
			strings.Replace(valid, `"token":`, `"token":"{{ .Envs.TEST }}","other":`, 1),
			strings.Replace(valid, `"token":"`, `"token":"\u007b\u007b .Envs.TEST }}`, 1),
			strings.Replace(valid, `"method":"token"`, `"method":"oidc"`, 1),
		} {
			if validateFrpJSON(role, []byte(bad)) == nil {
				t.Error("accepted unsupported config")
			}
		}
	}
	for _, bad := range []string{
		frpTestServer,
		strings.Replace(frpTestClient, `"enabled":false,`, "", 1),
		strings.Replace(frpTestClient, "tcp", "http", 1),
		strings.Replace(frpTestClient, "tcp", "stcp", 1),
		strings.Replace(frpTestClient, `"remotePort"`, `"plugin":{},"remotePort"`, 1),
	} {
		if validateFrpJSON("frpc", []byte(bad)) == nil {
			t.Error("accepted unsupported proxy")
		}
	}
}

func TestFrpApplyPreservesOtherRoleAndRollsBack(t *testing.T) {
	st := storeStatus{Dir: t.TempDir(), Version: "0.73.0", Services: map[string]storeServiceStatus{
		"frps": {State: "running", Configured: true},
		"frpc": {State: "running", Configured: true},
	}}
	client := frpAdapter.service(st.Dir, "frpc")
	server := frpAdapter.service(st.Dir, "frps")
	for role, text := range map[string]string{"frps": frpTestServer, "frpc": frpTestClient} {
		if err := os.WriteFile(frpConfigPath(st.Dir, role), []byte(text), 0644); err != nil {
			t.Fatal(err)
		}
	}
	old, err := client.snapshot(st)
	if err != nil {
		t.Fatal(err)
	}
	next := strings.Replace(frpTestClient, "false", "true", 1)
	calls := 0
	restart := func() error {
		calls++
		if calls == 1 {
			return errors.New("busy")
		}
		return nil
	}
	check := func(file string) error {
		if b, e := readFrpFile(file, "frpc"); e != nil || string(b) != next {
			t.Fatal("wrong staged config")
		}
		return nil
	}
	apply := func(rev string, verify func(string) error) error {
		client.check = func(_, file, _ string) (storeAttachments, error) { return nil, verify(file) }
		_, e := client.configure(st, storeRequest{action: "apply", params: []string{rev}}, strings.NewReader(next), func() error { return nil }, restart)
		return e
	}
	if err = apply("stale", check); !errors.Is(err, errStoreChanged) || calls != 0 {
		t.Fatal("ignored stale revision")
	}
	if err = apply(old.Revision, check); err == nil || calls != 2 {
		t.Fatal("expected recovery")
	}
	if now, e := client.snapshot(st); e != nil || now != old {
		t.Fatal("rollback failed")
	}
	if err = apply(old.Revision, check); err != nil || calls != 3 {
		t.Fatal("second apply failed", err)
	}
	if now, e := server.snapshot(st); e != nil || now.Text != frpTestServer {
		t.Fatal("other role changed")
	}
	if err = apply(old.Revision, check); !errors.Is(err, errStoreChanged) {
		t.Fatal("old revision accepted after apply")
	}
}

func TestFrpArchiveOnlyExtractsBothMatchingBinaries(t *testing.T) {
	prefix := "frp_0.73.0_linux_amd64/"
	pack := func(names ...string) []byte {
		var b bytes.Buffer
		gz := gzip.NewWriter(&b)
		w := tar.NewWriter(gz)
		for _, name := range names {
			h := &tar.Header{Name: prefix + name, Typeflag: tar.TypeReg, Size: 64}
			if name == "link" {
				h.Name = prefix + "frpc"
				h.Typeflag = tar.TypeSymlink
				h.Linkname = "/etc/hosts"
				h.Size = 0
			}
			if e := w.WriteHeader(h); e != nil {
				t.Fatal(e)
			}
			if h.Size > 0 {
				elf := make([]byte, 64)
				copy(elf, "\x7fELF\x02\x01")
				elf[16], elf[18], elf[24] = 2, 62, 1
				if _, e := w.Write(elf); e != nil {
					t.Fatal(e)
				}
			}
		}
		if errors.Join(w.Close(), gz.Close()) != nil {
			t.Fatal("test archive")
		}
		return b.Bytes()
	}
	good := pack("frps", "frps.toml", "frpc", "LICENSE")
	dir := t.TempDir()
	if e := extractFrp(good, dir, "0.73.0", "amd64"); e != nil {
		t.Fatal(e)
	}
	if _, e := os.Stat(filepath.Join(dir, "frps.toml")); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("example configuration extracted")
	}
	for _, bad := range [][]byte{pack("frpc"), pack("frps", "frps", "frpc"), pack("frps", "link"), pack("frps", "frpc", "../other"), good[:len(good)-4]} {
		if extractFrp(bad, t.TempDir(), "0.73.0", "amd64") == nil {
			t.Fatal("accepted malformed archive")
		}
	}
	if extractFrp(good, t.TempDir(), "0.73.0", "arm64") == nil {
		t.Fatal("accepted wrong architecture")
	}
}
