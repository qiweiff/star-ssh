package main

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestComposeBindings(t *testing.T) {
	for _, test := range []struct {
		b       composeBinding
		mapping string
	}{
		{composeBinding{Mode: "local", Port: 32123}, "127.0.0.1:32123:8080"},
		{composeBinding{Mode: "ip", IP: "10.1.0.5", Port: 32123}, "10.1.0.5:32123:8080"},
		{composeBinding{Mode: "ip", IP: "2001:db8::1", Port: 80}, "[2001:db8::1]:80:8080"},
		{composeBinding{Mode: "all", Port: 65535}, "0.0.0.0:65535:8080"},
		{composeBinding{Mode: "none"}, ""},
	} {
		d := demoDeployment()
		d.Binding = test.b
		raw, err := d.render()
		if err != nil {
			t.Fatal(err)
		}
		var doc struct{ Services map[string]map[string]any }
		if err = json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		p, has := doc.Services["app"]["ports"]
		if test.mapping == "" {
			if has {
				t.Fatalf("unexpected ports %v", p)
			}
			for _, bindings := range []string{"null", "{}"} {
				if !d.matchesRuntime(bindings, `[{"Type":"volume","Name":"starssh-compose-demo_data","Destination":"/data","RW":true}]`) {
					t.Fatal("unpublished port rejected")
				}
			}
			if d.matchesRuntime(`{"8080/tcp":[{"HostIp":"0.0.0.0","HostPort":"8080"}]}`, `[{"Type":"volume","Name":"starssh-compose-demo_data","Destination":"/data","RW":true}]`) {
				t.Fatal("unexpected host port")
			}
		} else if !has || len(p.([]any)) != 1 || p.([]any)[0] != test.mapping {
			t.Errorf("got %v want %s", p, test.mapping)
		}
		if !strings.Contains(string(raw), "http://127.0.0.1:8080/health") {
			t.Error("health check followed host binding")
		}
	}
}

func TestComposeBindingBoundary(t *testing.T) {
	d := demoDeployment()
	request := composeStoreRequest{ID: d.ID, Template: d.Template}
	request.Request.Type = "rebind"
	request.Request.Instance = d.Instance
	request.Request.Previous = &d.Binding
	decode := func(ok bool) {
		t.Helper()
		raw, e := json.Marshal(request)
		if e != nil {
			t.Fatal(e)
		}
		if _, e = readComposeStoreRequest(strings.NewReader(string(raw))); (e == nil) != ok {
			t.Fatalf("unexpected validation result %v for %+v", e, request.Request)
		}
	}
	decode(false)
	for _, b := range []composeBinding{
		{Mode: "ip", IP: "localhost", Port: 1}, {Mode: "ip", IP: "10.1.0.3:45", Port: 1}, {Mode: "ip", IP: "::", Port: 2},
		{Mode: "ip", IP: "ff02::1", Port: 1}, {Mode: "ip", IP: "::ffff:127.0.0.1", Port: 1}, {Mode: "ip", IP: "fe80::1%abc", Port: 1},
		{Mode: "ip", IP: "0.0.0.0", Port: 9}, {Mode: "none", Port: 9}, {Mode: "none", IP: "127.0.0.1"},
		{Mode: "local", IP: "0.0.0.0", Port: 80}, {Mode: "all"}, {Mode: "all", IP: "::", Port: 80}, {Mode: "host", Port: 8},
	} {
		request.Request.Binding = &b
		decode(false)
	}
	request.Request.Binding = &composeBinding{Mode: "none"}
	decode(true)
	request.Request.Previous = nil
	decode(false)
	request.Request.Type = "start"
	decode(false)
	request.Request.Type = "install"
	request.Request.Instance = ""
	decode(true)
	request.Request.Type = "recover"
	request.Request.Binding = nil
	request.Request.Instance = d.Instance
	decode(false)
	request.Request.Rollback = &composeRollback{Binding: d.Binding, Attempt: composeBinding{Mode: "none"}}
	decode(true)
	request.Request.Type = "start"
	decode(false)
	request.Request.Rollback = nil
	for _, action := range []string{"start", "restart"} {
		request.Request.Type = action
		request.Request.Previous = nil
		decode(false)
		request.Request.Previous = &d.Binding
		decode(true)
	}
}

func TestComposeRuntimeActualHostPorts(t *testing.T) {
	d := demoDeployment()
	port := `{"8080/tcp":[{"HostIp":"127.0.0.1","HostPort":"32123"}],"9000/tcp":null}`
	if !d.matchesPorts(port, true) || d.matchesPorts("{}", true) {
		t.Fatal("expected only the selected mapping")
	}
	d.Binding = composeBinding{Mode: "none"}
	if d.matchesPorts(port, true) || !d.matchesPorts(`{"8080/tcp":null}`, true) {
		t.Fatal("container exposes a host port")
	}
}

func TestComposeCheckBindingBeforeRecreate(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	b := composeBinding{Mode: "local", Port: uint16(l.Addr().(*net.TCPAddr).Port)}
	if b.checkAvailable(composeBinding{}) == nil {
		t.Fatal("accepted occupied port")
	}
	b.Mode = "all"
	if e := b.checkAvailable(composeBinding{Mode: "local", Port: b.Port}); e != nil {
		t.Fatal("own socket should be replaced by Docker", e)
	}
}

func TestComposePendingChangeIsRecoverable(t *testing.T) {
	dir := t.TempDir()
	d := demoDeployment()
	file := filepath.Join(dir, "compose.yaml")
	first, _ := d.render()
	if err := writeAtomicFile(file, first, 0600); err != nil {
		t.Fatal(err)
	}
	next := d
	next.Binding = composeBinding{Mode: "none"}
	next.Rollback = &composeRollback{Binding: d.Binding, Attempt: next.Binding, Running: true}
	if err := d.replaceManifest(dir, next); err != nil {
		t.Fatal(err)
	}
	if err := d.replaceManifest(dir, next); !errors.Is(err, errComposeChanged) {
		t.Fatal("stale update", err)
	}
	saved, keep, err := readComposeDeployment(dir, d.ID)
	if err != nil || keep || saved.Rollback == nil || !saved.Rollback.Running || saved.Rollback.Binding != d.Binding || saved.Binding != next.Binding {
		t.Fatal("cannot recover prior binding")
	}
	if err = saved.replaceManifest(dir, d); err != nil {
		t.Fatal(err)
	}
	current, err := os.ReadFile(file)
	if err != nil || string(first) != string(current) {
		t.Fatal("restore changed the original manifest")
	}
}
