package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"os"
	"path/filepath"
)

// Only two fixed filenames can be published. Never unpack paths, links,
// examples or replacement configuration from the archive.
func extractFrp(data []byte, dir, version, arch string) error {
	invalid := errors.New("frp 压缩包内容异常或与服务器架构不匹配")
	machine := map[string]byte{"amd64": 62, "arm64": 183}[arch]
	gz, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil || machine == 0 {
		return invalid
	}
	defer gz.Close()
	limit := &io.LimitedReader{R: gz, N: 3 * maxStoreFile}
	archive := tar.NewReader(limit)
	prefix := "frp_" + version + "_linux_" + arch + "/"
	found := map[string]bool{}
	for i := 0; ; i++ {
		header, e := archive.Next()
		if errors.Is(e, io.EOF) {
			break
		}
		if e != nil || i >= 32 {
			return invalid
		}
		if header.Typeflag == tar.TypeDir && header.Name == prefix {
			continue
		}
		if header.Typeflag != tar.TypeReg || header.Size <= 0 || header.Size > maxStoreFile || found[header.Name] {
			return invalid
		}
		found[header.Name] = true
		switch header.Name {
		case prefix + "LICENSE", prefix + "frpc.toml", prefix + "frps.toml":
			continue
		case prefix + "frps", prefix + "frpc":
		default:
			return invalid
		}
		var h [64]byte
		if _, e = io.ReadFull(archive, h[:]); e != nil || !bytes.HasPrefix(h[:], []byte("\x7fELF\x02\x01")) ||
			(h[16] != 2 && h[16] != 3) || h[17] != 0 || h[18] != machine || h[19] != 0 || bytes.Equal(h[24:32], make([]byte, 8)) {
			return invalid
		}
		path := filepath.Join(dir, filepath.Base(header.Name))
		f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0755)
		if e != nil {
			return e
		}
		n, e := io.Copy(f, io.MultiReader(bytes.NewReader(h[:]), archive))
		if errors.Join(e, f.Close()) != nil || n != header.Size {
			return invalid
		}
		if e = os.Chmod(path, 0755); e != nil {
			return e
		}
	}
	if _, err = io.Copy(io.Discard, limit); err != nil || limit.N == 0 || !found[prefix+"frpc"] || !found[prefix+"frps"] {
		return invalid
	}
	return os.Chmod(dir, 0755)
}
