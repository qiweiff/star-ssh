package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"golang.org/x/crypto/openpgp/armor"
)

// nginx.org's public packaging keys. Never trust keys supplied by a download or the host's keyring.
//
//go:embed nginx-keys/nginx.asc
var nginxPGP []byte

//go:embed nginx-keys/nginx_signing.rsa.pub
var nginxAPK []byte

const maxNginxBinary = 32 << 20

// Extract only the executable, without running package scripts or registering a service.
func officialNginxBinary(target nginxTarget, data []byte, version string) ([]byte, error) {
	dir, err := os.MkdirTemp("", "star-ssh-nginx-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Second)
	defer cancel()
	family, release, _ := strings.Cut(target.Repository, "/")
	switch family {
	case "ubuntu", "debian":
		return nginxDeb(ctx, dir, data, release, strings.TrimPrefix(target.Platform, "linux-"), version)
	case "centos", "amzn", "sles":
		return nginxRPM(ctx, dir, data)
	case "alpine":
		return nginxAlpine(ctx, dir, data)
	}
	return nil, errors.New("当前发行版没有对应的官方包，请使用内置版")
}

func nginxPackageTool(ctx context.Context, dir, tool string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, tool, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "LC_ALL=C", "HOME="+dir, "GNUPGHOME="+dir)
	return cmd
}

func nginxPGPKeyring() ([]byte, error) {
	var keys bytes.Buffer
	for _, part := range bytes.SplitAfter(nginxPGP, []byte("-----END PGP PUBLIC KEY BLOCK-----")) {
		if len(bytes.TrimSpace(part)) == 0 {
			continue
		}
		block, err := armor.Decode(bytes.NewReader(bytes.TrimSpace(part)))
		if err != nil {
			return nil, err
		}
		if _, err = io.Copy(&keys, block.Body); err != nil {
			return nil, err
		}
	}
	return keys.Bytes(), nil
}

// The desktop transfers the original signed InRelease, its Packages index and the .deb.
// gpgv emits only the authenticated plaintext. Match the exact distribution, CPU and nginx package.
func nginxDeb(ctx context.Context, dir string, data []byte, codename, arch, version string) ([]byte, error) {
	payload := tar.NewReader(bytes.NewReader(data))
	var files = map[string][]byte{}
	for {
		h, err := payload.Next()
		if err == io.EOF {
			break
		}
		if err != nil || h.Typeflag != tar.TypeReg || (h.Name != "InRelease" && h.Name != "Packages" && h.Name != "nginx.deb") || files[h.Name] != nil {
			return nil, errors.New("无效的 Nginx 软件包")
		}
		if files[h.Name], err = io.ReadAll(payload); err != nil {
			return nil, err
		}
	}
	if len(files) != 3 {
		return nil, errors.New("缺少官方软件包或签名索引")
	}
	keys, err := nginxPGPKeyring()
	if err != nil {
		return nil, err
	}
	if err = os.WriteFile(filepath.Join(dir, "keys.gpg"), keys, 0600); err != nil {
		return nil, err
	}
	plain, err := nginxVerifyRelease(ctx, dir, files["InRelease"])
	if err != nil {
		return nil, fmt.Errorf("Nginx 官方源签名验证失败，请检查 gpgv 或 sqv，或使用内置版：%w", err)
	}
	pkg := files["nginx.deb"]
	if !nginxDebMatches(string(plain), files["Packages"], pkg, codename, arch, version) {
		return nil, errors.New("Nginx 软件包与官方签名索引不一致，请刷新版本列表")
	}
	unpack := nginxPackageTool(ctx, dir, "dpkg-deb", "--fsys-tarfile", "-")
	unpack.Stdin = bytes.NewReader(pkg)
	return nginxArchiveCommand(unpack)
}

func nginxVerifyRelease(ctx context.Context, dir string, release []byte) ([]byte, error) {
	keyring := filepath.Join(dir, "keys.gpg")
	if _, err := exec.LookPath("gpgv"); err == nil {
		cmd := nginxPackageTool(ctx, dir, "gpgv", "--keyring", keyring, "--output", "-", "-")
		cmd.Stdin = bytes.NewReader(release)
		return cmd.Output()
	}
	// Debian 13 ships sqv instead of gpgv on minimal installations.
	input, output := filepath.Join(dir, "InRelease"), filepath.Join(dir, "verified")
	if err := os.WriteFile(input, release, 0600); err != nil {
		return nil, err
	}
	if err := nginxPackageTool(ctx, dir, "sqv", "--keyring", keyring, "--cleartext", "--output", output, input).Run(); err != nil {
		return nil, err
	}
	return os.ReadFile(output)
}

func nginxDebMatches(release string, index, pkg []byte, codename, arch, version string) bool {
	release = strings.ReplaceAll(release, "\r\n", "\n")
	if !strings.Contains(release, "\nCodename: "+codename+"\n") {
		return false
	}
	digest := nginxDigest(index)
	found := false
	for _, line := range strings.Split(release, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 3 && fields[0] == digest && fields[2] == "nginx/binary-"+arch+"/Packages" {
			found = true
			break
		}
	}
	if !found {
		return false
	}
	digest = nginxDigest(pkg)
	for _, record := range strings.Split(string(index), "\n\n") {
		fields := map[string]string{}
		for _, line := range strings.Split(record, "\n") {
			if key, value, ok := strings.Cut(line, ": "); ok {
				fields[key] = value
			}
		}
		if fields["Package"] == "nginx" && fields["Architecture"] == arch && strings.HasPrefix(fields["Version"], version+"-") && fields["SHA256"] == digest {
			return true
		}
	}
	return false
}

func nginxRPM(ctx context.Context, dir string, data []byte) ([]byte, error) {
	if err := os.WriteFile(filepath.Join(dir, "nginx.asc"), nginxPGP, 0600); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "nginx.rpm")
	if err := os.WriteFile(path, data, 0600); err != nil {
		return nil, err
	}
	db := filepath.Join(dir, "rpmdb")
	if err := nginxPackageTool(ctx, dir, "rpmkeys", "--dbpath", db, "--import", filepath.Join(dir, "nginx.asc")).Run(); err != nil {
		return nil, fmt.Errorf("无法创建独立验签库，请检查 rpmkeys：%w", err)
	}
	result, err := nginxPackageTool(ctx, dir, "rpmkeys", "--dbpath", db, "--checksig", "--verbose", path).CombinedOutput()
	if err != nil || !regexp.MustCompile(`(?im)signature[^\n]*:\s*OK\s*$`).Match(result) {
		return nil, errors.New("Nginx RPM 官方签名验证失败")
	}
	// With stdin as the source rpm2archive writes the tar.gz stream to stdout.
	unpack := nginxPackageTool(ctx, dir, "rpm2archive", "-")
	unpack.Stdin = bytes.NewReader(data)
	return nginxArchiveCommand(unpack)
}

func nginxArchiveCommand(cmd *exec.Cmd) ([]byte, error) {
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, fmt.Errorf("无法提取官方 Nginx，请检查解包工具或使用内置版：%w", err)
	}
	defer pipe.Close()
	data, err := io.ReadAll(io.LimitReader(pipe, 64<<20))
	pipe.Close()
	if err = errors.Join(err, cmd.Wait()); err != nil {
		return nil, fmt.Errorf("提取 Nginx 失败：%w", err)
	}
	return nginxFromArchive(data)
}

func nginxAlpine(ctx context.Context, dir string, data []byte) ([]byte, error) {
	if err := os.WriteFile(filepath.Join(dir, "nginx_signing.rsa.pub"), nginxAPK, 0600); err != nil {
		return nil, err
	}
	pkg := filepath.Join(dir, "nginx.apk")
	if err := os.WriteFile(pkg, data, 0600); err != nil {
		return nil, err
	}
	if err := nginxPackageTool(ctx, dir, "apk", "verify", "--keys-dir", dir, pkg).Run(); err != nil {
		return nil, fmt.Errorf("Nginx APK 官方签名验证失败：%w", err)
	}
	return nginxFromArchive(data)
}

func nginxFromArchive(data []byte) ([]byte, error) {
	var stream io.Reader = bytes.NewReader(data)
	if bytes.HasPrefix(data, []byte{0x1f, 0x8b}) {
		gz, err := gzip.NewReader(stream)
		if err != nil {
			return nil, err
		}
		defer gz.Close()
		stream = gz
	}
	tr := tar.NewReader(io.LimitReader(stream, 64<<20))
	for {
		entry, err := tr.Next()
		if err == io.EOF {
			return nil, errors.New("官方软件包中缺少 nginx 程序")
		}
		if err != nil {
			return nil, err
		}
		if strings.TrimPrefix(entry.Name, "./") == "usr/sbin/nginx" && entry.Typeflag == tar.TypeReg && entry.Size > 0 && entry.Size <= maxNginxBinary {
			return io.ReadAll(tr)
		}
	}
}
