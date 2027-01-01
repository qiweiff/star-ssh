package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type composeStoreStatus struct {
	Engine        dockerEngineStatus `json:"engine"`
	Blocked       string             `json:"blocked,omitempty"`
	Dir           string             `json:"dir"`
	Volume        string             `json:"volume"`
	Installed     bool               `json:"installed"`
	Retained      bool               `json:"retained"`
	Instance      string             `json:"instance,omitempty"`
	Binding       *composeBinding    `json:"binding,omitempty"`
	Rollback      *composeRollback   `json:"rollback,omitempty"`
	ContainerPort uint16             `json:"containerPort,omitempty"`
	Network       string             `json:"network,omitempty"`
	Tag           string             `json:"tag,omitempty"`
	State         string             `json:"state"`
	Logs          string             `json:"logs,omitempty"`
	Database      *databaseResult    `json:"database,omitempty"`
}

// Docker's progress display and container logs are unbounded. Keep a tail.
type composeTail []byte

func (b *composeTail) Write(p []byte) (int, error) {
	const limit = 48 * 1024
	n := len(p)
	if len(p) > limit {
		p = p[len(p)-limit:]
	}
	*b = append(*b, p...)
	if len(*b) > limit {
		*b = (*b)[len(*b)-limit:]
	}
	return n, nil
}

func composeDocker(ctx context.Context, dir string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Dir = dir
	// Ignore the SSH session's Compose project, env file and profile settings.
	for _, v := range os.Environ() {
		if !strings.HasPrefix(v, "COMPOSE_") {
			cmd.Env = append(cmd.Env, v)
		}
	}
	// Keep ownership checks and mutations on the same local engine even if
	// another shell changes the active Docker context between CLI calls.
	cmd.Env = append(cmd.Env, "COMPOSE_DISABLE_ENV_FILE=1", "DOCKER_CLI_HINTS=false", "DOCKER_CONTEXT=default")
	cmd.WaitDelay = 2 * time.Second
	var out, stderr composeTail
	cmd.Stdout = &out
	cmd.Stderr = &stderr
	err := cmd.Run()
	if ctx.Err() != nil {
		return "", errors.New("Docker 操作超时，请刷新检查服务状态")
	}
	if err != nil {
		tail := bytes.TrimSpace(stderr)
		if len(tail) > 768 {
			tail = tail[len(tail)-768:]
		}
		return "", fmt.Errorf("Docker 操作失败 (%w) %s", err, tail)
	}
	return strings.TrimSpace(string(out)), nil
}

type composeContainer struct {
	ID      string
	Running bool
	Status  string
	Health  string
	Binding composeBinding
}

// Image EXPOSE entries may exist without a published host port.
func (d composeDeployment) matchesPorts(bindings string, actual bool) bool {
	var ports map[string][]struct{ HostIP, HostPort string }
	if json.Unmarshal([]byte(bindings), &ports) != nil {
		return false
	}
	if actual {
		for key, values := range ports {
			if len(values) == 0 {
				delete(ports, key)
			}
		}
	}
	if d.Binding.Mode == "none" {
		return len(ports) == 0
	}
	p := ports[strconv.Itoa(int(d.Template.Port))+"/tcp"]
	return len(ports) == 1 && len(p) == 1 && p[0].HostIP == d.Binding.host() && p[0].HostPort == strconv.Itoa(int(d.Binding.Port))
}

func (d composeDeployment) matchesRuntime(bindings, mounts string) bool {
	var volumes []struct {
		Type, Name, Destination, Source string
		RW                              bool
	}
	if json.Unmarshal([]byte(mounts), &volumes) != nil {
		return false
	}
	if d.Template.Database != "" {
		if len(volumes) != 2 {
			return false
		}
		if volumes[0].Type == "bind" {
			volumes[0], volumes[1] = volumes[1], volumes[0]
		}
		b := volumes[1]
		base, err := managedDataDirectory(remoteDataDir(), dataLayout.Persistent.Apps, false)
		if err != nil || b.Type != "bind" || b.RW || b.Destination != dbRuntime || b.Source != filepath.Join(base, d.ID, "runtime") {
			return false
		}
		volumes = volumes[:1]
	}
	if len(volumes) != 1 {
		return false
	}
	v := volumes[0]
	if v.Type != "volume" || v.Name != d.volume() || v.Destination != d.Template.DataPath || !v.RW {
		return false
	}
	return d.matchesPorts(bindings, false)
}

func (d composeDeployment) inspect(ctx context.Context) (composeContainer, error) {
	return d.inspectOwned(ctx, false)
}

func (d composeDeployment) inspectOwned(ctx context.Context, restoring bool) (composeContainer, error) {
	var c composeContainer
	id, err := composeDocker(ctx, "", "ps", "-a", "--no-trunc", "--filter", "label=com.docker.compose.project="+d.project(), "--format", "{{.ID}}")
	if err != nil || id == "" {
		return c, err
	}
	ids := strings.Fields(id)
	if len(ids) != 1 {
		// A disconnected Compose recreate may have left both the old and
		// replacement containers. Only reconcile a verified pair.
		if !restoring || len(ids) != 2 || d.Rollback == nil {
			return c, errors.New("发现多个同名项目容器，请在 Docker 工作区核对后重试")
		}
		a, first := d.inspectContainer(ctx, ids[0], true)
		b, second := d.inspectContainer(ctx, ids[1], true)
		if first != nil || second != nil || a.Binding == b.Binding || (a.Running && b.Running) {
			return c, errors.New("无法确认新旧容器的归属及状态，请在 Docker 工作区核对后重试")
		}
		return a, nil
	}
	return d.inspectContainer(ctx, ids[0], restoring)
}

func (d composeDeployment) inspectContainer(ctx context.Context, id string, restoring bool) (composeContainer, error) {
	var c composeContainer
	if len(id) != 64 || d.Instance == "" || !composeDigest.MatchString("sha256:"+id) {
		return c, errComposeChanged
	}
	data, err := composeDocker(ctx, "", "inspect", "--type", "container", "--format",
		`{{index .Config.Labels "com.starssh.store.instance"}} {{index .Config.Labels "com.docker.compose.service"}} {{.Config.Image}} {{.State.Running}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}
{{json .HostConfig.PortBindings}}
{{json .Mounts}}
{{.HostConfig.NetworkMode}} {{.HostConfig.PublishAllPorts}}
{{json .NetworkSettings.Ports}}`, id)
	if err != nil {
		return c, err
	}
	lines := strings.Split(data, "\n")
	if len(lines) != 5 || lines[3] != d.project()+"_default false" {
		return c, errComposeChanged
	}
	if !d.matchesRuntime(lines[1], lines[2]) {
		if !restoring || d.Rollback == nil {
			return c, errComposeChanged
		}
		if d.Binding == d.Rollback.Binding {
			d.Binding = d.Rollback.Attempt
		} else {
			d.Binding = d.Rollback.Binding
		}
		if !d.matchesRuntime(lines[1], lines[2]) {
			return c, errComposeChanged
		}
	}
	fields := strings.Fields(lines[0])
	if len(fields) != 6 || fields[0] != d.Instance || fields[1] != "app" || fields[2] != d.Template.Image+"@"+d.Template.Digest {
		return c, errComposeChanged
	}
	c = composeContainer{id, fields[3] == "true", fields[4], fields[5], d.Binding}
	if c.Status == "running" && !d.matchesPorts(lines[4], true) {
		return composeContainer{}, errComposeChanged
	}
	return c, nil
}

var errComposeVolumeMissing = errors.New("找不到原数据卷")

// Never attach a foreign volume or join a pre-existing, unrelated network.
func (d composeDeployment) checkResources(ctx context.Context, requireVolume bool) error {
	// Check the volume last so its ownership check immediately precedes removal.
	for _, res := range []struct{ kind, name string }{{"network", d.project() + "_default"}, {"volume", d.volume()}} {
		names, err := composeDocker(ctx, "", res.kind, "ls", "--filter", "name=^"+res.name+"$", "--format", "{{.Name}}")
		if err != nil {
			return err
		}
		if names == "" {
			if res.kind == "volume" && requireVolume {
				return fmt.Errorf("%w %s，请先检查 Docker 或恢复备份", errComposeVolumeMissing, res.name)
			}
			continue
		}
		if names != res.name || d.Instance == "" {
			return errComposeChanged
		}
		format := `{{index .Labels "com.starssh.store.instance"}} {{index .Labels "com.docker.compose.project"}}`
		if res.kind == "volume" {
			format += ` {{.Driver}} {{len .Options}}`
		}
		actual, err := composeDocker(ctx, "", res.kind, "inspect", "--format", format, res.name)
		if err != nil {
			return err
		}
		expected := d.Instance + " " + d.project()
		if res.kind == "volume" {
			expected = d.VolumeOwner + " " + d.project() + " local 0"
		}
		if expected != actual {
			return errComposeChanged
		}
	}
	return nil
}

// Only an uninstalled deployment can relinquish its volume. The name supplied
// by the client is confirmation only, never a Docker argument.
func (d composeDeployment) removeRetainedVolume(ctx context.Context, dir string, r composeStoreRequest) error {
	a := r.Request
	if d.ID != r.ID || d.Provisioning || d.Instance != a.Instance || d.volume() != a.Confirm {
		return errComposeChanged
	}
	if c, err := d.inspect(ctx); err != nil {
		return err
	} else if c.ID != "" {
		return errors.New("应用仍有关联容器，请先在 Docker 工作区核对")
	}
	inUse, err := composeDocker(ctx, "", "ps", "-a", "--filter", "volume="+d.volume(), "--format", "{{.ID}}")
	if err != nil {
		return err
	}
	if inUse != "" {
		return errors.New("数据卷仍被容器使用，请先在 Docker 工作区核对，包括已停止的容器")
	}
	current, retained, err := readComposeDeployment(dir, d.ID)
	if err != nil || !retained || !reflect.DeepEqual(d, current) {
		return errComposeChanged
	}
	err = d.checkResources(ctx, true)
	switch a.Type {
	case "deleteVolume":
		if err != nil {
			return err
		}
		// Docker also rejects a concurrent attachment. Never force or prune.
		if _, err := composeDocker(ctx, "", "volume", "rm", d.volume()); err != nil {
			return err
		}
	case "clearVolumeRecord":
		// A previous removal may have been interrupted after Docker succeeded.
		// A record-only confirmation can never delete a reappearing volume.
		if err == nil {
			return errComposeChanged
		}
		if !errors.Is(err, errComposeVolumeMissing) {
			return err
		}
	default:
		return errComposeInvalid
	}
	if err := os.Remove(filepath.Join(dir, "retained.json")); err != nil {
		return fmt.Errorf("数据卷已不存在，清理保留记录失败，请刷新后重试：%w", err)
	}
	return nil
}

func (d composeDeployment) run(ctx context.Context, dir string, args ...string) (string, error) {
	current, retained, err := readComposeDeployment(dir, d.ID)
	if err != nil || retained || !reflect.DeepEqual(d, current) {
		return "", errComposeChanged
	}
	return composeDocker(ctx, dir, append([]string{"compose", "--project-name", d.project(), "--env-file", "/dev/null", "--file", filepath.Join(dir, "compose.yaml")}, args...)...)
}

func lockCompose(dir string) (*os.File, error) {
	lock, err := os.OpenFile(filepath.Join(dir, ".lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, errors.New("无法锁定应用，请等待其他操作完成后重试")
	}
	return lock, nil
}

func (d composeDeployment) waitReady(ctx context.Context) error {
	engineProgress(90, "正在检查服务健康状态")
	deadline := time.Now().Add(time.Minute)
	if d.Template.Database != "" {
		deadline = time.Now().Add(2 * time.Minute)
	}
	for {
		c, err := d.inspect(ctx)
		if err != nil {
			return err
		}
		if c.Running && c.Health == "healthy" {
			engineProgress(100, "服务已就绪")
			return nil
		}
		if !c.Running || c.Health == "unhealthy" || time.Now().After(deadline) {
			return errors.New("服务未通过健康检查，已保留编排和数据，请查看运行日志")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}

func composeStoreCommand(input io.Reader) (composeStoreStatus, error) {
	var st composeStoreStatus
	r, err := readComposeStoreRequest(input)
	if err != nil {
		return st, err
	}
	action := r.Request.Type
	read := action == "status"
	st.State = "missing"
	engine, err := inspectDockerEngine()
	if err != nil {
		return st, err
	}
	st.Engine = engine
	if engine.State != "running" || engine.Compose == "" {
		if read {
			return st, nil
		}
		return st, errors.New("请先在 Docker 工作区检查引擎和 Compose")
	}
	if !engine.local || !dockerDefaultContext() {
		st.Blocked = "请使用当前服务器的本机默认 Docker 服务。"
	} else if os.Geteuid() != 0 {
		st.Blocked = "管理 Compose 应用需要 root 权限。"
	}
	if st.Blocked != "" {
		if read {
			return st, nil
		}
		return st, errors.New(st.Blocked)
	}
	create := action == "install"
	base, err := managedDataDirectory(remoteDataDir(), dataLayout.Persistent.Apps, create)
	if err == nil {
		st.Dir = filepath.Join(base, r.ID)
		err = privateProgramDirectory(st.Dir, create)
	}
	if err != nil {
		if read && errors.Is(err, os.ErrNotExist) {
			return st, nil
		}
		return st, err
	}
	info, err := os.Lstat(st.Dir)
	if err != nil || info.Mode().Perm() != 0700 {
		return st, errComposeChanged
	}
	if !read && action != "logs" {
		lock, e := lockCompose(st.Dir)
		if e != nil {
			return st, e
		}
		defer lock.Close()
	}
	d, retained, err := readComposeDeployment(st.Dir, r.ID)
	if err != nil {
		return st, err
	}
	previous := d
	st.Installed = d.ID != "" && !retained
	st.Retained = retained && !d.Provisioning
	if d.ID == "" {
		d.ID = r.ID
	}
	if previous.ID != "" {
		if d.Template.Database != r.Template.Database {
			return st, errComposeChanged
		}
		st.Binding, st.ContainerPort, st.Network = &previous.Binding, d.Template.Port, d.project()+"_default"
	}
	st.Tag, st.Volume, st.Instance = d.Template.Tag, d.volume(), d.Instance
	if read && !st.Installed && !retained {
		return st, nil
	}
	if action == "deleteVolume" || action == "clearVolumeRecord" {
		if !st.Retained {
			return st, errComposeChanged
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer cancel()
		return st, d.removeRetainedVolume(ctx, st.Dir, r)
	}
	if !read && !create && (!st.Installed || r.Request.Instance != d.Instance) {
		return st, errComposeChanged
	}
	timeout := 9 * time.Minute
	if read || action == "logs" || (action == "database" && r.Request.Operation.readOnly()) {
		timeout = 35 * time.Second
	}
	if action == "database" && r.Request.Operation.Kind == "scheduled" {
		// Cron runs independently of the desktop. Each database gets its
		// own deadline within this bounded nightly maintenance window.
		timeout = 6 * time.Hour
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if err := d.checkResources(ctx, st.Retained || st.Installed); err != nil {
		if read && st.Retained && errors.Is(err, errComposeVolumeMissing) {
			st.State = "volumeMissing"
			return st, nil
		}
		return st, err
	}
	if read && retained {
		return st, nil
	}
	if d.Template.Database != "" && !create && !read && action != "stop" && action != "logs" && action != "uninstall" {
		if _, _, err := databaseFiles(st.Dir, d.Template.Database, false); err != nil {
			return st, err
		}
	}
	if d.Rollback != nil {
		if read {
			st.Binding = &d.Rollback.Binding
			st.Rollback = d.Rollback
			st.State = "pending"
			return st, nil
		}
		if action == "recover" {
			if *d.Rollback != *r.Request.Rollback {
				return st, errors.New("待恢复的监听设置已变化，请刷新后重新确认")
			}
			return st, d.restoreBinding(st.Dir)
		}
		return st, errors.New("监听设置尚未应用完成，请刷新或恢复原设置")
	}
	if action == "recover" {
		return st, errors.New("当前没有待恢复的监听设置，请刷新")
	}
	if r.Request.Previous != nil && *r.Request.Previous != d.Binding {
		return st, errors.New("监听设置已被修改，请刷新后重试")
	}
	c, err := d.inspect(ctx)
	if err != nil {
		return st, err
	}
	if read || action == "database" {
		st.State = "stopped"
		if c.Running {
			st.State = c.Health
		} else if c.Status == "restarting" || c.Status == "dead" {
			st.State = "unhealthy"
		}
	}
	if read {
		return st, nil
	}
	if action == "logs" {
		if c.ID == "" {
			return st, errors.New("尚未创建容器")
		}
		st.Logs, err = d.run(ctx, st.Dir, "logs", "--no-color", "--tail", "150", "app")
		if d.Template.Database != "" {
			st.Logs = dbPasswordPatternUnanchored.ReplaceAllString(st.Logs, "[已隐藏]")
		}
		return st, err
	}
	if action == "database" {
		st.Database, err = d.databaseAction(ctx, st.Dir, c, *r.Request.Operation)
		return st, err
	}
	file := filepath.Join(st.Dir, "compose.yaml")
	saved := filepath.Join(st.Dir, "retained.json")
	switch action {
	case "rebind":
		return st, d.rebind(ctx, st.Dir, *r.Request.Binding, c.Running)
	case "install":
		if st.Installed || c.ID != "" {
			return st, errors.New("该应用已安装，请刷新后管理")
		}
		if retained && (d.Template.Image != r.Template.Image || d.Template.DataPath != r.Template.DataPath) {
			return st, errors.New("保留数据与新模板不匹配，请先检查备份")
		}
		// Retained databases keep their exact image. Reinstall is not an upgrade.
		if !retained || d.Template.Database == "" {
			d.Template = r.Template
		}
		d.Binding = *r.Request.Binding
		engineProgress(10, "正在检查监听设置")
		if e := d.Binding.checkAvailable(composeBinding{}); e != nil {
			return st, e
		}
		token := make([]byte, 16)
		if _, e := rand.Read(token); e != nil {
			return st, e
		}
		d.Instance = hex.EncodeToString(token)
		if !retained {
			d.VolumeOwner = d.Instance
		}
		d.Provisioning = false
		body, e := d.render()
		if e != nil {
			return st, e
		}
		engineProgress(30, "正在拉取并校验容器镜像")
		if _, e = composeDocker(ctx, st.Dir, "pull", d.Template.Image+"@"+d.Template.Digest); e != nil {
			return st, e
		}
		if existing, e := d.inspect(ctx); e != nil || existing.ID != "" {
			return st, errComposeChanged
		}
		now, keep, e := readComposeDeployment(st.Dir, r.ID)
		if e != nil || keep != retained || !reflect.DeepEqual(previous, now) {
			return st, errComposeChanged
		}
		if !st.Retained {
			// Save the owner before Docker creates anything. If the connection
			// drops, the next install can check and reuse this unstarted volume.
			reservation := d
			reservation.Provisioning = true
			pending, e := reservation.render()
			if e != nil {
				return st, e
			}
			if e = writeAtomicFile(saved, pending, 0600); e != nil {
				return st, e
			}
			previous, retained = reservation, true
			if _, e = composeDocker(ctx, st.Dir, "volume", "create", "--driver", "local",
				"--label", composeOwner+"="+d.VolumeOwner, "--label", "com.docker.compose.project="+d.project(), d.volume()); e != nil {
				return st, e
			}
		}
		if e = d.checkResources(ctx, true); e != nil {
			return st, e
		}
		if d.Template.Database != "" {
			if _, _, e = databaseFiles(st.Dir, d.Template.Database, !st.Retained); e != nil {
				return st, e
			}
		}
		now, keep, e = readComposeDeployment(st.Dir, r.ID)
		if e != nil || keep != retained || !reflect.DeepEqual(previous, now) {
			return st, errComposeChanged
		}
		// Stage the new manifest at the retained path. Rename is the commit point.
		if e = writeAtomicFile(saved, body, 0600); e != nil {
			return st, e
		}
		if e = os.Rename(saved, file); e != nil {
			return st, e
		}
		fallthrough
	case "start":
		engineProgress(72, "正在启动 Compose 应用")
		if _, err = d.run(ctx, st.Dir, "up", "-d", "--no-build"); err == nil {
			err = d.waitReady(ctx)
		}
	case "restart":
		if _, err = d.run(ctx, st.Dir, "restart", "app"); err == nil {
			err = d.waitReady(ctx)
		}
	case "stop":
		_, err = d.run(ctx, st.Dir, "stop", "app")
	case "uninstall":
		if c.Running {
			return st, errors.New("请先停止应用再卸载")
		}
		if d.Template.Database != "" {
			if e := d.setDatabaseSchedule(-1, 0); e != nil {
				return st, e
			}
		}
		// Never pass --volumes. A reinstall can reuse only the same owned volume.
		if _, err = d.run(ctx, st.Dir, "down"); err == nil {
			err = os.Rename(file, saved)
		}
	}
	return st, err
}
