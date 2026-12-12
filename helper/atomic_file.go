package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

func readRegularFile(path string) ([]byte, os.FileMode, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, 0, err
	}
	if !info.Mode().IsRegular() {
		return nil, 0, fmt.Errorf("%s 不是普通文件，请手动修正", path)
	}
	data, err := os.ReadFile(path)
	return data, info.Mode().Perm(), err
}

func writeAtomicFile(path string, data []byte, mode os.FileMode) error {
	staged, err := stageFile(filepath.Dir(path), data)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	if err := os.Chmod(staged, mode); err != nil {
		return err
	}
	return os.Rename(staged, path)
}

func stageFile(dir string, data []byte) (string, error) {
	file, err := os.CreateTemp(dir, ".star-ssh-*")
	if err != nil {
		return "", err
	}
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	if err := errors.Join(err, file.Close()); err != nil {
		os.Remove(file.Name())
		return "", err
	}
	return file.Name(), nil
}
