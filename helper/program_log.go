package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

const programLogFileSize = 2 << 20
const programLogViewSize = 64 << 10

// One foreground invocation owns the writer. os/exec combines stdout and stderr
// into one pipe when both refer to the same writer.
type programLog struct {
	path string
	file *os.File
	size int64
}

func openProgramLog(dir, id string) (*programLog, error) {
	if err := privateProgramDirectory(dir, true); err != nil {
		return nil, err
	}
	log := &programLog{path: filepath.Join(dir, id+".log")}
	return log, log.open()
}

func (l *programLog) open() error {
	file, err := os.OpenFile(l.path, os.O_WRONLY|os.O_CREATE|os.O_APPEND|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return err
	}
	l.file, l.size = file, info.Size()
	return nil
}

func (l *programLog) close() {
	if l.file != nil {
		_ = l.file.Close()
		l.file = nil
	}
}

func (l *programLog) Write(data []byte) (int, error) {
	n := 0
	for len(data) > 0 {
		if l.size >= programLogFileSize {
			l.close()
			if err := os.Rename(l.path, l.path+".1"); err != nil {
				return n, err
			}
			l.size = 0
		}
		if l.file == nil {
			if err := l.open(); err != nil {
				return n, err
			}
		}
		chunk := min(int64(len(data)), programLogFileSize-l.size)
		written, err := l.file.Write(data[:chunk])
		n += written
		l.size += int64(written)
		if err != nil {
			return n, err
		}
		data = data[written:]
	}
	return n, nil
}

func (l *programLog) event(format string, args ...any) {
	fmt.Fprintf(l, "\n[%s] %s\n", time.Now().Format(time.RFC3339), fmt.Sprintf(format, args...))
}

func programLogTail(dir, id string) (string, error) {
	if err := privateProgramDirectory(dir, false); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	path := filepath.Join(dir, id+".log")
	last, err := readProgramLogTail(path, programLogViewSize)
	if err != nil || len(last) == programLogViewSize {
		return string(last), err
	}
	previous, err := readProgramLogTail(path+".1", int64(programLogViewSize-len(last)))
	return string(previous) + string(last), err
}

func readProgramLogTail(path string, limit int64) ([]byte, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	return io.ReadAll(io.NewSectionReader(f, max(0, info.Size()-limit), min(info.Size(), limit)))
}

func removeProgramLogs(dir, id string) error {
	if err := privateProgramDirectory(dir, false); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	path := filepath.Join(dir, id+".log")
	for _, name := range []string{path, path + ".1"} {
		if err := os.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}
