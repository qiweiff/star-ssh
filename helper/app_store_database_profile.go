package main

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

//go:embed store-databases.json
var databaseJSON []byte

type databaseProfile struct {
	Engine, DataPath, TagPattern string
	Port                         uint16
}

var databaseProfiles = func() map[string]databaseProfile {
	var profiles map[string]databaseProfile
	if err := json.Unmarshal(databaseJSON, &profiles); err != nil {
		panic(err)
	}
	return profiles
}()

func (p databaseProfile) matches(r composeRecipe) bool {
	return r.Database == p.Engine && r.Image == "docker.io/library/"+p.Engine && r.Port == p.Port && r.DataPath == p.DataPath &&
		r.HealthPath == "" && len(r.Environment) == 0 && regexp.MustCompile(p.TagPattern).MatchString(r.Tag)
}

const dbRuntime = "/run/starssh"
const redisAuth = `export REDISCLI_AUTH="$(cut -d ' ' -f 2 /run/starssh/access)"; `
const mysqlAuth = `export MYSQL_PWD="$(cat /run/starssh/access)"; `

func (r composeRecipe) databaseService(service map[string]any) {
	// The catalog cannot set a bind source, command, secret or health probe.
	service["volumes"] = []any{"data:" + r.DataPath, map[string]any{
		"type": "bind", "source": "./runtime", "target": dbRuntime, "read_only": true,
		"bind": map[string]bool{"create_host_path": false},
	}}
	var probe []string
	switch r.Database {
	case "redis":
		service["command"] = []string{"redis-server", dbRuntime + "/server.conf"}
		probe = []string{"CMD-SHELL", strings.ReplaceAll(redisAuth, "$", "$$") + "redis-cli --raw ping | grep -qx PONG"}
	case "mysql":
		service["environment"] = map[string]string{"MYSQL_ROOT_PASSWORD_FILE": dbRuntime + "/access", "MYSQL_ROOT_HOST": "%"}
		service["command"] = []string{"mysqld", "--defaults-extra-file=" + dbRuntime + "/server.conf"}
		probe = []string{"CMD-SHELL", strings.ReplaceAll(mysqlAuth, "$", "$$") + "mysql -uroot -h127.0.0.1 -e 'SELECT 1' >/dev/null"}
	case "postgres":
		service["environment"] = map[string]string{"POSTGRES_PASSWORD_FILE": dbRuntime + "/access"}
		service["command"] = []string{"postgres", "-c", "config_file=" + dbRuntime + "/server.conf"}
		probe = []string{"CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres"}
	}
	service["healthcheck"] = map[string]any{"test": probe, "interval": "10s", "timeout": "5s", "retries": 5, "start_period": "60s"}
	service["stop_grace_period"] = "60s"
}

// Limit the editable part of native configuration to two bounded numeric
// settings. No arbitrary include, startup command, listener or file path.
type dbConfigSpec struct {
	prefix, format string
	defaults       [2]int
	min, max       [2]int
}

var dbConfigs = map[string]dbConfigSpec{
	"redis":    {"include /run/starssh/access\ndir /data\nappendonly no\n", "maxmemory %dmb\nsave %d 1\n", [2]int{0, 60}, [2]int{0, 1}, [2]int{1048576, 86400}},
	"mysql":    {"[mysqld]\n", "max_connections=%d\ninnodb_buffer_pool_size=%dM\n", [2]int{151, 128}, [2]int{10, 8}, [2]int{10000, 1048576}},
	"postgres": {"listen_addresses = '*'\n", "max_connections = %d\nshared_buffers = %dMB\n", [2]int{100, 128}, [2]int{10, 8}, [2]int{10000, 1048576}},
}

func (s dbConfigSpec) initial() string { return fmt.Sprintf(s.format, s.defaults[0], s.defaults[1]) }
func (s dbConfigSpec) valid(text string) bool {
	var a, b int
	n, err := fmt.Sscanf(text, s.format, &a, &b)
	return n == 2 && err == nil && a >= s.min[0] && a <= s.max[0] && b >= s.min[1] && b <= s.max[1] &&
		fmt.Sprintf(s.format, a, b) == text
}

func databaseSecret() (string, error) {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

var dbPasswordPattern = regexp.MustCompile("^[0-9a-f]{48}$")
var dbFilesChanged = errors.New("数据库凭据或配置文件缺失或已被修改，请在服务器上核对，原数据已保留")

func runtimeAccess(engine, password string) string {
	if engine == "redis" {
		return "requirepass " + password + "\n"
	}
	return password + "\n"
}

func databaseFiles(dir, engine string, create bool) (password, config string, err error) {
	// Parent is 0700, owned by root. Only this read-only child is mounted.
	// The unprivileged database process inside the image must be able to read it.
	path := filepath.Join(dir, "runtime")
	if create {
		if e := os.Mkdir(path, 0755); e != nil && !errors.Is(e, os.ErrExist) {
			return "", "", e
		}
	}
	info, e := os.Lstat(path)
	if e != nil || !info.IsDir() || !trustedProgramOwner(info) || info.Mode().Perm()&0022 != 0 {
		return "", "", dbFilesChanged
	}
	if create {
		if err = os.Chmod(path, 0755); err != nil {
			return
		}
	}
	spec := dbConfigs[engine]
	for _, name := range []string{"access", "server.conf"} {
		file := filepath.Join(path, name)
		info, e = os.Lstat(file)
		if create && errors.Is(e, os.ErrNotExist) {
			content := spec.prefix + spec.initial()
			if name == "access" {
				secret, e := databaseSecret()
				if e != nil {
					return "", "", e
				}
				content = runtimeAccess(engine, secret)
			}
			if err = writeAtomicFile(file, []byte(content), 0444); err != nil {
				return
			}
			info, e = os.Lstat(file)
		}
		if e != nil || !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Mode().Perm() != 0444 || info.Size() > 1024 {
			return "", "", dbFilesChanged
		}
		body, e := os.ReadFile(file)
		if e != nil {
			return "", "", e
		}
		if name == "access" {
			password = strings.TrimSuffix(strings.TrimPrefix(string(body), "requirepass "), "\n")
			if !dbPasswordPattern.MatchString(password) || string(body) != runtimeAccess(engine, password) {
				return "", "", dbFilesChanged
			}
		} else {
			config = strings.TrimPrefix(string(body), spec.prefix)
			if !spec.valid(config) || string(body) != spec.prefix+config {
				return "", "", dbFilesChanged
			}
		}
	}
	return
}

func (d composeDeployment) updateRuntime(ctx context.Context, dir, name, previous, next string) error {
	path := filepath.Join(dir, "runtime", name)
	if err := writeAtomicFile(path, []byte(next), 0444); err != nil {
		return err
	}
	restart := func(ctx context.Context) error {
		if _, err := d.run(ctx, dir, "restart", "app"); err != nil {
			return err
		}
		return d.waitReady(ctx)
	}
	if err := restart(ctx); err != nil {
		fallback, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
		defer cancel()
		if writeAtomicFile(path, []byte(previous), 0444) != nil || restart(fallback) != nil {
			return errors.New("应用失败，恢复原设置时发生错误，请检查容器和配置文件")
		}
		return errors.New("服务未通过健康检查，已恢复原设置")
	}
	return nil
}
