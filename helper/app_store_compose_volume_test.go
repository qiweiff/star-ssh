package main

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRetainedVolumeRequest(t *testing.T) {
	d := demoDeployment()
	r := composeStoreRequest{ID: d.ID, Template: d.Template}
	r.Request.Instance = d.Instance
	r.Request.Confirm = d.volume()
	for _, action := range []string{"deleteVolume", "clearVolumeRecord"} {
		r.Request.Type = action
		raw, _ := json.Marshal(r)
		if _, err := readComposeStoreRequest(bytes.NewReader(raw)); err != nil {
			t.Fatal(err)
		}
		for _, pair := range [][2]string{
			{d.volume(), ""}, {d.volume(), "starssh-compose-other_data"}, {d.Instance, ""},
			{action, "uninstall"}, {`"confirm":`, `"binding":{"mode":"none"},"confirm":`},
		} {
			if _, err := readComposeStoreRequest(strings.NewReader(strings.Replace(string(raw), pair[0], pair[1], 1))); err == nil {
				t.Fatalf("accepted %s with %q", action, pair[1])
			}
		}
	}
}

func TestRemoveRetainedVolume(t *testing.T) {
	for _, tc := range []struct {
		scenario string
		clear    bool
		removed  bool
		success  bool
	}{
		{"reinstalled", false, true, true}, // deployment and original volume have different owners
		{"installed", false, false, false},
		{"provisioning", false, false, false},
		{"stale", false, false, false},
		{"tampered", false, false, false},
		{"foreign", false, false, false},
		{"in-use", false, false, false},
		{"missing", false, false, false},
		{"docker-error", false, true, false},
		{"missing", true, false, true},
		{"reappeared", true, false, false},
		{"probe-error", true, false, false},
	} {
		t.Run(tc.scenario, func(t *testing.T) {
			dir := t.TempDir()
			d := demoDeployment()
			d.Provisioning = tc.scenario == "provisioning"
			raw, err := d.render()
			if err != nil {
				t.Fatal(err)
			}
			if tc.scenario == "tampered" {
				raw = append(raw, ' ')
			}
			saved := filepath.Join(dir, "retained.json")
			if tc.scenario == "installed" {
				saved = filepath.Join(dir, "compose.yaml")
			}
			if err = os.WriteFile(saved, raw, 0600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir)
			t.Setenv("SCENARIO", tc.scenario)
			t.Setenv("DIR", dir)
			t.Setenv("OWNER", d.VolumeOwner)
			t.Setenv("VOLUME", d.volume())
			const docker = `#!/bin/sh
[ "$DOCKER_CONTEXT" = default ] || exit 3
case "$1 $2" in
  "ps -a") case "$*" in *volume=*) if [ "$SCENARIO" = in-use ]; then echo 'container'; fi;; esac;;
  "network ls") ;;
  "volume ls")
    if [ "$SCENARIO" = probe-error ]; then exit 1; fi
    if [ "$SCENARIO" != missing ]; then echo "$VOLUME"; fi;;
  "volume inspect")
    if [ "$SCENARIO" = foreign ]; then OWNER=other; fi
    echo "$OWNER starssh-compose-demo local 0";;
  "volume rm")
    echo "$*" >> "$DIR/attempt"
    if [ "$SCENARIO" = docker-error ]; then exit 1; fi;;
  *) exit 2;;
esac
`
			if err = os.WriteFile(filepath.Join(dir, "docker"), []byte(docker), 0700); err != nil {
				t.Fatal(err)
			}
			r := composeStoreRequest{ID: d.ID, Template: d.Template}
			r.Request.Type, r.Request.Confirm, r.Request.Instance = "deleteVolume", d.volume(), d.Instance
			if tc.clear {
				r.Request.Type = "clearVolumeRecord"
			}
			if tc.scenario == "stale" {
				r.Request.Instance = strings.Repeat("2", 32)
			}
			err = d.removeRetainedVolume(context.Background(), dir, r)
			if (err == nil) != tc.success {
				t.Fatalf("unexpected result: %v", err)
			}
			attempt, e := os.ReadFile(filepath.Join(dir, "attempt"))
			if tc.removed && string(attempt) != "volume rm "+d.volume()+"\n" || !tc.removed && !os.IsNotExist(e) {
				t.Fatalf("unexpected Docker removal: %s, %v", attempt, e)
			}
			after, e := os.ReadFile(saved)
			if tc.success && !os.IsNotExist(e) || !tc.success && !bytes.Equal(after, raw) {
				t.Fatal("unexpected change to deployment record")
			}
		})
	}
}
