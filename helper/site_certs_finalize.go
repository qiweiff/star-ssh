package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"

	"golang.org/x/crypto/acme"
)

// The CA may accept a CSR even if the connection drops before the reply.
// Retain the exact key and order on the issuer until deployment commits.
// Neither the order URL nor the journal is supplied by another node.
type pendingFinalization struct {
	Order, Account, Directory, Method, KeyType string
	ACMEProfile, DNSProfile, ClusterID         string
	Hosts                                      []string
	Previous, Issued                           string
	PrivateKey                                 string
	CSR                                        []byte
}
type orderFinisher interface {
	WaitOrder(context.Context, string) (*acme.Order, error)
	FetchCert(context.Context, string, bool) ([][]byte, error)
	CreateOrderCert(context.Context, string, []byte, bool) ([][]byte, string, error)
}

func finalizationDir() string {
	return filepath.Join(remoteDataDir(), dataLayout.Persistent.ACME, "finalizing")
}
func finalizationPath(name string) string {
	return filepath.Join(finalizationDir(), sanitizeSiteCertsName(name)+".json")
}
func certificateDigest(s string) string {
	digest := sha256.Sum256([]byte(s))
	return hex.EncodeToString(digest[:])
}
func currentCertificateDigest(name string) (string, error) {
	cert, _, err := readRegularFile(filepath.Join(filepath.Dir(certRecordPath(name)), "server.crt"))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return certificateDigest(string(cert)), nil
}

func readFinalization(name string) (*pendingFinalization, error) {
	path := finalizationPath(name)
	data, mode, err := readRegularFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	var p pendingFinalization
	if err != nil || mode&0077 != 0 || json.Unmarshal(data, &p) != nil || p.Order == "" || len(p.CSR) == 0 || p.PrivateKey == "" {
		return nil, errors.New("上次签发记录不可用，已暂停重复申请")
	}
	return &p, nil
}

func loadFinalization(name string, expected pendingFinalization) (*pendingFinalization, error) {
	p, err := readFinalization(name)
	if err != nil || p == nil {
		return nil, err
	}
	// A crash after publishing the key, chain and record but before unlinking
	// this journal must not block the next renewal. Never infer a commit
	// from UpdatedAt, which also changes on edits to renewal preferences.
	if p.Issued != "" && p.Issued == expected.Previous {
		r, err := readCertRecord(name)
		key, _, keyErr := readRegularFile(filepath.Join(filepath.Dir(certRecordPath(name)), "server.key"))
		if err == nil && r.IssuedDigest == p.Issued && r.CertType == "public" && r.Name == name && slices.Equal(r.Hosts, p.Hosts) && keyErr == nil && string(key) == p.PrivateKey {
			if err := os.Remove(finalizationPath(name)); err != nil {
				return nil, errors.New("证书已部署，无法清理签发记录，请检查目录权限")
			}
			return nil, nil
		}
	}
	// A direct local issue-managed request may recover the original order
	// even after dissolution. Another cluster cannot adopt it.
	if p.Account != expected.Account || p.Directory != expected.Directory || p.KeyType != expected.KeyType || p.Method != expected.Method ||
		p.ACMEProfile != expected.ACMEProfile || p.DNSProfile != expected.DNSProfile || (expected.ClusterID != "" && p.ClusterID != expected.ClusterID) ||
		(p.Previous != expected.Previous && (p.Issued == "" || p.Issued != expected.Previous)) || !slices.Equal(p.Hosts, expected.Hosts) {
		return nil, errors.New("有待确认的签发结果，请先使用原账户、域名和密钥算法恢复订单")
	}
	return p, nil
}

func (p *pendingFinalization) save(path string) error {
	if err := privateProgramDirectory(filepath.Dir(path), true); err != nil {
		return err
	}
	data, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return writeAtomicFile(path, data, 0600)
}

func (p *pendingFinalization) finish(ctx context.Context, client orderFinisher, path string) (string, string, error) {
	writeACMEProgress("wait-order", "核对签发状态", "正在查询原 ACME 订单")
	order, err := client.WaitOrder(ctx, p.Order)
	if err != nil {
		var terminal *acme.OrderError
		if errors.As(err, &terminal) && terminal.Status == acme.StatusInvalid {
			_ = os.Remove(path)
		}
		return "", "", err
	}
	var chain [][]byte
	switch order.Status {
	case acme.StatusValid:
		if order.CertURL == "" || p.PrivateKey == "" {
			return "", "", errors.New("原订单已签发，缺少证书地址或原私钥，已暂停重复申请")
		}
		writeACMEProgress("finalize", "恢复已签发证书", "正在下载原订单证书")
		chain, err = client.FetchCert(ctx, order.CertURL, true)
	case acme.StatusReady:
		if p.PrivateKey == "" {
			p.PrivateKey, p.CSR, err = createCertificateCSR(p.Hosts, p.KeyType)
			if err != nil {
				return "", "", err
			}
			if err = p.save(path); err != nil {
				return "", "", err
			}
		}
		writeACMEProgress("finalize", "签发并下载证书", "提交原订单的证书签名请求")
		chain, _, err = client.CreateOrderCert(ctx, order.FinalizeURL, p.CSR, true)
	default:
		return "", "", errors.New("订单结果不确定，保留原订单等待重试")
	}
	if err != nil {
		return "", "", err
	}
	return pemEncodeChain(chain), p.PrivateKey, nil
}
