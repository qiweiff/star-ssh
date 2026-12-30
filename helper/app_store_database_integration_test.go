package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// Opt-in only. Run with the path of a reviewed catalog, as root on a Linux
// Docker test host. Unique projects, test-only data paths and a private cron directory.
func TestDatabaseComposeIntegration(t *testing.T) {
	catalog := os.Getenv("STARSSH_DATABASE_CATALOG")
	if catalog == "" {
		t.Skip("set STARSSH_DATABASE_CATALOG to run real Docker tests")
	}
	if os.Geteuid() != 0 {
		t.Fatal("root required")
	}
	raw, err := os.ReadFile(catalog)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Apps []struct {
			ID      string
			Compose composeRecipe
		}
	}
	if err = json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	for _, app := range doc.Apps {
		profile, ok := databaseProfiles[app.ID]
		if !ok {
			continue
		}
		t.Run(profile.Engine, func(t *testing.T) {
			if !profile.matches(app.Compose) {
				t.Fatal("unexpected database recipe")
			}
			isolateCertData(t)
			old := databaseCronDir
			databaseCronDir = t.TempDir()
			defer func() { databaseCronDir = old }()
			nonce, err := databaseSecret()
			if err != nil {
				t.Fatal(err)
			}
			id := "compose-qa-" + profile.Engine + "-" + nonce[:10]
			databaseProfiles[id] = profile
			defer delete(databaseProfiles, id)
			dir := filepath.Join(remoteDataDir(), dataLayout.Persistent.Apps, id)
			ctx := context.Background()
			defer func() {
				d, _, _ := readComposeDeployment(dir, id)
				if d.ID != id || d.Instance == "" {
					return
				}
				for _, kind := range []string{"container", "network", "volume"} {
					token := d.Instance
					if kind == "volume" {
						token = d.VolumeOwner
					}
					flag := "-q"
					if kind == "container" {
						flag = "-aq"
					}
					ids, e := exec.Command("docker", kind, "ls", flag, "--filter", "label="+composeOwner+"="+token, "--filter", "label=com.docker.compose.project="+d.project()).Output()
					if e != nil {
						t.Error(e)
						continue
					}
					for _, item := range strings.Fields(string(ids)) {
						args := []string{kind, "rm"}
						if kind == "container" {
							args = append(args, "-f")
						}
						if err := exec.Command("docker", append(args, item)...).Run(); err != nil {
							t.Error(err)
						}
					}
				}
			}()
			var instance string
			call := func(action string, op *databaseOperation) composeStoreStatus {
				t.Helper()
				r := composeStoreRequest{ID: id, Template: app.Compose}
				r.Request.Type = action
				if action == "install" {
					listener, err := net.Listen("tcp4", "127.0.0.1:0")
					if err != nil {
						t.Fatal(err)
					}
					r.Request.Binding = &composeBinding{Mode: "local", Port: uint16(listener.Addr().(*net.TCPAddr).Port)}
					listener.Close()
				} else if action != "status" {
					r.Request.Instance = instance
					if action == "deleteVolume" {
						r.Request.Confirm = (composeDeployment{ID: id}).volume()
					}
				}
				r.Request.Operation = op
				data, _ := json.Marshal(r)
				s, err := composeStoreCommand(bytes.NewReader(data))
				if err != nil {
					t.Fatalf("%s %+v: %v (%s)", action, op, err, id)
				}
				if s.Blocked != "" || s.Engine.State != "running" {
					t.Fatal("Docker unavailable", s.Blocked)
				}
				if s.Instance != "" {
					instance = s.Instance
				}
				return s
			}
			act := func(op databaseOperation) *databaseResult { t.Helper(); return call("database", &op).Database }
			call("install", nil)
			status := call("status", nil)
			if status.State != "healthy" {
				t.Fatal(status.State)
			}
			d, _, err := readComposeDeployment(dir, id)
			if err != nil {
				t.Fatal(err)
			}
			c, err := d.inspect(ctx)
			if err != nil {
				t.Fatal(err)
			}
			db := storeDB{d, dir, c}
			secret := act(databaseOperation{Kind: "password"}).Password
			if len(secret) != 48 {
				t.Fatal("invalid password")
			}
			overview := act(databaseOperation{Kind: "overview"})
			if overview.Config == "" || overview.Warning != "" || overview.Connections == "" {
				t.Fatal("missing overview", overview.Warning)
			}
			if strings.Contains(call("logs", nil).Logs, secret) {
				t.Fatal("password in logs")
			}
			const name = "shop_db"
			if profile.Engine == "redis" {
				if err = db.pipe(ctx, nil, io.Discard, "sh", "-ec", redisAuth+"redis-cli set starssh_test 42"); err != nil {
					t.Fatal(err)
				}
				act(databaseOperation{Kind: "backup"})
				if err = db.pipe(ctx, nil, io.Discard, "sh", "-ec", redisAuth+"redis-cli del starssh_test"); err != nil {
					t.Fatal(err)
				}
			} else {
				act(databaseOperation{Kind: "create", Name: name})
				grant := act(databaseOperation{Kind: "grant", Name: name})
				if len(grant.Password) != 48 || grant.Username != db.login(name) {
					t.Fatal("grant")
				}
				asApp := func(target, query string) error {
					command := `read -r PGPASSWORD; export PGPASSWORD; exec psql -XqAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U "$1" -d "$2"`
					if profile.Engine == "mysql" {
						command = `read -r MYSQL_PWD; export MYSQL_PWD; exec mysql --batch -h 127.0.0.1 -u "$1" "$2"`
					}
					return db.pipe(ctx, strings.NewReader(grant.Password+"\n"+query+"\n"), io.Discard, "sh", "-ec", command, "app", grant.Username, target)
				}
				if err = asApp(name, "CREATE TABLE entries (n int); INSERT INTO entries VALUES (42);"); err != nil {
					t.Fatal("application login failed", err)
				}
				// An underscore must not turn into a wildcard in MySQL GRANT.
				act(databaseOperation{Kind: "create", Name: "shopxdb"})
				if asApp("shopxdb", "SELECT 1;") == nil {
					t.Fatal("application login has access to an unrelated database")
				}
				act(databaseOperation{Kind: "drop", Name: "shopxdb"})
				act(databaseOperation{Kind: "revoke", Name: name})
				if asApp(name, "SELECT 1;") == nil {
					t.Fatal("disabled account can still connect")
				}
				if profile.Engine == "mysql" {
					if _, err := db.sql(ctx, name, "CREATE EVENT starssh_demo ON SCHEDULE EVERY 1 DAY STARTS CURRENT_TIMESTAMP + INTERVAL 1 DAY DO SELECT 1;"); err != nil {
						t.Fatal(err)
					}
				}
				act(databaseOperation{Kind: "backup", Name: name})
			}
			list := act(databaseOperation{Kind: "overview"}).Backups
			if len(list) != 1 {
				t.Fatal("backup missing")
			}
			restore := databaseOperation{Kind: "restore", File: list[0].File}
			if profile.Engine != "redis" {
				restore.Name = "restored"
			} else {
				t.Run("lost-swap-result", func(t *testing.T) {
					// Return a failing status after Docker has already swapped the
					// snapshot. The recovery path must restore and start the old data.
					docker, err := exec.LookPath("docker")
					if err != nil {
						t.Fatal(err)
					}
					shim := t.TempDir()
					script := `#!/bin/sh
case "$*" in
    "run "*"mv -f .starssh-incoming dump.rdb") "$TEST_DOCKER" "$@" || exit 1; exit 42 ;;
esac
exec "$TEST_DOCKER" "$@"
`
					if err := os.WriteFile(filepath.Join(shim, "docker"), []byte(script), 0700); err != nil {
						t.Fatal(err)
					}
					t.Setenv("TEST_DOCKER", docker)
					t.Setenv("PATH", shim+":"+os.Getenv("PATH"))
					if err := db.restore(ctx, restore.File, ""); err == nil || !strings.Contains(err.Error(), "已回退") {
						t.Fatal("rollback failed", err)
					}
					var result bytes.Buffer
					if err := db.pipe(ctx, nil, &result, "sh", "-ec", redisAuth+"redis-cli --raw exists starssh_test"); err != nil || strings.TrimSpace(result.String()) != "0" {
						t.Fatal("previous dataset was not restored", err)
					}
				})
			}
			act(restore)
			if profile.Engine == "redis" {
				var b bytes.Buffer
				if e := db.pipe(ctx, nil, &b, "sh", "-ec", redisAuth+"redis-cli --raw get starssh_test"); e != nil || strings.TrimSpace(b.String()) != "42" {
					t.Fatal("wrong Redis value")
				}
				act(databaseOperation{Kind: "rotate"})
				if next := act(databaseOperation{Kind: "password"}).Password; next == secret {
					t.Fatal("rotation failed")
				} else {
					secret = next
				}
			} else {
				if n, e := db.sql(ctx, "restored", "SELECT n FROM entries;"); e != nil || n != "42" {
					t.Fatal("wrong restored data", e)
				}
				if profile.Engine == "mysql" {
					raw, err := os.ReadFile(filepath.Join(dir, "backups", list[0].File))
					if err != nil || !bytes.Contains(raw, []byte("starssh_demo")) {
						t.Fatal("missing event definition")
					}
					if n, e := db.sql(ctx, "restored", "SELECT COUNT(*) FROM information_schema.events WHERE event_schema='restored';"); e != nil || n != "0" {
						t.Fatal("restored copy should not execute scheduled events", e)
					}
				}
				act(databaseOperation{Kind: "drop", Name: "restored"})
			}
			act(databaseOperation{Kind: "removeBackup", File: list[0].File})
			spec := dbConfigs[profile.Engine]
			value := strconv.Itoa(spec.defaults[0])
			act(databaseOperation{Kind: "configure", Text: strings.Replace(overview.Config, value, strconv.Itoa(spec.defaults[0]+32), 1), Expected: overview.Config})
			hour, keep := 3, 2
			act(databaseOperation{Kind: "schedule", Hour: &hour, Keep: &keep})
			if err = scheduledDatabaseBackup(id, instance); err != nil {
				t.Fatal(err)
			}
			if len(act(databaseOperation{Kind: "overview"}).Backups) == 0 {
				t.Fatal("schedule failed")
			}
			call("stop", nil)
			call("uninstall", nil)
			if _, err := os.Stat(d.cronPath()); !os.IsNotExist(err) {
				t.Fatal("scheduled backup still active")
			}
			if !call("status", nil).Retained {
				t.Fatal("volume was not retained")
			}
			call("install", nil)
			call("status", nil)
			if secret != act(databaseOperation{Kind: "password"}).Password {
				t.Fatal("password was replaced")
			}
			if profile.Engine != "redis" {
				act(databaseOperation{Kind: "drop", Name: name})
			}
			call("stop", nil)
			call("uninstall", nil)
			call("deleteVolume", nil)
			if s := call("status", nil); s.Installed || s.Retained || s.Instance != "" {
				t.Fatal("retained deployment was not cleared", s)
			}
			if names, e := composeDocker(ctx, "", "volume", "ls", "--filter", "name=^"+d.volume()+"$", "--format", "{{.Name}}"); e != nil || names != "" {
				t.Fatal("volume was not deleted", names, e)
			}
			call("install", nil)
			call("status", nil)
			if secret != act(databaseOperation{Kind: "password"}).Password || len(act(databaseOperation{Kind: "overview"}).Backups) == 0 {
				t.Fatal("volume deletion changed runtime credentials or lost independent backups")
			}
			if profile.Engine == "redis" {
				fresh, _, e := readComposeDeployment(dir, id)
				if e != nil {
					t.Fatal(e)
				}
				container, e := fresh.inspect(ctx)
				if e != nil {
					t.Fatal(e)
				}
				var b bytes.Buffer
				clean := storeDB{fresh, dir, container}
				if e = clean.pipe(ctx, nil, &b, "sh", "-ec", redisAuth+"redis-cli --raw exists starssh_test"); e != nil || strings.TrimSpace(b.String()) != "0" {
					t.Fatal("old Redis key after volume deletion", e)
				}
			}
		})
	}
}
