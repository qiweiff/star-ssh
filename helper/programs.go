package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"unicode/utf8"
)

const programLogDir = "/var/log/star-ssh-programs"
const maxProgramJSON = 128 * 1024

var programIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

type programDefinition struct {
	Name             string `json:"name"`
	Command          string `json:"command"`
	WorkingDirectory string `json:"workingDirectory"`
	Note             string `json:"note"`
}

type programEntry struct {
	programDefinition
	ID         string `json:"id"`
	State      string `json:"state"`
	StateError string `json:"stateError,omitempty"`
}

type programList struct {
	Manager   string         `json:"manager"`
	CanManage bool           `json:"canManage"`
	Programs  []programEntry `json:"programs"`
}

func programService(id string) managedService {
	return managedService{
		name: "star-ssh-program-" + id, description: "StarSSH managed program " + id,
		start: "programs run " + id, enableOnStart: true, runToCompletion: true,
	}
}

func handlePrograms(args []string) {
	result, err := programCommand(args, os.Stdin)
	if err != nil {
		fail(1, err.Error())
	}
	if result != nil {
		writeJSON(result)
	}
}

func programCommand(args []string, input io.Reader) (any, error) {
	if len(args) == 1 && args[0] == "list" {
		list := programList{Manager: hostServices.kind, CanManage: os.Geteuid() == 0, Programs: []programEntry{}}
		if !list.CanManage {
			return list, nil
		}
		dir, err := programDataDirectory(remoteDataDir(), false)
		if errors.Is(err, os.ErrNotExist) {
			return list, nil
		}
		if err != nil {
			return nil, err
		}
		list.Programs, err = listPrograms(dir, hostServices)
		return list, err
	}
	if len(args) != 2 || !programIDPattern.MatchString(args[1]) {
		return nil, errors.New("需要有效的程序 ID")
	}
	if os.Geteuid() != 0 {
		return nil, errors.New("管理系统程序需要 root 权限")
	}
	action, id := args[0], args[1]
	service := programService(id)
	if action == "run" {
		if hostServices.kind == "" || !service.invokedByInit() {
			return nil, errors.New("请通过服务管理器启动程序")
		}
		return nil, runManagedProgram(id)
	}
	dir, err := programDataDirectory(remoteDataDir(), action == "create")
	if err != nil {
		return nil, err
	}
	if action == "logs" {
		if _, err := readProgram(dir, id); err != nil {
			return nil, err
		}
		logs, err := programLogTail(programLogDir, id)
		return map[string]string{"text": logs}, err
	}
	if hostServices.kind == "" {
		return nil, errors.New("当前环境没有运行可用的 systemd 或 OpenRC 服务管理器")
	}
	lock, err := lockConfigFile(filepath.Join(dir, ".lock"))
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	if action == "create" || action == "update" {
		return map[string]string{"id": id}, saveProgram(dir, id, input, action == "create")
	}
	definition, err := readProgram(dir, id)
	if err != nil {
		if action == "delete" && errors.Is(err, os.ErrNotExist) {
			return map[string]bool{"ok": true}, nil
		}
		return nil, err
	}
	switch action {
	case "start", "restart":
		if definition.WorkingDirectory != "" {
			info, err := os.Stat(definition.WorkingDirectory)
			if err != nil {
				return nil, fmt.Errorf("无法访问工作目录: %w", err)
			}
			if !info.IsDir() {
				return nil, errors.New("工作目录必须是目录")
			}
		}
		if action == "restart" {
			err = hostServices.restart(service)
		} else {
			err = hostServices.start(service)
		}
	case "stop":
		err = hostServices.stop(service)
	case "delete":
		if err = hostServices.remove(service); err == nil {
			err = removeProgramLogs(programLogDir, id)
		}
		if err == nil {
			err = os.Remove(filepath.Join(dir, id+".json"))
		}
	default:
		return nil, fmt.Errorf("未知程序操作 %q", action)
	}
	return map[string]bool{"ok": true}, err
}

// Init executes these records as root, including at boot. All components of
// the resolved data path must protect entries against replacement by other users.
func programDataDirectory(root string, create bool) (string, error) {
	return managedDataDirectory(root, dataLayout.Persistent.Programs, create)
}

func managedDataDirectory(root, entry string, create bool) (string, error) {
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", err
	}
	for path := root; ; path = filepath.Dir(path) {
		info, err := os.Lstat(path)
		if err != nil {
			return "", err
		}
		if !info.IsDir() || !trustedProgramOwner(info) || (info.Mode().Perm()&0o022 != 0 && info.Mode()&os.ModeSticky == 0) {
			return "", fmt.Errorf("程序配置路径 %s 需要由 root 管理，并防止其他用户替换目录内容", path)
		}
		if path == filepath.Dir(path) {
			break
		}
	}
	dir := filepath.Join(root, entry)
	return dir, privateProgramDirectory(dir, create)
}

func trustedProgramOwner(info os.FileInfo) bool {
	uid := info.Sys().(*syscall.Stat_t).Uid
	return uid == 0 || uid == uint32(os.Geteuid())
}

func privateProgramDirectory(dir string, create bool) error {
	if create {
		if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() || !trustedProgramOwner(info) || info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("需要由 root 管理且其他用户不可写的目录 %s", dir)
	}
	return nil
}

func listPrograms(dir string, manager serviceManager) ([]programEntry, error) {
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	programs := []programEntry{}
	for _, file := range files {
		id, ok := strings.CutSuffix(file.Name(), ".json")
		if !ok || !programIDPattern.MatchString(id) {
			continue
		}
		definition, err := readProgram(dir, id)
		if errors.Is(err, os.ErrNotExist) {
			continue // Removed since ReadDir.
		}
		if err != nil {
			return nil, err
		}
		entry := programEntry{programDefinition: definition, ID: id, State: "unknown"}
		if manager.kind != "" {
			if state, err := manager.state(programService(id)); err != nil {
				entry.StateError = err.Error()
			} else {
				entry.State = state
			}
		}
		programs = append(programs, entry)
	}
	sort.SliceStable(programs, func(i, j int) bool { return programs[i].Name < programs[j].Name })
	return programs, nil
}

func readProgram(dir, id string) (programDefinition, error) {
	path := filepath.Join(dir, id+".json")
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return programDefinition{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return programDefinition{}, err
	}
	if !info.Mode().IsRegular() || !trustedProgramOwner(info) || info.Mode().Perm()&0o022 != 0 {
		return programDefinition{}, fmt.Errorf("程序配置权限不安全: %s", path)
	}
	return decodeProgram(f)
}

func decodeProgram(r io.Reader) (programDefinition, error) {
	var p programDefinition
	data, err := io.ReadAll(io.LimitReader(r, maxProgramJSON+1))
	if err != nil {
		return p, err
	}
	if len(data) > maxProgramJSON {
		return p, errors.New("程序配置过大")
	}
	if err := json.Unmarshal(data, &p); err != nil {
		return p, err
	}
	p.Name = strings.TrimSpace(p.Name)
	p.WorkingDirectory = strings.TrimSpace(p.WorkingDirectory)
	if p.Name == "" || utf8.RuneCountInString(p.Name) > 128 {
		return p, errors.New("程序名称需要 1 至 128 个字符")
	}
	if strings.TrimSpace(p.Command) == "" || len(p.Command) > 32*1024 || strings.ContainsRune(p.Command, 0) {
		return p, errors.New("请输入有效的启动命令（最多 32 KiB）")
	}
	if p.WorkingDirectory != "" && (!filepath.IsAbs(p.WorkingDirectory) || strings.ContainsRune(p.WorkingDirectory, 0)) {
		return p, errors.New("工作目录需要使用绝对路径")
	}
	if utf8.RuneCountInString(p.Note) > 2048 {
		return p, errors.New("备注最多 2048 个字符")
	}
	return p, nil
}

func saveProgram(dir, id string, input io.Reader, create bool) error {
	p, err := decodeProgram(input)
	if err != nil {
		return err
	}
	current, err := readProgram(dir, id)
	if err == nil && current == p {
		return nil // Repeated submission of the same draft.
	}
	if err != nil && !(create && errors.Is(err, os.ErrNotExist)) {
		return err
	}
	if create && err == nil {
		return errors.New("程序 ID 已存在，请重新创建")
	}
	data, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return writeAtomicFile(filepath.Join(dir, id+".json"), data, 0o600)
}
