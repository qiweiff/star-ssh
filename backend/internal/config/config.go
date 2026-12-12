package config

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	defaultAddr    = "127.0.0.1:14403"
	defaultDataDir = "data"
	masterKeyFile  = "v2_master_key"
)

type Config struct {
	Addr      string
	DataDir   string
	LogDir    string
	MasterKey []byte
}

func LoadConfig() (Config, error) {
	dataDir := getEnv("STAR_SSH_SYNC_DATA_DIR", defaultDataDir)
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return Config{}, fmt.Errorf("create data dir: %w", err)
	}

	key, err := loadMasterKey(dataDir)
	if err != nil {
		return Config{}, err
	}

	return Config{
		Addr:      getEnv("STAR_SSH_SYNC_ADDR", defaultAddr),
		DataDir:   dataDir,
		LogDir:    os.Getenv("STAR_SSH_SYNC_LOG_DIR"),
		MasterKey: key,
	}, nil
}

func getEnv(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func loadMasterKey(dataDir string) ([]byte, error) {
	decode := func(text string) ([]byte, error) {
		key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(text))
		if err != nil || len(key) != 32 {
			return nil, errors.New("sync master key must be 32 bytes encoded as base64")
		}
		return key, nil
	}
	if value := os.Getenv("STAR_SSH_SYNC_MASTER_KEY"); value != "" {
		return decode(value)
	}
	path := filepath.Join(dataDir, masterKeyFile)
	if data, err := os.ReadFile(path); err == nil {
		return decode(string(data))
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	key := make([]byte, 32)
	rand.Read(key)
	// Publish a completely written key without overwriting another instance's key.
	temp, err := os.CreateTemp(dataDir, ".sync-key-*")
	if err != nil {
		return nil, err
	}
	defer os.Remove(temp.Name())
	if _, err = temp.WriteString(base64.StdEncoding.EncodeToString(key)); err == nil {
		err = temp.Sync()
	}
	closeErr := temp.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	if err = os.Link(temp.Name(), path); errors.Is(err, os.ErrExist) {
		data, e := os.ReadFile(path)
		if e != nil {
			return nil, e
		}
		return decode(string(data))
	} else if err != nil {
		return nil, fmt.Errorf("persist v2 master key: %w", err)
	}
	return key, nil
}
