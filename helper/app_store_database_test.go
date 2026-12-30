package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func testDBDeployment(engine string) composeDeployment {
	id := "compose-" + engine
	p := databaseProfiles[id]
	tag := map[string]string{"redis": "7.4.12-alpine", "mysql": "8.4.13.1", "postgres": "17.12-bookworm"}[engine]
	return composeDeployment{ID: id, Instance: strings.Repeat("a", 32), VolumeOwner: strings.Repeat("b", 32),
		Binding: composeBinding{Mode: "none"},
		Template: composeRecipe{Database: engine, Image: "docker.io/library/" + engine, Tag: tag,
			Digest: "sha256:" + strings.Repeat("c", 64), Environment: map[string]string{}, Port: p.Port, DataPath: p.DataPath}}
}

func TestDatabaseRecipeAndPrivateFiles(t *testing.T) {
	for _, engine := range []string{"redis", "mysql", "postgres"} {
		t.Run(engine, func(t *testing.T) {
			d := testDBDeployment(engine)
			dir := t.TempDir()
			secret, text, err := databaseFiles(dir, engine, true)
			if err != nil || !dbPasswordPattern.MatchString(secret) || !dbConfigs[engine].valid(text) {
				t.Fatal("initial config", err)
			}
			body, err := d.render()
			if err != nil || bytes.Contains(body, []byte(secret)) || !bytes.Contains(body, []byte(`"read_only": true`)) || bytes.Contains(body, []byte("wget")) {
				t.Fatal("unexpected service definition", err)
			}
			again, _, err := databaseFiles(dir, engine, true)
			if err != nil || again != secret {
				t.Fatal("changed retained credentials")
			}
			for _, edit := range []func(*composeRecipe){
				func(r *composeRecipe) { r.Image = "docker.io/library/other" },
				func(r *composeRecipe) { r.DataPath = "/other" },
				func(r *composeRecipe) { r.Port++ },
				func(r *composeRecipe) { r.Tag = "10.0" },
				func(r *composeRecipe) { r.Database = "" },
				func(r *composeRecipe) { r.HealthPath = "/health" },
				func(r *composeRecipe) { r.Environment = map[string]string{"PASSWORD": "value"} },
			} {
				r := d.Template
				edit(&r)
				if r.valid(d.ID) {
					t.Error("profile mismatch accepted")
				}
			}
			if d.Template.valid("compose-other") || dbConfigs[engine].valid(text+"include /etc/custom\n") {
				t.Fatal("unrecognized settings allowed")
			}
			file := filepath.Join(dir, "runtime", "server.conf")
			if err := os.Rename(file, file+".bak"); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(file+".bak", file); err != nil {
				t.Fatal(err)
			}
			if _, _, err := databaseFiles(dir, engine, false); !errors.Is(err, dbFilesChanged) {
				t.Fatal("symlink accepted")
			}
		})
	}
}

func TestDatabaseRuntimeBindsCanonicalPath(t *testing.T) {
	isolateCertData(t)
	realDir := remoteDataDir()
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(realDir, link); err != nil {
		t.Fatal(err)
	}
	remoteDataDir = func() string { return link }
	dir, err := managedDataDirectory(link, dataLayout.Persistent.Apps, true)
	if err != nil {
		t.Fatal(err)
	}
	d := testDBDeployment("redis")
	mounts := fmt.Sprintf(`[{"Type":"bind","Source":%q,"Destination":"/run/starssh","RW":false},{"Type":"volume","Name":%q,"Destination":"/data","RW":true}]`, filepath.Join(dir, d.ID, "runtime"), d.volume())
	if !d.matchesRuntime("{}", mounts) {
		t.Fatal("canonical source rejected")
	}
	for _, swap := range [][2]string{{"false", "true"}, {"runtime", "other"}, {"starssh-compose-redis_data", "wrong"}, {"/run/starssh", "/tmp"}} {
		if d.matchesRuntime("{}", strings.ReplaceAll(mounts, swap[0], swap[1])) {
			t.Errorf("changed mount accepted: %v", swap)
		}
	}
}

func TestDatabaseRequestBounds(t *testing.T) {
	d := testDBDeployment("postgres")
	req := composeStoreRequest{ID: d.ID, Template: d.Template}
	req.Request.Instance = d.Instance
	req.Request.Type = "database"
	req.Request.Operation = &databaseOperation{Kind: "create", Name: "shop_42"}
	body, _ := json.Marshal(req)
	if _, err := readComposeStoreRequest(bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	for _, swap := range [][2]string{{"shop_42", "shop;drop"}, {"shop_42", "postgres"}, {"shop_42", "pg_sub"}, {"shop_42", "template1"}, {d.Instance, ""}, {"create", "rotate"}, {`"kind"`, `"command":"bash","kind"`}} {
		if _, err := readComposeStoreRequest(strings.NewReader(strings.ReplaceAll(string(body), swap[0], swap[1]))); err == nil {
			t.Errorf("invalid input: %v", swap)
		}
	}
	file := "20260101-120302-aabbccdd-manual-shop.dump"
	if !validDatabaseBackup("postgres", file) || validDatabaseBackup("mysql", file) || validDatabaseBackup("postgres", "../"+file) || validDatabaseBackup("redis", strings.ReplaceAll(file, ".dump", ".rdb")) {
		t.Fatal("backup scope")
	}
	for _, bounds := range [][2]int{{-1, 0}, {-1, 1}, {0, 1}, {23, 90}, {24, 2}, {1, 0}, {0, 91}} {
		h, k := bounds[0], bounds[1]
		op := databaseOperation{Kind: "schedule", Hour: &h, Keep: &k}
		if op.valid("mysql") != (h == -1 && k == 0 || h >= 0 && h < 24 && k > 0 && k <= 90) {
			t.Fatalf("bad schedule: %v", bounds)
		}
	}
}

func TestDatabaseScheduleOwnedByInstance(t *testing.T) {
	old := databaseCronDir
	databaseCronDir = t.TempDir()
	defer func() { databaseCronDir = old }()
	d := testDBDeployment("mysql")
	if err := os.WriteFile(d.cronPath(), []byte(d.cronBody(2, 5)), 0644); err != nil {
		t.Fatal(err)
	}
	if s, err := d.databaseSchedule(); err != nil || s == nil || s.Hour != 2 || s.Keep != 5 {
		t.Fatal("missing schedule", err)
	}
	d.Instance = strings.Repeat("e", 32)
	if d.setDatabaseSchedule(-1, 0) == nil {
		t.Fatal("removed another instance's schedule")
	}
	if _, err := os.Stat(d.cronPath()); err != nil {
		t.Fatal(err)
	}
}

func TestScheduledBackupKeepsFailedAndManualCopies(t *testing.T) {
	db := storeDB{composeDeployment: testDBDeployment("mysql"), dir: t.TempDir()}
	dir := filepath.Join(db.dir, "backups")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"auto-failed", "auto-working", "manual-working", "auto-other"} {
		for i := 0; i < 2; i++ {
			path := filepath.Join(dir, fmt.Sprintf("20260101-01010%d-12345678-%s.sql", i, name))
			if err := os.WriteFile(path, []byte("data"), 0600); err != nil {
				t.Fatal(err)
			}
			stamp := time.Unix(int64(i+1), 0)
			if err := os.Chtimes(path, stamp, stamp); err != nil {
				t.Fatal(err)
			}
		}
	}
	err := db.backupAndPrune(context.Background(), []string{"failed", "working"}, 1, 30*time.Millisecond, func(ctx context.Context, name string) error {
		if name == "failed" {
			<-ctx.Done()
		}
		return ctx.Err()
	})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("missing failure")
	}
	files, err := db.backups()
	if err != nil || len(files) != 7 {
		t.Fatal("bad retention", err, len(files))
	}
	for _, f := range files {
		if f.Name == "working" && f.Automatic && f.Modified != 2 {
			t.Fatal("removed newest backup")
		}
	}
}
