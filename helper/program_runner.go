package main

import (
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
	"time"
)

// Boot follows the actual foreground invocation, including starts and stops
// issued with systemctl or rc-service outside the desktop.
func runManagedProgram(id string) (result error) {
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(stop)

	interrupted := false
	service := programService(id)
	defer func() {
		if !interrupted || !hostServices.shuttingDown() {
			result = errors.Join(result, hostServices.setBoot(service, false))
		}
	}()
	log, err := openProgramLog(programLogDir, id)
	if err != nil {
		return err
	}
	defer log.close()
	defer func() {
		if result != nil {
			log.event("运行失败：%v", result)
		}
	}()
	dir, err := programDataDirectory(remoteDataDir(), false)
	if err != nil {
		return err
	}
	p, err := readProgram(dir, id)
	if err != nil {
		return err
	}
	if !hostServices.enabled(service) {
		if err := hostServices.changeBoot(service, true); err != nil {
			return err
		}
	}
	log.event("启动 %s", p.Name)
	interrupted, err = executeProgram(p, log, stop)
	if err == nil {
		if interrupted {
			log.event("程序已停止")
		} else {
			log.event("程序已退出，退出码 0")
		}
	}
	return err
}

func executeProgram(p programDefinition, log *programLog, stop <-chan os.Signal) (bool, error) {
	select {
	case <-stop:
		return true, nil
	default:
	}
	cmd := exec.Command("/bin/sh", "-c", p.Command)
	cmd.Dir = p.WorkingDirectory
	if cmd.Dir == "" {
		cmd.Dir = "/"
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Stdout, cmd.Stderr = log, log
	// A descendant inheriting the output pipe must not keep an exited shell alive.
	cmd.WaitDelay = time.Second
	if err := cmd.Start(); err != nil {
		return false, err
	}
	group := -cmd.Process.Pid
	defer syscall.Kill(group, syscall.SIGKILL)
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err := <-done:
		return false, err
	case <-stop:
		_ = syscall.Kill(group, syscall.SIGTERM)
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			_ = syscall.Kill(group, syscall.SIGKILL)
			<-done
		}
		return true, nil
	}
}
