package main

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const xrayServiceName = "star-ssh-xray"

var xrayAdapter = storeAdapter{
	external: externalXray,
	extract:  func(data []byte, dir, _, arch string) error { return extractXray(data, dir, arch) },
	service: func(dir, id string) storeService {
		return storeService{
			id: id, unit: xrayService(dir), config: filepath.Join(dir, "config.json"),
			check: func(bin, config, version string) (storeAttachments, error) {
				files, err := checkXray(bin, config, version)
				if err != nil {
					return nil, err
				}
				return func() (func() error, error) { return replaceXrayTLS(bin, files) }, nil
			},
		}
	},
	// The application lock always precedes the certificate lock. The certificate
	// paths never acquire the app lock in the reverse order.
	lock: func(action string) (io.Closer, error) {
		switch action {
		case "install", "uninstall", "apply", "start", "restart", "enable":
			return lockCertificateFiles(context.Background())
		}
		return nil, nil
	},
}

func externalXray() bool {
	if _, err := exec.LookPath("xray"); err == nil {
		return true
	}
	for _, p := range []string{"/usr/bin/xray", "/usr/local/bin/xray", "/etc/xray", "/usr/local/etc/xray", "/etc/systemd/system/xray.service", "/usr/lib/systemd/system/xray.service", "/run/systemd/system/xray.service"} {
		if _, err := os.Lstat(p); !errors.Is(err, os.ErrNotExist) {
			return true
		}
	}
	return false
}

func extractXray(data []byte, dir, arch string) error {
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return errors.New("无效的 Xray 压缩包")
	}
	files := map[string]os.FileMode{"xray": 0755, "geoip.dat": 0644, "geosite.dat": 0644}
	for _, f := range z.File {
		mode, ok := files[f.Name]
		if !ok {
			continue
		}
		if mode == 0 || !f.Mode().IsRegular() || f.UncompressedSize64 > maxStoreFile || f.UncompressedSize64 == 0 {
			return errors.New("安装包内容异常")
		}
		reader, e := f.Open()
		if e != nil {
			return e
		}
		stream := bufio.NewReader(reader)
		if f.Name == "xray" {
			content, _ := stream.Peek(20)
			machine := map[string]byte{"amd64": 62, "arm64": 183}[arch]
			if len(content) < 20 || !bytes.HasPrefix(content, []byte("\x7fELF\x02\x01")) || machine == 0 || content[18] != machine || content[19] != 0 {
				reader.Close()
				return errors.New("Xray 与服务器架构不匹配")
			}
		}
		output, e := os.OpenFile(filepath.Join(dir, f.Name), os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if e != nil {
			reader.Close()
			return e
		}
		written, e := io.Copy(output, io.LimitReader(stream, maxStoreFile+1))
		if errors.Join(e, output.Close(), reader.Close()) != nil || written > maxStoreFile {
			return errors.New("安装包解压失败")
		}
		// The SSH login's umask may be 0077. The dynamic service user must
		// still be able to use the validated files inside its private mount.
		if e = os.Chmod(filepath.Join(dir, f.Name), mode); e != nil {
			return e
		}
		files[f.Name] = 0
	}
	for _, v := range files {
		if v != 0 {
			return errors.New("安装包缺少程序或地理数据")
		}
	}
	return os.Chmod(dir, 0755)
}

// RuntimeDirectory is private to the dynamic user. Config and binaries live
// under the root-only app directory and are mounted read-only inside the unit.
func xrayProperties(run, bin, config string) []string {
	props := append(storeProperties(run, bin, ""), "Environment=XRAY_LOCATION_ASSET=/run/"+run+"/app")
	if config != "" {
		props = append(props, "BindReadOnlyPaths="+config+":/run/"+run+"/config.json")
	}
	return props
}

func xrayService(dir string) managedService {
	props := xrayProperties(xrayServiceName, filepath.Join(dir, "active"), filepath.Join(dir, "config.json"))
	unit := "[Unit]\nDescription=StarSSH managed Xray-core\nAfter=network-online.target\n\n[Service]\nType=exec\n" + strings.Join(props, "\n") + "\nExecStart=/run/star-ssh-xray/app/xray run -c /run/star-ssh-xray/config.json\n\n[Install]\nWantedBy=multi-user.target\n"
	return managedService{name: xrayServiceName, customUnit: unit}
}

func checkXray(bin, config, version string) (map[string][]byte, error) {
	const run = "star-ssh-xray-check"
	bundle, err := prepareXrayTLS(bin, config)
	if err != nil {
		return nil, err
	}
	if bundle != nil {
		defer os.RemoveAll(bundle.dir)
		bin = bundle.dir
		config = filepath.Join(bin, "test.json")
	}
	args := []string{"--wait", "--quiet", "--collect", "--pipe", "--property=PrivateNetwork=yes"}
	for _, p := range xrayProperties(run, bin, config) {
		args = append(args, "--property="+p)
	}
	args = append(args, "/usr/bin/env", "/run/"+run+"/app/xray")
	result, err := serviceCommand("systemd-run", append(args, "version")...)
	if err != nil || !strings.HasPrefix(result, "Xray "+version+" ") {
		return nil, storeValidationError(result, err, errors.New("Xray 版本校验失败，请检查 systemd 隔离环境和安装包"))
	}
	if config != "" {
		if result, err = serviceCommand("systemd-run", append(args, "run", "-test", "-c", "/run/"+run+"/config.json")...); err != nil {
			return nil, storeValidationError(result, err, errors.New("Xray 配置校验失败，原配置未修改。请检查 JSON 字段与所选版本是否兼容"))
		}
	}
	if bundle != nil {
		return bundle.files, nil
	}
	return nil, nil
}
