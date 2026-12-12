package config

import (
	"bytes"
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadConfig_UsesDeploymentMasterKey(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("STAR_SSH_SYNC_DATA_DIR", dataDir)
	t.Setenv("STAR_SSH_SYNC_ADDR", ":19999")
	t.Setenv("STAR_SSH_SYNC_LOG_DIR", filepath.Join(dataDir, "logs"))
	t.Setenv("STAR_SSH_SYNC_MASTER_KEY", base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32)))

	cfg, err := LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig() error = %v", err)
	}
	if cfg.Addr != ":19999" {
		t.Fatalf("Addr = %q", cfg.Addr)
	}
	if !bytes.Equal(cfg.MasterKey, bytes.Repeat([]byte{7}, 32)) {
		t.Fatalf("JWTKey = %q", cfg.MasterKey)
	}
}

func TestLoadConfig_GeneratesStableMasterKey(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("STAR_SSH_SYNC_DATA_DIR", dataDir)
	t.Setenv("STAR_SSH_SYNC_MASTER_KEY", "")
	t.Setenv("STAR_SSH_SYNC_ADDR", "")

	cfg, err := LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig() error = %v", err)
	}
	if cfg.Addr != "127.0.0.1:14403" {
		t.Fatalf("default listen address = %q", cfg.Addr)
	}
	if len(cfg.MasterKey) == 0 {
		t.Fatal("expected generated master key")
	}
	if _, err := os.Stat(filepath.Join(dataDir, masterKeyFile)); err != nil {
		t.Fatalf("master key file: %v", err)
	}
	again, err := LoadConfig()
	if err != nil || !bytes.Equal(cfg.MasterKey, again.MasterKey) {
		t.Fatal("master key changed across restarts")
	}
}
