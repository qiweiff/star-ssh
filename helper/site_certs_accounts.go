package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/mail"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// Profiles live under the existing ACME directory on this server. Only the
// public fields are sent back to the desktop. Secrets are never CLI flags.
type certAccountInfo struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"`
	Name         string `json:"name"`
	Provider     string `json:"provider"`
	Email        string `json:"email,omitempty"`
	DirectoryURL string `json:"directoryUrl,omitempty"`
	Region       string `json:"region,omitempty"`
	Zone         string `json:"zone,omitempty"`
}
type certAccount struct {
	certAccountInfo
	AccessID string `json:"accessId,omitempty"`
	Secret   string `json:"secret,omitempty"`
	EABKID   string `json:"eabKid,omitempty"`
	EABHMAC  string `json:"eabHmac,omitempty"`
}

var certAccountID = regexp.MustCompile("^[0-9a-f]{32}$")

func certificateID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func readCertInput(out any) error {
	const maxInput = 64 << 10
	b, err := io.ReadAll(io.LimitReader(os.Stdin, maxInput+1))
	if err != nil || len(b) > maxInput || json.Unmarshal(b, out) != nil {
		return errors.New("证书请求格式或长度无效")
	}
	return nil
}

func certAccountDir() string {
	return filepath.Join(remoteDataDir(), dataLayout.Persistent.ACME, "profiles")
}
func readCertAccount(id string) (certAccount, error) {
	var a certAccount
	if !certAccountID.MatchString(id) {
		return a, errors.New("请选择有效的证书账户")
	}
	b, mode, err := readRegularFile(filepath.Join(certAccountDir(), id+".json"))
	if err != nil || mode&0077 != 0 || json.Unmarshal(b, &a) != nil || a.ID != id {
		return certAccount{}, errors.New("无法读取证书账户，请检查账户是否存在及文件权限")
	}
	return a, nil
}

func listCertAccounts() ([]certAccountInfo, error) {
	out := []certAccountInfo{}
	entries, err := os.ReadDir(certAccountDir())
	if errors.Is(err, os.ErrNotExist) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok {
			continue
		}
		a, err := readCertAccount(id)
		if err != nil {
			return nil, err
		}
		out = append(out, a.certAccountInfo)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (a *certAccount) validate() error {
	a.Name = strings.TrimSpace(a.Name)
	if a.Name == "" || len(a.Name) > 128 || strings.ContainsAny(a.Name, "\r\n") {
		return errors.New("请填写有效的账户名称")
	}
	switch a.Kind {
	case "acme":
		if a.Provider != "letsencrypt" && a.Provider != "zerossl" && a.Provider != "custom" {
			return errors.New("不支持的证书颁发机构")
		}
		addr, err := mail.ParseAddress(a.Email)
		if err != nil || addr.Address != a.Email {
			return errors.New("请填写有效的 ACME 联系邮箱")
		}
		if a.Provider == "custom" {
			u, err := url.Parse(a.DirectoryURL)
			if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.RawQuery != "" {
				return errors.New("请输入不含凭据和查询参数的 HTTPS ACME 目录地址")
			}
		} else {
			a.DirectoryURL = ""
		}
		if _, err := parseExternalAccountBinding(a.EABKID, a.EABHMAC); err != nil {
			return errors.New("请检查 EAB 的 KID 和 HMAC 是否完整，HMAC 需要使用 Base64URL 格式")
		}
		a.AccessID, a.Secret, a.Zone, a.Region = "", "", "", ""
	case "dns":
		switch a.Provider {
		case "cloudflare":
			a.AccessID = ""
			token, err := parseCloudflareToken([]byte(a.Secret))
			if err != nil {
				return err
			}
			a.Secret = token
		case "alidns", "esa", "tencentcloud", "huaweicloud":
			if strings.TrimSpace(a.AccessID) == "" {
				return errors.New("请填写访问密钥 ID")
			}
			if a.Provider == "esa" {
				if _, err := esaEndpoint(a.Region); err != nil {
					return err
				}
			}
		default:
			return errors.New("不支持的 DNS 服务商")
		}
		if strings.TrimSpace(a.Secret) == "" {
			return errors.New("请填写 DNS 密钥")
		}
		if a.Zone != "" {
			zones, err := normalizeCertificateDNSNames([]string{a.Zone}, 1)
			if err != nil || strings.Contains(a.Zone, "*") {
				return errors.New("请输入托管的 DNS 根域名")
			}
			a.Zone = zones[0]
		}
		if a.Region != "" && !originDNSLabel.MatchString(a.Region) {
			return errors.New("区域 ID 无效")
		}
		a.Email, a.DirectoryURL, a.EABKID, a.EABHMAC = "", "", "", ""
	default:
		return errors.New("账户类型无效")
	}
	return nil
}

func changeCertAccount(action string, a certAccount) ([]certAccountInfo, error) {
	lock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	if a.ID != "" {
		old, err := readCertAccount(a.ID)
		if err != nil {
			return nil, err
		}
		if action == "delete" {
			records, err := listCertRecords()
			if err != nil {
				return nil, err
			}
			for _, r := range records {
				if r.Settings != nil && (r.Settings.ACMEAccountID == a.ID || r.Settings.DNSAccountID == a.ID) {
					return nil, fmt.Errorf("证书「%s」仍在使用此账户", r.Name)
				}
			}
			if err := checkPendingAccountReferences(a.ID); err != nil {
				return nil, err
			}
			if old.Kind == "acme" {
				path := acmeAccountPath(acmeCA{ID: old.Provider, AccountID: a.ID}, false)
				if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
					return nil, err
				}
			}
			if err := os.Remove(filepath.Join(certAccountDir(), a.ID+".json")); err != nil {
				return nil, err
			}
			return listCertAccounts()
		}
		if old.Kind != a.Kind || old.Provider != a.Provider || old.DirectoryURL != a.DirectoryURL || old.Email != a.Email {
			return nil, errors.New("如需更换服务商、邮箱或目录地址，请新建账户")
		}
		if a.Secret == "" {
			a.Secret = old.Secret
		}
		if a.AccessID == "" {
			a.AccessID = old.AccessID
		}
		if a.EABKID == "" && a.EABHMAC == "" {
			a.EABKID, a.EABHMAC = old.EABKID, old.EABHMAC
		}
	} else {
		a.ID, err = certificateID()
		if err != nil {
			return nil, err
		}
	}
	if action != "save" {
		return nil, errors.New("账户操作无效")
	}
	if err := a.validate(); err != nil {
		return nil, err
	}
	accounts, err := listCertAccounts()
	if err != nil {
		return nil, err
	}
	for _, cur := range accounts {
		if cur.ID != a.ID && cur.Kind == a.Kind && strings.EqualFold(cur.Name, a.Name) {
			return nil, errors.New("同名账户已存在")
		}
	}
	if err := os.MkdirAll(certAccountDir(), 0700); err != nil {
		return nil, err
	}
	data, err := json.Marshal(a)
	if err != nil {
		return nil, err
	}
	if err := writeAtomicFile(filepath.Join(certAccountDir(), a.ID+".json"), data, 0600); err != nil {
		return nil, err
	}
	return listCertAccounts()
}

// Caller holds the certificate lock. Both grants and finalizations are
// persisted under that same lock before any certificate record may exist.
func checkPendingAccountReferences(id string) error {
	for _, dir := range []string{finalizationDir(), filepath.Join(remoteDataDir(), dataLayout.Persistent.Clusters)} {
		entries, err := os.ReadDir(dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			var refs struct{ ACMEProfile, DNSProfile string }
			data, _, err := readRegularFile(filepath.Join(dir, entry.Name()))
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil || json.Unmarshal(data, &refs) != nil {
				return errors.New("无法核对待签发订单或集群授权，请先检查配置文件")
			}
			if refs.ACMEProfile == id || refs.DNSProfile == id {
				return errors.New("待确认的签发订单或集群域名授权仍在使用此账户")
			}
		}
	}
	return nil
}
