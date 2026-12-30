package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

type databaseBackup struct {
	File      string `json:"file"`
	Size      int64  `json:"size"`
	Modified  int64  `json:"modified"`
	Automatic bool   `json:"automatic"`
	Name      string `json:"name"`
}

var backupPattern = regexp.MustCompile(`^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}-(manual|auto)-([a-z][a-z0-9_]{0,21})\.(sql|dump|rdb)$`)
var backupExtension = map[string]string{"redis": "rdb", "mysql": "sql", "postgres": "dump"}

func validDatabaseBackup(engine, file string) bool {
	parts := backupPattern.FindStringSubmatch(file)
	return len(parts) == 4 && parts[3] == backupExtension[engine] && ((engine == "redis" && parts[2] == "redis") || (engine != "redis" && databaseName(parts[2])))
}
func (db storeDB) backupPath(file string) (string, error) {
	if !validDatabaseBackup(db.Template.Database, file) {
		return "", errComposeInvalid
	}
	dir := filepath.Join(db.dir, "backups")
	if err := privateProgramDirectory(dir, false); err != nil {
		return "", err
	}
	path := filepath.Join(dir, file)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Mode().Perm() != 0600 || info.Size() == 0 {
		return "", errors.New("备份不属于当前应用或文件已变化")
	}
	return path, nil
}
func (db storeDB) backups() ([]databaseBackup, error) {
	dir := filepath.Join(db.dir, "backups")
	if err := privateProgramDirectory(dir, false); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var backups []databaseBackup
	for _, item := range entries {
		if _, err := db.backupPath(item.Name()); err != nil {
			continue
		}
		info, err := item.Info()
		if err != nil {
			return nil, err
		}
		parts := backupPattern.FindStringSubmatch(item.Name())
		backups = append(backups, databaseBackup{item.Name(), info.Size(), info.ModTime().Unix(), parts[1] == "auto", parts[2]})
	}
	sort.SliceStable(backups, func(i, j int) bool { return backups[i].Modified > backups[j].Modified })
	return backups, nil
}
func (db storeDB) deleteBackup(file string) error {
	path, err := db.backupPath(file)
	if err != nil {
		return err
	}
	return os.Remove(path)
}

// Scheduled events may refer to the original database explicitly. Export
// their definitions for review without activating a second copy on restore.
type sqlComments struct{ out io.Writer }

func (w sqlComments) Write(p []byte) (int, error) {
	if _, err := w.out.Write(bytes.ReplaceAll(p, []byte("\n"), []byte("\n-- "))); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (db storeDB) appendMySQLEvents(ctx context.Context, name string, file io.Writer) error {
	count, err := db.sql(ctx, "", "SELECT COUNT(*) FROM information_schema.events WHERE event_schema='"+name+"';")
	if err != nil || count == "0" {
		return err
	}
	if _, err := io.WriteString(file, "\n-- StarSSH: review scheduled events and recreate manually.\n-- "); err != nil {
		return err
	}
	if err := db.pipe(ctx, nil, sqlComments{file}, "sh", "-ec", mysqlAuth+`exec mysqldump -uroot --events --no-data --no-create-info --skip-triggers --no-tablespaces --set-gtid-purged=OFF "$1"`, "db", name); err != nil {
		return err
	}
	_, err = io.WriteString(file, "\n")
	return err
}

func (db storeDB) backup(ctx context.Context, name string, auto bool) error {
	engine := db.Template.Database
	var args []string
	if engine == "redis" {
		name = "redis"
		args = []string{"sh", "-ec", redisAuth + "exec redis-cli --rdb -"}
	} else if !databaseName(name) {
		return errComposeInvalid
	} else if engine == "mysql" {
		args = []string{"sh", "-ec", mysqlAuth + `exec mysqldump -uroot --single-transaction --quick --routines --triggers --skip-events --hex-blob --no-tablespaces --set-gtid-purged=OFF "$1"`, "db", name}
	} else {
		args = []string{"pg_dump", "-U", "postgres", "-Fc", "--no-owner", "--no-privileges", "-d", name}
	}
	dir := filepath.Join(db.dir, "backups")
	if err := privateProgramDirectory(dir, true); err != nil {
		return err
	}
	kind := "manual"
	if auto {
		kind = "auto"
	}
	token, err := databaseSecret()
	if err != nil {
		return err
	}
	filename := time.Now().Format("20060102-150405") + "-" + token[:8] + "-" + kind + "-" + name + "." + backupExtension[engine]
	file, err := os.CreateTemp(dir, ".backup-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = db.pipe(ctx, nil, file, args...)
	if err == nil && engine == "mysql" {
		err = db.appendMySQLEvents(ctx, name, file)
	}
	if err == nil {
		err = file.Sync()
	}
	if e := file.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	if info, e := os.Stat(file.Name()); e != nil || info.Size() == 0 {
		return errors.New("未生成有效备份")
	}
	return os.Rename(file.Name(), filepath.Join(dir, filename))
}

func (db storeDB) restore(ctx context.Context, file, name string) error {
	path, err := db.backupPath(file)
	if err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if db.Template.Database == "redis" {
		return db.restoreRedis(ctx, f)
	}
	// CREATE without IF NOT EXISTS prevents an import into a live database.
	if err = db.create(ctx, name); err != nil {
		return errors.New("新库创建失败，请使用未占用的数据库名称")
	}
	if db.Template.Database == "mysql" {
		err = db.pipe(ctx, f, io.Discard, "sh", "-ec", mysqlAuth+`exec mysql --binary-mode -uroot "$1"`, "db", name)
	} else {
		err = db.pipe(ctx, f, io.Discard, "pg_restore", "--exit-on-error", "--single-transaction", "--no-owner", "--no-privileges", "-U", "postgres", "-d", name)
	}
	if err != nil {
		return errors.New("导入失败，已保留新建的数据库供检查，请勿将其当作完整恢复")
	}
	return nil
}

func (db storeDB) restoreRedis(ctx context.Context, f *os.File) error {
	if err := db.backup(ctx, "", false); err != nil {
		return fmt.Errorf("恢复前备份失败：%w", err)
	}
	// Check the snapshot before stopping Redis. The server saves its final
	// changes on stop. Keep that file until a healthy replacement is running.
	if err := db.pipe(ctx, f, io.Discard, "sh", "-ec", `umask 077
cd /data
rm -f .starssh-incoming
cat >.starssh-incoming
redis-check-rdb .starssh-incoming
chown redis:redis .starssh-incoming`); err != nil {
		return errors.New("RDB 快照预检失败，未停止 Redis")
	}
	nonce, err := databaseSecret()
	if err != nil {
		return err
	}
	// A previous interrupted attempt may have left a snapshot in the volume.
	// Only roll back the link created by this restore.
	before := ".starssh-before-" + nonce[:16]
	swap := func(ctx context.Context, script string) error {
		if err := db.checkResources(ctx, true); err != nil {
			return err
		}
		c, err := db.inspect(ctx)
		if err != nil || c.Running || c.ID != db.container.ID {
			return errComposeChanged
		}
		_, err = composeDocker(ctx, db.dir, "run", "--pull=never", "--rm", "--network", "none", "--mount", "type=volume,source="+db.volume()+",target=/data", "--entrypoint", "sh", db.Template.Image+"@"+db.Template.Digest, "-ec", script)
		return err
	}
	start := func(ctx context.Context) error {
		if _, err := db.run(ctx, db.dir, "start", "app"); err != nil {
			return err
		}
		return db.waitReady(ctx)
	}
	// From stop onwards, a timeout is ambiguous: Docker may have completed
	// the command. Use a separate bounded context for the recovery path.
	rollback := func() error {
		recoverCtx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		defer cancel()
		undo := "cd /data; if test -f " + before + "; then if test " + before + " -ef dump.rdb; then rm " + before + "; else mv -f " + before + " dump.rdb; fi; fi; rm -f .starssh-incoming"
		if _, e := db.run(recoverCtx, db.dir, "stop", "app"); e != nil || swap(recoverCtx, undo) != nil || start(recoverCtx) != nil {
			return errors.New("Redis 恢复失败，自动回退未完成，请检查服务及恢复前备份")
		}
		return errors.New("Redis 恢复失败，已回退到原数据")
	}
	if _, err := db.run(ctx, db.dir, "stop", "app"); err != nil {
		recoverCtx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		defer cancel()
		return errors.Join(err, start(recoverCtx))
	}
	if err := swap(ctx, "cd /data; test -s dump.rdb; ln dump.rdb "+before+"; mv -f .starssh-incoming dump.rdb"); err != nil {
		return rollback()
	}
	if err := start(ctx); err != nil {
		return rollback()
	}
	return db.pipe(ctx, nil, io.Discard, "rm", "-f", "/data/"+before)
}

type backupSchedule struct {
	Hour int `json:"hour"`
	Keep int `json:"keep"`
}

var databaseCronDir = "/etc/cron.d"

func (d composeDeployment) cronPath() string { return filepath.Join(databaseCronDir, d.project()) }
func (d composeDeployment) cronBody(hour, keep int) string {
	return fmt.Sprintf("# StarSSH backups: keep %d\nPATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n0 %d * * * root %s app-store backup %s %s\n", keep, hour, helperBinPath(), d.ID, d.Instance)
}
func (d composeDeployment) databaseSchedule() (*backupSchedule, error) {
	path := d.cronPath()
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil || !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Size() > 1024 || info.Mode().Perm()&0022 != 0 {
		return nil, errComposeChanged
	}
	body, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var s backupSchedule
	lines := strings.Split(string(body), "\n")
	if len(lines) != 4 {
		return nil, errComposeChanged
	}
	fmt.Sscanf(lines[0], "# StarSSH backups: keep %d", &s.Keep)
	fmt.Sscanf(lines[2], "0 %d", &s.Hour)
	if s.Keep < 1 || s.Keep > 90 || s.Hour < 0 || s.Hour > 23 || string(body) != d.cronBody(s.Hour, s.Keep) {
		return nil, errors.New("同名定时任务已变化，请检查 /etc/cron.d")
	}
	return &s, nil
}
func (d composeDeployment) setDatabaseSchedule(hour, keep int) error {
	old, err := d.databaseSchedule()
	if err != nil {
		return err
	}
	if hour < 0 {
		if old != nil {
			return os.Remove(d.cronPath())
		}
		return nil
	}
	if _, err := exec.LookPath("cron"); err != nil {
		if _, e := exec.LookPath("crond"); e != nil {
			return errors.New("未检测到 Cron，请先安装并启动支持 /etc/cron.d 的 Cron 服务")
		}
	}
	return writeAtomicFile(d.cronPath(), []byte(d.cronBody(hour, keep)), 0644)
}

// A cron invocation resolves the existing installation on every run, never
// accepts a template on the command line and cannot attach to a new instance.
func scheduledDatabaseBackup(id, instance string) error {
	if _, ok := databaseProfiles[id]; !ok || os.Geteuid() != 0 || !composeInstance.MatchString(instance) {
		return errComposeInvalid
	}
	dir := filepath.Join(remoteDataDir(), dataLayout.Persistent.Apps, id)
	if err := privateProgramDirectory(dir, false); err != nil {
		return err
	}
	d, retained, err := readComposeDeployment(dir, id)
	if err != nil || retained || d.Instance != instance {
		return errComposeChanged
	}
	schedule, err := d.databaseSchedule()
	if err != nil || schedule == nil {
		return errComposeChanged
	}
	// Use the same application lock and resource checks as a manual backup.
	req := composeStoreRequest{ID: id, Template: d.Template}
	req.Request.Type = "database"
	req.Request.Instance = instance
	req.Request.Operation = &databaseOperation{Kind: "scheduled"}
	body, err := json.Marshal(req)
	if err != nil {
		return err
	}
	_, err = composeStoreCommand(strings.NewReader(string(body)))
	return err
}
func (db storeDB) scheduled(ctx context.Context) error {
	schedule, err := db.databaseSchedule()
	if err != nil || schedule == nil {
		return errComposeChanged
	}
	names := []string{"redis"}
	if db.Template.Database != "redis" {
		rows, e := db.rows(ctx)
		if e != nil {
			return e
		}
		names = nil
		for _, row := range rows {
			names = append(names, row.Name)
		}
	}
	return db.backupAndPrune(ctx, names, schedule.Keep, 9*time.Minute, func(ctx context.Context, name string) error {
		return db.backup(ctx, name, true)
	})
}

func (db storeDB) backupAndPrune(ctx context.Context, names []string, keep int, limit time.Duration, backup func(context.Context, string) error) error {
	var failures []error
	succeeded := make(map[string]bool)
	for _, name := range names {
		attempt, cancel := context.WithTimeout(ctx, limit)
		err := backup(attempt, name)
		cancel()
		if err != nil {
			failures = append(failures, fmt.Errorf("%s: %w", name, err))
			continue
		}
		succeeded[name] = true
	}
	files, err := db.backups()
	if err != nil {
		return errors.Join(append(failures, err)...)
	}
	counts := map[string]int{}
	for _, file := range files {
		if !file.Automatic || !succeeded[file.Name] {
			continue
		}
		counts[file.Name]++
		if counts[file.Name] > keep {
			if err = db.deleteBackup(file.File); err != nil {
				failures = append(failures, err)
			}
		}
	}
	return errors.Join(failures...)
}
