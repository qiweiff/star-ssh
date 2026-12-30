package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func demoDeployment() composeDeployment {
	return composeDeployment{
		ID: "compose-demo", Instance: strings.Repeat("1", 32), VolumeOwner: strings.Repeat("a", 32), Binding: composeBinding{Mode: "local", Port: 32123},
		Template: composeRecipe{Image: "docker.io/example/demo", Tag: "1.0.1", Digest: "sha256:" + strings.Repeat("a", 64),
			Port: 8080, DataPath: "/data", Environment: map[string]string{"MODE": "testing"}, HealthPath: "/health"},
	}
}

func TestComposeRendering(t *testing.T) {
	d := demoDeployment()
	raw, err := d.render()
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Volumes map[string]struct {
			External bool
			Name     string
		}
		Services map[string]struct {
			Image          string
			Ports, Volumes []string
			Healthcheck    struct{ Test []string }
			Environment    map[string]string
		}
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	s := doc.Services["app"]
	if len(doc.Volumes) != 1 || !doc.Volumes["data"].External || doc.Volumes["data"].Name != d.volume() {
		t.Fatal("data volume must be explicitly provisioned and retained")
	}
	if len(doc.Services) != 1 || s.Image != d.Template.Image+"@"+d.Template.Digest ||
		strings.Join(s.Ports, ",") != "127.0.0.1:32123:8080" || strings.Join(s.Volumes, ",") != "data:/data" ||
		s.Environment["MODE"] != "testing" || strings.Join(s.Healthcheck.Test, " ") != "CMD wget -q -O /dev/null http://127.0.0.1:8080/health" {
		t.Fatalf("unexpected service %+v", s)
	}
}

func TestComposeRuntimeValidation(t *testing.T) {
	d := demoDeployment()
	ports := `{"8080/tcp":[{"HostIp":"127.0.0.1","HostPort":"32123"}]}`
	volume := `[{"Type":"volume","Name":"starssh-compose-demo_data","Destination":"/data","RW":true}]`
	if !d.matchesRuntime(ports, volume) {
		t.Fatal("valid port and volume were rejected")
	}
	for _, edit := range [][2]string{
		{"8080/tcp", "9090/tcp"}, {"127.0.0.1", "0.0.0.0"}, {"32123", "32124"},
		{"volume", "bind"}, {"starssh-compose-demo_data", "other"}, {"/data", "/somewhere"}, {"true", "false"},
	} {
		if d.matchesRuntime(strings.ReplaceAll(ports, edit[0], edit[1]), strings.ReplaceAll(volume, edit[0], edit[1])) {
			t.Errorf("accepted changed runtime %s", edit[1])
		}
	}
	if d.matchesRuntime("{}", volume) || d.matchesRuntime(ports, "[]") ||
		d.matchesRuntime(`{"extra/tcp":[],`+ports[1:], volume) ||
		d.matchesRuntime(ports, `[{},`+volume[1:]) {
		t.Fatal("accepted extra or missing resources")
	}
}

func TestComposeLockIsExclusive(t *testing.T) {
	dir := t.TempDir()
	lock, err := lockCompose(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if other, e := lockCompose(dir); e == nil {
		other.Close()
		t.Fatal("concurrent operation acquired the same lock")
	}
}

func TestComposeRequestBoundary(t *testing.T) {
	d := demoDeployment()
	valid := composeStoreRequest{ID: d.ID, Template: d.Template}
	valid.Request.Type = "install"
	valid.Request.Binding = &composeBinding{Mode: "local", Port: 10001}
	raw, _ := json.Marshal(valid)
	if _, err := readComposeStoreRequest(bytes.NewReader(raw)); err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{
		{"compose-demo", "compose-../demo"}, {"compose-demo", "compose-star-ssh-sync"}, {"docker.io/example/demo", "evil.invalid/other/app"},
		{"1.0.1", "latest"}, {"testing", "$HOME"}, {"testing", "var\n"}, {"10001", "65536"}, {"10001", "0"}, {"install", "up"},
		{"/data", "/data/../run"}, {"/health", "/health?admin"}, {`"image":`, `"command":"sh","image":`},
	} {
		changed := strings.Replace(string(raw), pair[0], pair[1], 1)
		if _, err := readComposeStoreRequest(strings.NewReader(changed)); err == nil {
			t.Errorf("accepted %s", pair[1])
		}
	}
	for _, text := range []string{string(raw) + "{}", string(raw) + strings.Repeat(" ", 16384)} {
		if _, err := readComposeStoreRequest(strings.NewReader(text)); err == nil {
			t.Error("ignored trailing input")
		}
	}
}

func TestComposeOwnership(t *testing.T) {
	dir := t.TempDir()
	d := demoDeployment()
	raw, _ := d.render()
	path := filepath.Join(dir, "compose.yaml")
	saved := filepath.Join(dir, "retained.json")
	write := func(p string, b []byte) {
		if err := writeAtomicFile(p, b, 0600); err != nil {
			t.Fatal(err)
		}
	}
	read := func(ok, retained bool) {
		t.Helper()
		got, keep, err := readComposeDeployment(dir, d.ID)
		if ok {
			if err != nil || got.Instance != d.Instance || keep != retained {
				t.Fatalf("expected retained=%v, got %v %v", retained, keep, err)
			}
		} else if !errors.Is(err, errComposeChanged) {
			t.Fatalf("expected conflict, got %v", err)
		}
	}
	write(path, raw)
	read(true, false)
	write(path, bytes.Replace(raw, []byte(`"restart":`), []byte(`"privileged":true, "restart":`), 1))
	read(false, false)
	write(saved, raw)
	read(false, false)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	read(true, true)
	pending := d
	pending.Provisioning = true
	reservation, err := pending.render()
	if err != nil {
		t.Fatal(err)
	}
	write(saved, reservation)
	read(true, true)
	if err := os.Rename(saved, path); err != nil {
		t.Fatal(err)
	}
	read(false, false)
	if err := os.Rename(path, saved); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(saved, path); err != nil {
		t.Fatal(err)
	}
	read(false, false)
}
