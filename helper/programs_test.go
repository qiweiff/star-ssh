package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

const testProgramID = "12345678-1234-4567-89ab-123456789abc"

func TestProgramDefinitionRoundTripAndServiceIdentity(t *testing.T) {
	dir, err := programDataDirectory(t.TempDir(), true)
	if err != nil {
		t.Fatal(err)
	}
	p := programDefinition{Name: "汇总 '日报'", Command: "printf '%s\\n' \"$PWD\"\necho done", WorkingDirectory: "/srv/app data", Note: "第一行\nsecond"}
	save := func(create bool) error {
		b, _ := json.Marshal(p)
		return saveProgram(dir, testProgramID, bytes.NewReader(b), create)
	}
	if err := save(true); err != nil {
		t.Fatal(err)
	}
	if err := save(true); err != nil {
		t.Fatalf("retry: %v", err)
	}
	p.Name, p.Note = "新名称", "已修改"
	if err := save(false); err != nil {
		t.Fatal(err)
	}
	record, err := readProgram(dir, testProgramID)
	if err != nil || record != p {
		t.Fatalf("record: %+v, %v", record, err)
	}
	service := programService(testProgramID)
	for _, definition := range []string{service.systemdUnit(), service.openRCScript()} {
		if strings.Contains(definition, p.Command) || strings.Contains(definition, p.Name) || !strings.Contains(definition, "programs run "+testProgramID) {
			t.Fatalf("service must reference the stable ID only: %s", definition)
		}
		if strings.Contains(definition, "Restart=on-failure") || strings.Contains(definition, "supervise-daemon") {
			t.Fatal("completed jobs must not respawn")
		}
	}
	if _, err := programCommand([]string{"start", "../../etc"}, nil); err == nil {
		t.Fatal("accepted path traversal in program ID")
	}
	data, _ := json.Marshal(programDefinition{Name: "test", Command: "echo ok", WorkingDirectory: "relative"})
	if _, err := decodeProgram(bytes.NewReader(data)); err == nil {
		t.Fatal("accepted a relative working directory")
	}
}

func TestProgramConfigRejectsWritableParentsAndSymlinks(t *testing.T) {
	root := t.TempDir()
	unsafe := filepath.Join(root, "shared")
	if err := os.Mkdir(unsafe, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(unsafe, 0o777); err != nil {
		t.Fatal(err)
	}
	if _, err := programDataDirectory(unsafe, true); err == nil {
		t.Fatal("accepted a directory that another user can rename entries in")
	}
	if err := os.Symlink(unsafe, filepath.Join(root, dataLayout.Persistent.Programs)); err != nil {
		t.Fatal(err)
	}
	if _, err := programDataDirectory(root, true); err == nil {
		t.Fatal("accepted redirected program definitions")
	}
}

func TestProgramLogsBoundRetentionAndTail(t *testing.T) {
	dir := t.TempDir()
	log, err := openProgramLog(dir, testProgramID)
	if err != nil {
		t.Fatal(err)
	}
	defer log.close()
	block := bytes.Repeat([]byte("x"), 2*programLogFileSize+123)
	if n, err := log.Write(block); err != nil || n != len(block) {
		t.Fatalf("write: %d, %v", n, err)
	}
	if _, err := log.Write([]byte("last line\n")); err != nil {
		t.Fatal(err)
	}
	tail, err := programLogTail(dir, testProgramID)
	if err != nil || len(tail) != programLogViewSize || !strings.HasSuffix(tail, "last line\n") {
		t.Fatalf("tail size=%d, %v", len(tail), err)
	}
	files, _ := os.ReadDir(dir)
	if len(files) != 2 {
		t.Fatalf("retained %d files instead of two", len(files))
	}
}

func TestProgramExitAndManagerStop(t *testing.T) {
	dir := t.TempDir()
	log, err := openProgramLog(dir, testProgramID)
	if err != nil {
		t.Fatal(err)
	}
	defer log.close()
	p := programDefinition{WorkingDirectory: dir, Command: "pwd; echo second-stream >&2; exit 7"}
	stop := make(chan os.Signal, 1)
	interrupted, err := executeProgram(p, log, stop)
	if interrupted || err == nil {
		t.Fatalf("natural failure: interrupted=%v err=%v", interrupted, err)
	}
	content, err := programLogTail(dir, testProgramID)
	if err != nil || !strings.Contains(content, dir+"\nsecond-stream\n") {
		t.Fatalf("stdout and stderr: %q %v", content, err)
	}
	p.Command = "echo $$ > child.pid; exec sleep 120"
	done := make(chan error, 1)
	go func() {
		interrupted, err := executeProgram(p, log, stop)
		if !interrupted && err == nil {
			err = errors.New("stop treated as natural completion")
		}
		done <- err
	}()
	var pid int
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		data, _ := os.ReadFile(filepath.Join(dir, "child.pid"))
		if pid, _ = strconv.Atoi(strings.TrimSpace(string(data))); pid > 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	stop <- syscall.SIGTERM
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(6 * time.Second):
		t.Fatal("stop did not terminate the foreground process")
	}
	if pid <= 0 || !errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
		t.Fatal("expected the launched child process to be gone")
	}
}
