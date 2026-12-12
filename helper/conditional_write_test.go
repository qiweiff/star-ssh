package main

import (
	"encoding/base64"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func guardedWriteCommand(kind, target, expected, next string) *exec.Cmd {
	cmd := exec.Command("sh", "-c", strings.ReplaceAll(conditionalWriteScript, "\r\n", "\n"), "test", kind, target)
	encode := base64.StdEncoding.EncodeToString
	cmd.Stdin = strings.NewReader(encode([]byte(expected)) + "\n" + encode([]byte(next)) + "\n")
	return cmd
}

func TestConcurrentConfigWritesKeepOnlyOneWinner(t *testing.T) {
	for _, kind := range []string{"file", "crontab"} {
		t.Run(kind, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "current config")
			const before = "# original\n\n"
			writeTestNginxFile(t, path, before, 0o640)
			target := ""
			if kind == "file" {
				target = filepath.Join(dir, "link")
				if err := os.Symlink(path, target); err != nil {
					t.Fatal(err)
				}
			} else {
				writeTestNginxFile(t, filepath.Join(dir, "crontab"), "#!/bin/sh\ncase $1 in\n-l) cat \"$TEST_CRONTAB\";;\n-) cat > \"$TEST_CRONTAB\";;\n-r) rm \"$TEST_CRONTAB\";;\n*) exit 1;;\nesac\n", 0o700)
				t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
				t.Setenv("TEST_CRONTAB", path)
			}
			results := make(chan int, 2)
			for _, next := range []string{"# device one\n", "# device two\n"} {
				cmd := guardedWriteCommand(kind, target, before, next)
				if err := cmd.Start(); err != nil {
					t.Fatal(err)
				}
				go func() { _ = cmd.Wait(); results <- cmd.ProcessState.ExitCode() }()
			}
			first, second := <-results, <-results
			if (first != 0 || second != 73) && (first != 73 || second != 0) {
				t.Fatalf("exit codes %d, %d", first, second)
			}
			data, err := os.ReadFile(path)
			if err != nil || (string(data) != "# device one\n" && string(data) != "# device two\n") {
				t.Fatalf("%q, %v", data, err)
			}
			if err := guardedWriteCommand(kind, target, before, string(data)).Run(); err != nil {
				t.Fatalf("idempotent retry: %v", err)
			}
			if err := guardedWriteCommand(kind, target, strings.TrimSpace(string(data)), "wrong").Run(); err == nil {
				t.Fatal("ignored a trailing newline in the expected bytes")
			}
			if kind == "crontab" {
				if err := writeCrontab(before, []string{"stale boot hook"}); err == nil {
					t.Fatal("stale helper boot hook replaced the crontab")
				}
				if err := guardedWriteCommand(kind, target, string(data), "").Run(); err != nil {
					t.Fatal(err)
				}
				if _, err := os.Stat(path); !os.IsNotExist(err) {
					t.Fatal("failed to remove crontab")
				}
			} else if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o640 {
				t.Fatalf("lost original permissions: %v, %v", info, err)
			}
		})
	}
}

func TestWebsiteRejectsIncompleteStoredRecords(t *testing.T) {
	for _, data := range []string{
		`{"name":"site","domain":"site.test","port":443}`,
		`{"name":"site","domains":["site.test"],"httpPort":80,"type":"static","staticRoot":"/www"}`,
		`{"name":"site","domains":["site.test"],"httpEnabled":true,"httpPort":80,"staticRoot":"/www"}`,
		`{"name":"site","domains":["site.test"],"httpEnabled":true,"httpPort":80,"type":"proxy","target":"host:8080"}`,
	} {
		if _, err := decodeWebsiteRecord([]byte(data)); err == nil {
			t.Fatalf("accepted incomplete record %s", data)
		}
	}
}

func TestWebsiteChecksStoredRevision(t *testing.T) {
	path := filepath.Join(t.TempDir(), "site.json")
	const site = `{"name":"site","type":"static","staticRoot":"/www","domains":["site.test"],"httpEnabled":true,"httpPort":8080}`
	writeTestNginxFile(t, path, site, 0o600)
	first, err := readWebsiteRecordFile(path)
	if err != nil || first.Revision == "" {
		t.Fatalf("missing revision: %v", err)
	}
	if _, err := readWebsiteForUpdate(path, ""); err == nil {
		t.Fatal("accepted missing revision")
	}
	writeTestNginxFile(t, path, strings.Replace(site, "8080", "8081", 1), 0o600)
	if _, err := readWebsiteForUpdate(path, first.Revision); err == nil {
		t.Fatal("accepted stale port")
	}
	latest, err := readWebsiteRecordFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := readWebsiteForUpdate(path, latest.Revision); err != nil {
		t.Fatal(err)
	}
	data, err := encodeWebsiteRecord(latest)
	if strings.Contains(string(data), "\"domain\"") || strings.Contains(string(data), "\"port\"") {
		t.Fatalf("persisted single-domain or shared port fields: %s", data)
	}
	if err != nil || strings.Contains(string(data), "\"revision\"") {
		t.Fatalf("persisted derived revision: %s, %v", data, err)
	}
}
