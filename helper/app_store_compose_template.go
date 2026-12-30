package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
)

// Recipes describe a single service. Neither Compose source nor host
// paths, shell fragments, Docker options or health commands cross the wire.
type composeRecipe struct {
	Image       string            `json:"image"`
	Tag         string            `json:"tag"`
	Digest      string            `json:"digest"`
	Port        uint16            `json:"port"`
	DataPath    string            `json:"dataPath"`
	Environment map[string]string `json:"environment"`
	HealthPath  string            `json:"healthPath,omitempty"`
	Database    string            `json:"database,omitempty"`
}

type composeStoreRequest struct {
	ID       string        `json:"id"`
	Template composeRecipe `json:"template"`
	Request  struct {
		Type      string             `json:"type"`
		Binding   *composeBinding    `json:"binding,omitempty"`
		Previous  *composeBinding    `json:"previous,omitempty"`
		Rollback  *composeRollback   `json:"rollback,omitempty"`
		Instance  string             `json:"instance,omitempty"`
		Confirm   string             `json:"confirm,omitempty"`
		Operation *databaseOperation `json:"operation,omitempty"`
	} `json:"request"`
}

var (
	composeAppID      = regexp.MustCompile(`^compose-[a-z0-9][a-z0-9-]{0,39}$`)
	composeImage      = regexp.MustCompile(`^(ghcr\.io|docker\.io)/[a-z0-9][a-z0-9_-]*/[a-z0-9][a-z0-9_.-]*$`)
	composeTag        = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$`)
	composeDigest     = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	composePath       = regexp.MustCompile(`^(/[a-zA-Z0-9_-]+)+$`)
	composeEnvKey     = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)
	composeEnvValue   = regexp.MustCompile(`^[A-Za-z0-9_./:@,+ -]{1,200}$`)
	composeInstance   = regexp.MustCompile(`^[0-9a-f]{32}$`)
	errComposeInvalid = errors.New("无效的 Compose 应用模板或操作")
	errComposeChanged = errors.New("应用编排或资源归属已变化，请在 Docker 工作区核对后重试")
)

func (r composeRecipe) valid(id string) bool {
	if !composeAppID.MatchString(id) || len(r.Image) > 150 || !composeImage.MatchString(r.Image) ||
		!composeTag.MatchString(r.Tag) || r.Tag == "latest" || !composeDigest.MatchString(r.Digest) || r.Port == 0 ||
		len(r.DataPath) > 150 || !composePath.MatchString(r.DataPath) || len(r.HealthPath) > 150 ||
		r.Environment == nil || len(r.Environment) > 32 {
		return false
	}
	if profile, ok := databaseProfiles[id]; ok {
		return profile.matches(r)
	}
	if r.Database != "" || !composePath.MatchString(r.HealthPath) {
		return false
	}
	for k, v := range r.Environment {
		if !composeEnvKey.MatchString(k) || !composeEnvValue.MatchString(v) {
			return false
		}
	}
	if id == "compose-star-ssh-sync" {
		return r.Image == "ghcr.io/qiweiff/star-ssh-sync" && r.Port == 14403 && r.DataPath == "/app/data" && r.HealthPath == "/health" &&
			len(r.Environment) == 2 && r.Environment["STAR_SSH_SYNC_ADDR"] == ":14403" && r.Environment["STAR_SSH_SYNC_DATA_DIR"] == "/app/data"
	}
	return true
}

func readComposeStoreRequest(input io.Reader) (composeStoreRequest, error) {
	var r composeStoreRequest
	data, err := io.ReadAll(io.LimitReader(input, 16385))
	if err != nil || len(data) > 16384 {
		return r, errComposeInvalid
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&r) != nil || d.Decode(new(any)) != io.EOF || !r.Template.valid(r.ID) {
		return r, errComposeInvalid
	}
	a := r.Request
	noBinding := a.Binding == nil && a.Previous == nil
	if a.Type == "deleteVolume" || a.Type == "clearVolumeRecord" {
		if noBinding && a.Operation == nil && a.Rollback == nil && composeInstance.MatchString(a.Instance) &&
			a.Confirm == (composeDeployment{ID: r.ID}).volume() {
			return r, nil
		}
		return r, errComposeInvalid
	}
	if a.Confirm != "" {
		return r, errComposeInvalid
	}
	if a.Operation != nil {
		if a.Type == "database" && r.Template.Database != "" && noBinding && a.Rollback == nil && composeInstance.MatchString(a.Instance) && a.Operation.valid(r.Template.Database) {
			return r, nil
		}
		return r, errComposeInvalid
	}
	if a.Rollback != nil {
		if a.Type == "recover" && noBinding && composeInstance.MatchString(a.Instance) && a.Rollback.Binding.valid() && a.Rollback.Attempt.valid() {
			return r, nil
		}
		return r, errComposeInvalid
	}
	switch a.Type {
	case "status":
		if noBinding && a.Instance == "" {
			return r, nil
		}
	case "install":
		if a.Binding != nil && a.Binding.valid() && a.Previous == nil && a.Instance == "" {
			return r, nil
		}
	case "rebind":
		if a.Binding != nil && a.Binding.valid() && a.Previous != nil && a.Previous.valid() && composeInstance.MatchString(a.Instance) {
			return r, nil
		}
	case "start", "restart":
		if a.Binding == nil && a.Previous != nil && a.Previous.valid() && composeInstance.MatchString(a.Instance) {
			return r, nil
		}
	case "stop", "uninstall", "logs":
		if noBinding && composeInstance.MatchString(a.Instance) {
			return r, nil
		}
	}
	return r, errComposeInvalid
}

const composeOwner = "com.starssh.store.instance"

type composeDeployment struct {
	ID           string           `json:"id"`
	Instance     string           `json:"instance"`
	VolumeOwner  string           `json:"volumeOwner"`
	Provisioning bool             `json:"provisioning,omitempty"`
	Binding      composeBinding   `json:"binding"`
	Rollback     *composeRollback `json:"rollback,omitempty"`
	Template     composeRecipe    `json:"template"`
}

func (d composeDeployment) project() string { return "starssh-" + d.ID }
func (d composeDeployment) volume() string  { return d.project() + "_data" }
func (d composeDeployment) render() ([]byte, error) {
	r := d.Template
	if !r.valid(d.ID) || !composeInstance.MatchString(d.Instance) || !composeInstance.MatchString(d.VolumeOwner) || !d.Binding.valid() ||
		(d.Rollback != nil && (d.Provisioning || !d.Rollback.Binding.valid() || !d.Rollback.Attempt.valid() ||
			(d.Binding != d.Rollback.Binding && d.Binding != d.Rollback.Attempt))) {
		return nil, errComposeInvalid
	}
	labels := map[string]string{composeOwner: d.Instance}
	// Database services additionally mount a fixed read-only credential/config directory.
	service := map[string]any{
		"image": r.Image + "@" + r.Digest, "restart": "unless-stopped", "labels": labels,
		"environment": r.Environment,
		"volumes":     []string{"data:" + r.DataPath},
		"healthcheck": map[string]any{
			"test":     []string{"CMD", "wget", "-q", "-O", "/dev/null", fmt.Sprintf("http://127.0.0.1:%d%s", r.Port, r.HealthPath)},
			"interval": "15s", "timeout": "4s", "retries": 3, "start_period": "10s",
		},
	}
	if r.Database != "" {
		r.databaseService(service)
	}
	if d.Binding.Mode != "none" {
		service["ports"] = []string{fmt.Sprintf("%s:%d", d.Binding.endpoint(), r.Port)}
	}
	return json.MarshalIndent(map[string]any{
		"name": d.project(), "x-starssh": d,
		"services": map[string]any{"app": service},
		// An externally managed volume must exist. Compose must never silently
		// initialize a fresh database after someone deletes the original volume.
		"volumes":  map[string]any{"data": map[string]any{"external": true, "name": d.volume()}},
		"networks": map[string]any{"default": map[string]any{"labels": labels}},
	}, "", "  ")
}

// Compare the entire document before handing it to Compose, including fields
// we never generate. A manually edited project belongs to its administrator.
func readComposeDeployment(dir, id string) (d composeDeployment, retained bool, err error) {
	for i, file := range []string{"compose.yaml", "retained.json"} {
		path := filepath.Join(dir, file)
		info, e := os.Lstat(path)
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil || d.ID != "" || !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Mode().Perm() != 0600 || info.Size() > 32768 {
			return d, false, errComposeChanged
		}
		raw, e := os.ReadFile(path)
		var meta struct {
			Deployment composeDeployment `json:"x-starssh"`
		}
		if e != nil || json.Unmarshal(raw, &meta) != nil || meta.Deployment.ID != id {
			return d, false, errComposeChanged
		}
		d = meta.Deployment
		rendered, e := d.render()
		if e != nil || !bytes.Equal(rendered, raw) || (i == 0 && d.Provisioning) || (i == 1 && d.Rollback != nil) {
			return d, false, errComposeChanged
		}
		retained = i == 1
	}
	return d, retained, nil
}
