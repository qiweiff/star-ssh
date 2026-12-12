package main

import (
	_ "embed"
	"encoding/base64"
	"errors"
	"fmt"
	"os/exec"
	"strings"
)

//go:embed conditional_write.sh
var conditionalWriteScript string

func writeCrontab(expected string, lines []string) error {
	encode := base64.StdEncoding.EncodeToString
	command := exec.Command("sh", "-c", strings.ReplaceAll(conditionalWriteScript, "\r\n", "\n"), "star-ssh", "crontab", "")
	command.Stdin = strings.NewReader(encode([]byte(expected)) + "\n" + encode([]byte(strings.Join(lines, "\n")+"\n")) + "\n")
	if output, err := command.CombinedOutput(); err != nil {
		if command.ProcessState != nil && command.ProcessState.ExitCode() == 73 {
			return errors.New("远端 crontab 已变更，请重试")
		}
		return fmt.Errorf("crontab update failed: %s", strings.TrimSpace(string(output)))
	}
	return nil
}

func currentCrontab() string {
	output, err := exec.Command("crontab", "-l").Output()
	if err != nil {
		return ""
	}
	return string(output)
}
