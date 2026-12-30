package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"path/filepath"
	"reflect"
	"strconv"
	"time"
)

// Host publication is a local deployment choice. The signed recipe controls
// the container's port, internal service address and health check.
type composeBinding struct {
	Mode string `json:"mode"`
	IP   string `json:"ip,omitempty"`
	Port uint16 `json:"port,omitempty"`
}

func (b composeBinding) valid() bool {
	switch b.Mode {
	case "none":
		return b.Port == 0 && b.IP == ""
	case "local", "all":
		return b.Port != 0 && b.IP == ""
	case "ip":
		a, e := netip.ParseAddr(b.IP)
		return b.Port != 0 && e == nil && a.String() == b.IP && a.Zone() == "" && !a.Is4In6() &&
			!a.IsUnspecified() && !a.IsMulticast() && b.IP != "255.255.255.255"
	}
	return false
}

func (b composeBinding) host() string {
	switch b.Mode {
	case "local":
		return "127.0.0.1"
	case "all":
		return "0.0.0.0"
	default:
		return b.IP
	}
}

func (b composeBinding) endpoint() string {
	return net.JoinHostPort(b.host(), strconv.Itoa(int(b.Port)))
}

func (b composeBinding) checkAvailable(active composeBinding) error {
	if !b.valid() {
		return errComposeInvalid
	}
	if b.Mode == "none" {
		return nil
	}
	addr := netip.MustParseAddr(b.host())
	network := "tcp4"
	if addr.Is6() {
		network = "tcp6"
	}
	// A running container can occupy the same socket we're about to replace.
	// In that case probe the address, then let Docker arbitrate the actual port.
	endpoint := b.endpoint()
	if b.Port == active.Port && (b.host() == active.host() ||
		(addr.Is4() && (active.Mode == "all" || (b.Mode == "all" && netip.MustParseAddr(active.host()).Is4())))) {
		endpoint = net.JoinHostPort(b.host(), "0")
	}
	l, e := net.Listen(network, endpoint)
	if e != nil {
		return fmt.Errorf("无法监听 %s，请确认 IP 属于此服务器且端口未被占用", b.endpoint())
	}
	return l.Close()
}

// Preserve both bindings until the new container has passed its health check.
// A disconnected SSH session can leave either container behind.
type composeRollback struct {
	Binding composeBinding `json:"binding"`
	Attempt composeBinding `json:"attempt"`
	Running bool           `json:"running"`
}

func (d composeDeployment) replaceManifest(dir string, next composeDeployment) error {
	body, e := next.render()
	if e != nil {
		return e
	}
	current, retained, e := readComposeDeployment(dir, d.ID)
	if e != nil || retained || !reflect.DeepEqual(current, d) {
		return errComposeChanged
	}
	return writeAtomicFile(filepath.Join(dir, "compose.yaml"), body, 0600)
}

func (d composeDeployment) applyBinding(ctx context.Context, dir string) error {
	args := []string{"up", "--no-build", "--pull", "never", "--force-recreate"}
	if d.Rollback.Running {
		args = append(args, "-d")
	} else {
		args = append(args, "--no-start")
	}
	if _, e := d.run(ctx, dir, args...); e != nil {
		return e
	}
	if d.Rollback.Running {
		if e := d.waitReady(ctx); e != nil {
			return e
		}
	} else {
		c, e := d.inspect(ctx)
		if e != nil {
			return e
		}
		if c.ID == "" || c.Running {
			return errors.New("无法保持容器的停止状态")
		}
	}
	finished := d
	finished.Rollback = nil
	return d.replaceManifest(dir, finished)
}

func (d composeDeployment) restoreBinding(dir string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	if err := d.checkResources(ctx, true); err != nil {
		return err
	}
	if _, err := d.inspectOwned(ctx, true); err != nil {
		return err
	}
	original := d
	original.Binding = d.Rollback.Binding
	if e := d.replaceManifest(dir, original); e != nil {
		return e
	}
	return original.applyBinding(ctx, dir)
}

func (d composeDeployment) rebind(ctx context.Context, dir string, b composeBinding, running bool) error {
	if b == d.Binding {
		return nil
	}
	var active composeBinding
	if running {
		active = d.Binding
	}
	if e := b.checkAvailable(active); e != nil {
		return e
	}
	next := d
	next.Binding = b
	next.Rollback = &composeRollback{Binding: d.Binding, Attempt: b, Running: running}
	if err := d.replaceManifest(dir, next); err != nil {
		return err
	}
	// Leave time for recovery within the desktop command deadline.
	apply, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	if e := next.applyBinding(apply, dir); e != nil {
		if restore := next.restoreBinding(dir); restore != nil {
			return fmt.Errorf("应用监听设置失败（%v），恢复原设置也失败（%v），请检查 Docker 后重试恢复", e, restore)
		}
		return fmt.Errorf("应用监听设置失败，已恢复原设置。%w", e)
	}
	return nil
}
