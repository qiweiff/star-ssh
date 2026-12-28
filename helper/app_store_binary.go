package main

import (
	"crypto/sha256"
	"debug/elf"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
)

var (
	binaryUpload  = regexp.MustCompile(`^upload-[a-f0-9]{32}\.bin$`)
	binaryRelease = regexp.MustCompile(`^binary-([0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5})-[0-9a-f]{64}$`)
)

// Plain, single-file tools never get a unit, PATH entry or post-install hook.
// A private, relative symlink is the only published installation record.
func binaryCommand(st storeStatus, args []string) (any, error) {
	link := filepath.Join(st.Dir, "active")
	current, err := os.Readlink(link)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if current != "" {
		match := binaryRelease.FindStringSubmatch(current)
		if match == nil {
			return nil, errors.New("无法识别工具安装记录")
		}
		info, e := os.Lstat(filepath.Join(st.Dir, current))
		if e != nil || !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Mode().Perm() != 0700 {
			return nil, errors.New("工具安装文件已更改，请手动核对")
		}
		st.Version = match[1]
	}
	switch args[0] {
	case "status", "prepare":
		return st, nil
	case "install":
		if len(args) != 5 || args[4] != st.Version+"@"+st.State || !binaryUpload.MatchString(args[1]) {
			return nil, errors.New("工具安装状态或文件有误，请刷新后重试")
		}
		target := "binary-" + args[2] + "-" + args[3]
		if !binaryRelease.MatchString(target) {
			return nil, errors.New("工具版本或摘要无效")
		}
		upload := filepath.Join(st.Dir, args[1])
		defer os.Remove(upload)
		if err = verifyTool(upload, st.Arch, args[3]); err != nil {
			return nil, err
		}
		if err = os.Chmod(upload, 0700); err != nil {
			return nil, err
		}
		next := filepath.Join(st.Dir, ".next")
		if err = os.Remove(next); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		if err = os.Symlink(target, next); err != nil {
			return nil, err
		}
		defer os.Remove(next)
		dest := filepath.Join(st.Dir, target)
		if err = os.Rename(upload, dest); err != nil {
			return nil, err
		}
		if err = os.Rename(next, link); err != nil {
			if current != target {
				_ = os.Remove(dest)
			}
			return nil, err
		}
		if current == target {
			current = ""
		}
	case "uninstall":
		if current == "" {
			return nil, errors.New("工具未安装")
		}
		if err = os.Remove(link); err != nil {
			return nil, err
		}
	default:
		return nil, errors.New("此工具仅支持安装、切换版本和卸载")
	}
	if current != "" {
		err = os.Remove(filepath.Join(st.Dir, current))
	}
	return map[string]bool{"ok": err == nil}, err
}

func verifyTool(path, arch, digest string) error {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Size() > 64<<20 {
		return errors.New("无效的工具文件")
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err = io.Copy(hash, file); err != nil || fmt.Sprintf("%x", hash.Sum(nil)) != digest {
		return errors.New("工具文件校验失败")
	}
	f, err := elf.NewFile(file)
	machine := map[string]elf.Machine{"amd64": elf.EM_X86_64, "arm64": elf.EM_AARCH64}[arch]
	if err != nil || machine == 0 || f.Class != elf.ELFCLASS64 || f.Data != elf.ELFDATA2LSB || f.Machine != machine || (f.Type != elf.ET_EXEC && f.Type != elf.ET_DYN) || f.Entry == 0 {
		return errors.New("请检查 Linux 程序及服务器架构")
	}
	return nil
}
