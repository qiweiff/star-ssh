package main

import (
	"bytes"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// Only certificates selected from the managed store enter the service's
// private read-only mount. The desktop sees opaque references, never PEM keys.
const xrayTLSPath = "/run/star-ssh-xray/app/starssh-tls-"

type xrayBundle struct {
	dir   string
	files map[string][]byte
}

// An external record may name the very same files as a managed certificate.
// Resolve parent aliases only: unlinking a final symlink leaves its target intact.
func checkXrayExternalCertificateFiles(paths ...string) error {
	for _, path := range paths {
		entry := nginxCertificateEntryPath(path)
		name := filepath.Base(entry)
		if managedXrayTLSFile(name) {
			active := filepath.Join(remoteDataDir(), dataLayout.Persistent.Apps, "xray", "active", name)
			if entry == nginxCertificateEntryPath(active) {
				return errors.New("无法删除 Xray-core 正在使用的证书文件")
			}
		}
		switch name {
		case "server.crt", "server.key", "record.json":
			record := certRecordPath(filepath.Base(filepath.Dir(entry)))
			if filepath.Dir(nginxCertificateEntryPath(record)) == filepath.Dir(entry) {
				if err := checkXrayCertificateReferences(filepath.Dir(record)); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// Called with the certificate lock held. Uninstall intentionally retains the
// config, but it must no longer pin certificates after the release is gone.
func checkXrayCertificateReferences(certDir string) error {
	base := filepath.Join(remoteDataDir(), dataLayout.Persistent.Apps)
	dir := filepath.Join(base, "xray")
	for _, path := range []string{base, dir} {
		if err := privateProgramDirectory(path, false); errors.Is(err, os.ErrNotExist) {
			return nil
		} else if err != nil {
			return err
		}
	}
	release, err := os.Readlink(filepath.Join(dir, "active"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || !storeRelease.MatchString(release) {
		return errors.New("无法核对 Xray 安装记录")
	}
	active := filepath.Join(dir, release)
	if err = privateProgramDirectory(active, false); err != nil {
		return err
	}
	used := errors.New("Xray-core 正在使用此证书。请在应用商店更换或移除入站证书并应用配置后再试")
	entries, err := os.ReadDir(active)
	if err != nil {
		return err
	}
	for _, file := range entries {
		if managedXrayTLSFile(file.Name()) {
			id := strings.TrimSuffix(strings.TrimPrefix(file.Name(), "starssh-tls-"), filepath.Ext(file.Name()))
			name, e := base64.RawURLEncoding.DecodeString(id)
			if e == nil && filepath.Dir(certRecordPath(string(name))) == certDir {
				return used
			}
		}
	}
	data, _, err := readRegularFile(filepath.Join(dir, "config.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	refs, err := xrayTLSReferences(data)
	if err != nil {
		return err
	}
	for _, name := range refs {
		if filepath.Dir(certRecordPath(name)) == certDir {
			return used
		}
	}
	return nil
}

func xrayTLSReferences(data []byte) (map[string]string, error) {
	var conf struct {
		Inbounds []struct {
			StreamSettings struct {
				TLSSettings struct {
					Certificates []struct{ CertificateFile, KeyFile string }
				}
			}
		}
	}
	if !bytes.Contains(data, []byte("starssh-tls-")) {
		return nil, nil
	}
	if err := json.Unmarshal(data, &conf); err != nil {
		return nil, errors.New("无法读取 TLS 证书引用")
	}
	refs := map[string]string{}
	for _, in := range conf.Inbounds {
		for _, ref := range in.StreamSettings.TLSSettings.Certificates {
			if !strings.HasPrefix(ref.CertificateFile, xrayTLSPath) && !strings.HasPrefix(ref.KeyFile, xrayTLSPath) {
				continue
			}
			id := strings.TrimSuffix(strings.TrimPrefix(ref.CertificateFile, xrayTLSPath), ".crt")
			name, err := base64.RawURLEncoding.DecodeString(id)
			invalid := errors.New("请选择「证书/网站」中有效的托管证书")
			if err != nil || len(id) > 210 || len(id) == 0 || base64.RawURLEncoding.EncodeToString(name) != id || ref.CertificateFile != xrayTLSPath+id+".crt" || ref.KeyFile != xrayTLSPath+id+".key" {
				return nil, invalid
			}
			refs[id] = string(name)
		}
	}
	return refs, nil
}

func xrayTLSFiles(data []byte) (map[string][]byte, error) {
	refs, err := xrayTLSReferences(data)
	if err != nil || len(refs) == 0 {
		return nil, err
	}
	files := map[string][]byte{}
	invalid := errors.New("请选择「证书/网站」中有效的托管证书")
	for id, name := range refs {
		if _, err = managedDataDirectory(remoteDataDir(), dataLayout.Persistent.Certs, false); err != nil {
			return nil, invalid
		}
		record := certRecordPath(name)
		dir := filepath.Dir(record)
		if err = privateProgramDirectory(dir, false); err != nil {
			return nil, invalid
		}
		meta, _, err := readRegularFile(record)
		var r CertRecord
		if err != nil || json.Unmarshal(meta, &r) != nil || r.Name != name || !validCertType(r.CertType) || r.CertType == "external" {
			return nil, invalid
		}
		// Never resolve a path supplied by the webview or by record.json.
		crt, _, e1 := readRegularFile(filepath.Join(dir, "server.crt"))
		key, _, e2 := readRegularFile(filepath.Join(dir, "server.key"))
		if e1 != nil || e2 != nil {
			return nil, invalid
		}
		if _, err = tls.X509KeyPair(crt, key); err != nil {
			return nil, errors.New("托管证书与私钥不匹配")
		}
		files["starssh-tls-"+id+".crt"] = crt
		files["starssh-tls-"+id+".key"] = key
	}
	return files, nil
}

func prepareXrayTLS(bin, config string) (*xrayBundle, error) {
	if config == "" {
		return nil, nil
	}
	data, _, err := readRegularFile(config)
	if err != nil {
		return nil, err
	}
	files, err := xrayTLSFiles(data)
	if err != nil || len(files) == 0 {
		return nil, err
	}
	dir, err := os.MkdirTemp(filepath.Dir(bin), ".tls-test-")
	if err != nil {
		return nil, err
	}
	ok := false
	defer func() {
		if !ok {
			os.RemoveAll(dir)
		}
	}()
	for _, asset := range []string{"xray", "geoip.dat", "geosite.dat"} {
		if err = os.Link(filepath.Join(bin, asset), filepath.Join(dir, asset)); err != nil {
			return nil, err
		}
	}
	b := &xrayBundle{dir, files}
	if err = writeXrayTLS(dir, files); err != nil {
		return nil, err
	}
	test := bytes.ReplaceAll(data, []byte(xrayTLSPath), []byte("/run/star-ssh-xray-check/app/starssh-tls-"))
	if err = writeAtomicFile(filepath.Join(dir, "test.json"), test, 0644); err != nil {
		return nil, err
	}
	// Parent is 0700, test service receives a private read-only bind mount.
	if err = os.Chmod(dir, 0755); err != nil {
		return nil, err
	}
	ok = true
	return b, nil
}

func writeXrayTLS(dir string, files map[string][]byte) error {
	for file, data := range files {
		if err := writeAtomicFile(filepath.Join(dir, file), data, 0644); err != nil {
			return err
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if managedXrayTLSFile(name) && files[name] == nil {
			if err = os.Remove(filepath.Join(dir, name)); err != nil {
				return err
			}
		}
	}
	return nil
}

func managedXrayTLSFile(name string) bool {
	return strings.HasPrefix(name, "starssh-tls-") && (strings.HasSuffix(name, ".crt") || strings.HasSuffix(name, ".key"))
}

// Keep the exact previously deployed pair for rollback, even if the certificate
// has since been renewed or removed from the certificate store.
func replaceXrayTLS(dir string, files map[string][]byte) (func() error, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	previous := map[string][]byte{}
	for _, entry := range entries {
		name := entry.Name()
		if managedXrayTLSFile(name) {
			data, _, e := readRegularFile(filepath.Join(dir, name))
			if e != nil {
				return nil, e
			}
			previous[name] = data
		}
	}
	restore := func() error { return writeXrayTLS(dir, previous) }
	if err = writeXrayTLS(dir, files); err != nil {
		return nil, errors.Join(err, restore())
	}
	return restore, nil
}
