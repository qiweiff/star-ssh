package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

var nginxReferenceToken = regexp.MustCompile(`#[^\r\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|(?:\$\{[^}\r\n]*\}|\\.|[^\s{};#"'\\])+`)

var nginxPathEscape = strings.NewReplacer(`\\`, `\`, `\"`, `"`, `\'`, `'`, `\t`, "\t", `\r`, "\r", `\n`, "\n")

// Caller holds the nginx config lock so a site save cannot add a reference while files are being deleted.
func checkNginxCertificateReferences(paths nginxPaths, removedDir string, removedFiles ...string) error {
	confDir := filepath.Dir(paths.conf)
	for i, path := range removedFiles {
		removedFiles[i] = nginxCertificateEntryPath(path)
	}
	if removedDir != "" {
		removedDir = nginxCertificateEntryPath(removedDir)
	}
	seen := make(map[string]bool)
	pending := []string{paths.conf}
	for len(pending) > 0 {
		file := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if seen[file] {
			continue
		}
		seen[file] = true
		content, err := os.ReadFile(file)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return fmt.Errorf("无法检查 Nginx 配置 %s：%w", file, err)
		}
		for _, directive := range nginxCertificatePathDirectives(string(content)) {
			path := directive.path
			if !filepath.IsAbs(path) {
				path = filepath.Join(confDir, path)
			}
			if directive.name == "include" {
				matches, err := filepath.Glob(path)
				if err != nil {
					return fmt.Errorf("无法检查 %s 中的 Nginx include %s：%w", file, path, err)
				}
				pending = append(pending, matches...)
				continue
			}
			entry := nginxCertificateEntryPath(path)
			target, _ := filepath.EvalSymlinks(path)
			if slices.Contains(removedFiles, entry) || slices.Contains(removedFiles, target) ||
				withinCertificateDir(path, removedDir) || withinCertificateDir(entry, removedDir) || withinCertificateDir(target, removedDir) {
				return fmt.Errorf("无法删除证书文件。Nginx 配置「%s」仍引用「%s」，请先更换该站点的证书或删除该站点", file, path)
			}
		}
	}
	return nil
}

type nginxPathDirective struct {
	name, path string
	start, end int
}

func nginxCertificatePathDirectives(config string) []nginxPathDirective {
	var result []nginxPathDirective
	var words []string
	var argumentStart, argumentEnd int
	for _, span := range nginxReferenceToken.FindAllStringIndex(config, -1) {
		token := config[span[0]:span[1]]
		switch token {
		case ";":
			if len(words) == 2 {
				switch words[0] {
				case "include", "ssl_certificate", "ssl_certificate_key", "ssl_client_certificate", "ssl_trusted_certificate",
					"proxy_ssl_certificate", "proxy_ssl_certificate_key", "proxy_ssl_trusted_certificate":
					path := words[1]
					if path[0] == '"' || path[0] == '\'' {
						path = path[1 : len(path)-1]
					}
					if path != "" {
						result = append(result, nginxPathDirective{words[0], nginxPathEscape.Replace(path), argumentStart, argumentEnd})
					}
				}
			}
			words = words[:0]
		case "{", "}":
			words = words[:0]
		default:
			if token[0] != '#' {
				if len(words) == 1 {
					argumentStart, argumentEnd = span[0], span[1]
				}
				words = append(words, token)
			}
		}
	}
	return result
}

// Resolve the containing directory, keeping the final entry because external delete unlinks symlinks.
func nginxCertificateEntryPath(path string) string {
	if dir, err := filepath.EvalSymlinks(filepath.Dir(path)); err == nil {
		return filepath.Join(dir, filepath.Base(path))
	}
	return filepath.Clean(path)
}

func withinCertificateDir(path, dir string) bool {
	return dir != "" && (path == dir || strings.HasPrefix(filepath.Clean(path), dir+string(filepath.Separator)))
}
