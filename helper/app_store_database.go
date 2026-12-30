package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type databaseOperation struct {
	Kind     string `json:"kind"`
	Name     string `json:"name,omitempty"`
	File     string `json:"file,omitempty"`
	Hour     *int   `json:"hour,omitempty"`
	Keep     *int   `json:"keep,omitempty"`
	Text     string `json:"text,omitempty"`
	Expected string `json:"expected,omitempty"`
}
type databaseResult struct {
	Password    string           `json:"password,omitempty"`
	Username    string           `json:"username,omitempty"`
	Resources   string           `json:"resources,omitempty"`
	Connections string           `json:"connections,omitempty"`
	Config      string           `json:"config,omitempty"`
	Databases   []databaseRow    `json:"databases,omitempty"`
	Backups     []databaseBackup `json:"backups,omitempty"`
	Schedule    *backupSchedule  `json:"schedule,omitempty"`
	Warning     string           `json:"warning,omitempty"`
}
type databaseRow struct {
	Name    string `json:"name"`
	Login   string `json:"login,omitempty"`
	Enabled bool   `json:"enabled"`
}

var dbNamePattern = regexp.MustCompile("^[a-z][a-z0-9_]{0,21}$")
var dbPasswordPatternUnanchored = regexp.MustCompile("[0-9a-f]{48}")

func databaseName(name string) bool {
	switch name {
	case "mysql", "performance_schema", "information_schema", "sys", "postgres", "template0", "template1":
		return false
	}
	return dbNamePattern.MatchString(name) && !strings.HasPrefix(name, "pg_")
}
func (op databaseOperation) readOnly() bool { return op.Kind == "overview" || op.Kind == "password" }
func (op databaseOperation) valid(engine string) bool {
	sql := engine == "mysql" || engine == "postgres"
	if !sql && engine != "redis" {
		return false
	}
	if op.Kind != "configure" && (op.Text != "" || op.Expected != "") {
		return false
	}
	if op.Kind != "schedule" && (op.Hour != nil || op.Keep != nil) {
		return false
	}
	if op.Kind != "restore" && op.Kind != "removeBackup" && op.File != "" {
		return false
	}
	switch op.Kind {
	case "overview", "password", "scheduled":
		return op.Name == ""
	case "rotate":
		return !sql && op.Name == ""
	case "create", "drop", "grant", "revoke":
		return sql && databaseName(op.Name)
	case "backup":
		return (!sql && op.Name == "") || (sql && databaseName(op.Name))
	case "restore":
		return validDatabaseBackup(engine, op.File) && ((!sql && op.Name == "") || (sql && databaseName(op.Name)))
	case "removeBackup":
		return op.Name == "" && validDatabaseBackup(engine, op.File)
	case "schedule":
		return op.Name == "" && op.Hour != nil && op.Keep != nil && ((*op.Hour == -1 && *op.Keep == 0) || (*op.Hour >= 0 && *op.Hour <= 23 && *op.Keep >= 1 && *op.Keep <= 90))
	case "configure":
		return op.Name == "" && dbConfigs[engine].valid(op.Text) && dbConfigs[engine].valid(op.Expected)
	}
	return false
}

// Database commands use the verified container ID. Keep passwords, SQL and
// diagnostic output out of command arguments, progress, logs and errors.
type storeDB struct {
	composeDeployment
	dir       string
	container composeContainer
}

func (db storeDB) pipe(ctx context.Context, in io.Reader, out io.Writer, args ...string) error {
	cmd := exec.CommandContext(ctx, "docker", append([]string{"exec", "-i", db.container.ID}, args...)...)
	cmd.Stdin, cmd.Stdout = in, out
	cmd.WaitDelay = 2 * time.Second
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return errors.New("数据库操作超时，请刷新并核对数据")
		}
		return errors.New("数据库命令执行失败，请检查服务状态、授权和可用空间")
	}
	return nil
}

func (db storeDB) sql(ctx context.Context, name, query string) (string, error) {
	var args []string
	switch db.Template.Database {
	case "mysql":
		if name == "" {
			name = "mysql"
		}
		args = []string{"sh", "-ec", mysqlAuth + `exec mysql -uroot --batch --skip-column-names --binary-mode "$1"`, "db", name}
	case "postgres":
		if name == "" {
			name = "postgres"
		}
		args = []string{"psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", name}
	default:
		return "", errComposeInvalid
	}
	var b bytes.Buffer
	err := db.pipe(ctx, strings.NewReader(query+"\n"), &b, args...)
	return strings.TrimSpace(b.String()), err
}
func (db storeDB) connectionCount(ctx context.Context) string {
	var result string
	var err error
	switch db.Template.Database {
	case "redis":
		var b bytes.Buffer
		err = db.pipe(ctx, nil, &b, "sh", "-ec", redisAuth+"redis-cli --raw info clients")
		for _, line := range strings.Split(b.String(), "\n") {
			if value, ok := strings.CutPrefix(line, "connected_clients:"); ok {
				result = strings.TrimSpace(value)
			}
		}
	case "mysql":
		result, err = db.sql(ctx, "", "SELECT VARIABLE_VALUE FROM performance_schema.global_status WHERE VARIABLE_NAME='Threads_connected';")
	case "postgres":
		result, err = db.sql(ctx, "", "SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend';")
	}
	n, e := strconv.Atoi(result)
	if err != nil || e != nil {
		return ""
	}
	return strconv.Itoa(max(0, n-1))
}

func (db storeDB) login(name string) string { return "ss_" + name + "_" + db.VolumeOwner[:6] }

func (db storeDB) rows(ctx context.Context) ([]databaseRow, error) {
	if db.Template.Database == "redis" {
		return nil, nil
	}
	// Fetch names as hex to avoid ever mistaking newline-separated output from
	// a pre-existing, non-standard identifier for a managed database.
	query := "SELECT concat(encode(convert_to(datname,'UTF8'),'hex'),':',coalesce(rolcanlogin::text,'')) FROM pg_database LEFT JOIN pg_roles ON rolname='ss_'||datname||'_" + db.VolumeOwner[:6] + "' WHERE NOT datistemplate ORDER BY datname;"
	if db.Template.Database == "mysql" {
		query = "SELECT CONCAT(HEX(SCHEMA_NAME),':',IF(account_locked IS NULL,'',IF(account_locked='N','true','false'))) FROM information_schema.schemata LEFT JOIN mysql.user ON User=CONCAT('ss_',SCHEMA_NAME,'_" + db.VolumeOwner[:6] + "') AND Host='%' ORDER BY SCHEMA_NAME;"
	}
	raw, err := db.sql(ctx, "", query)
	if err != nil {
		return nil, err
	}
	var rows []databaseRow
	for _, v := range strings.Split(raw, "\n") {
		encoded, active, ok := strings.Cut(v, ":")
		name, err := hex.DecodeString(encoded)
		if !ok || err != nil || !databaseName(string(name)) {
			continue
		}
		row := databaseRow{Name: string(name)}
		if active != "" {
			row.Login = db.login(row.Name)
			row.Enabled = active == "true"
		}
		rows = append(rows, row)
	}
	return rows, nil
}

func (db storeDB) create(ctx context.Context, name string) error {
	if !databaseName(name) {
		return errComposeInvalid
	}
	if db.Template.Database == "mysql" {
		_, err := db.sql(ctx, "", "CREATE DATABASE \x60"+name+"\x60 CHARACTER SET utf8mb4;")
		return err
	}
	if _, err := db.sql(ctx, "", `CREATE DATABASE "`+name+`";`); err != nil {
		return err
	}
	_, err := db.sql(ctx, "", `REVOKE CONNECT ON DATABASE "`+name+`" FROM PUBLIC;`)
	return err
}

func (db storeDB) authorize(ctx context.Context, row databaseRow, grant bool, res *databaseResult) error {
	name, user := row.Name, db.login(row.Name)
	if row.Enabled == grant {
		return errors.New("账号状态已变化，请刷新后重试")
	}
	mysql := db.Template.Database == "mysql"
	if !grant {
		query := "ALTER ROLE " + user + " NOLOGIN;"
		if mysql {
			query = "ALTER USER '" + user + "'@'%' ACCOUNT LOCK;"
		}
		_, err := db.sql(ctx, "", query)
		return err
	}
	password, err := databaseSecret()
	if err != nil {
		return err
	}
	action := "CREATE"
	if row.Login != "" {
		action = "ALTER"
	}
	if mysql {
		// MySQL GRANT treats _ as a wildcard unless partial_revokes is enabled.
		partial, e := db.sql(ctx, "", "SELECT @@global.partial_revokes;")
		if e != nil {
			return e
		}
		escaped := name
		if partial == "0" {
			escaped = strings.ReplaceAll(name, "_", "\\_")
		} else if partial != "1" {
			return errComposeInvalid
		}
		account := "'" + user + "'@'%'"
		_, err = db.sql(ctx, "", action+" USER "+account+" IDENTIFIED BY '"+password+"' ACCOUNT LOCK;\nGRANT ALL PRIVILEGES ON \x60"+escaped+"\x60.* TO "+account+";\nALTER USER "+account+" ACCOUNT UNLOCK;")
	} else {
		_, err = db.sql(ctx, name, fmt.Sprintf(`BEGIN;
%s ROLE %s LOGIN PASSWORD '%s';
GRANT CONNECT ON DATABASE "%s" TO %s;
GRANT USAGE, CREATE ON SCHEMA public TO %s;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO %s;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO %s;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO %s;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO %s;
COMMIT;`, action, user, password, name, user, user, user, user, user, user))
	}
	if err == nil {
		res.Username = user
		res.Password = password
	}
	return err
}

func (db storeDB) manageSQL(ctx context.Context, op databaseOperation, res *databaseResult) error {
	rows, err := db.rows(ctx)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if row.Name != op.Name {
			continue
		}
		switch op.Kind {
		case "grant", "revoke":
			return db.authorize(ctx, row, op.Kind == "grant", res)
		case "drop":
			if row.Enabled {
				return errors.New("请先停用该库的应用账号")
			}
			query := `DROP DATABASE "` + op.Name + `";`
			if db.Template.Database == "mysql" {
				query = "DROP DATABASE \x60" + op.Name + "\x60;"
			}
			if row.Login != "" {
				if db.Template.Database == "mysql" {
					query += "\nDROP USER '" + row.Login + "'@'%';"
				} else {
					query += "\nDROP ROLE " + row.Login + ";"
				}
			}
			_, err = db.sql(ctx, "", query)
			return err
		}
	}
	return errors.New("数据库不存在，请刷新列表")
}

func (d composeDeployment) databaseAction(ctx context.Context, dir string, c composeContainer, op databaseOperation) (*databaseResult, error) {
	engine := d.Template.Database
	if !op.valid(engine) {
		return nil, errComposeInvalid
	}
	db := storeDB{d, dir, c}
	password, config, err := databaseFiles(dir, engine, false)
	if err != nil {
		return nil, err
	}
	result := &databaseResult{}
	running := c.Running && c.Health == "healthy"
	switch op.Kind {
	case "password":
		result.Password = password
	case "overview":
		result.Config = config
		result.Schedule, err = d.databaseSchedule()
		if err == nil {
			result.Backups, err = db.backups()
		}
		if running && err == nil {
			result.Resources, _ = composeDocker(ctx, dir, "stats", "--no-stream", "--format", "{{.CPUPerc}} · {{.MemUsage}}", c.ID)
			result.Connections = db.connectionCount(ctx)
			result.Databases, err = db.rows(ctx)
			if err != nil {
				result.Warning = err.Error()
				err = nil
			}
		}
	case "schedule":
		err = d.setDatabaseSchedule(*op.Hour, *op.Keep)
	case "removeBackup":
		err = db.deleteBackup(op.File)
	default:
		if !running {
			return nil, errors.New("数据库尚未就绪，请启动后刷新")
		}
		switch op.Kind {
		case "configure":
			if op.Expected != config {
				return nil, errors.New("配置已变化，请刷新后再修改")
			}
			prefix := dbConfigs[engine].prefix
			err = d.updateRuntime(ctx, dir, "server.conf", prefix+config, prefix+op.Text)
		case "rotate":
			next, e := databaseSecret()
			if e != nil {
				return nil, e
			}
			err = d.updateRuntime(ctx, dir, "access", runtimeAccess(engine, password), runtimeAccess(engine, next))
		case "backup":
			err = db.backup(ctx, op.Name, false)
		case "scheduled":
			err = db.scheduled(ctx)
		case "restore":
			err = db.restore(ctx, op.File, op.Name)
		case "create":
			err = db.create(ctx, op.Name)
		default:
			err = db.manageSQL(ctx, op, result)
		}
	}
	return result, err
}
