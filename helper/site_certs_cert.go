package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type CertCsrResult struct {
	CertDir string   `json:"certDir"`
	KeyPath string   `json:"keyPath"`
	CsrPath string   `json:"csrPath"`
	CsrPem  string   `json:"csrPem"`
	Hosts   []string `json:"hosts"`
}

type CertFileStatus struct {
	Exists       bool    `json:"exists"`
	Path         string  `json:"path"`
	Size         int64   `json:"size,omitempty"`
	ModifiedAt   *string `json:"modifiedAt,omitempty"`
	SHA256       *string `json:"sha256,omitempty"`
	NotBefore    *string `json:"notBefore,omitempty"`
	NotAfter     *string `json:"notAfter,omitempty"`
	ErrorMessage *string `json:"errorMessage,omitempty"`
}

type CertStatusResult struct {
	CertDir string                    `json:"certDir"`
	OK      bool                      `json:"ok"`
	Files   map[string]CertFileStatus `json:"files"`
}

type CertRecord struct {
	ID                 string               `json:"id"`
	Name               string               `json:"name"`
	Hosts              []string             `json:"hosts"`
	CertDir            string               `json:"certDir"`
	KeyPath            string               `json:"keyPath"`
	CertPath           string               `json:"certPath"`
	CaCertPath         string               `json:"caCertPath"`
	CertType           string               `json:"certType"`
	ClusterSource      string               `json:"clusterSource,omitempty"`
	IssuedDigest       string               `json:"issuedDigest,omitempty"`
	ExpiresAt          *uint64              `json:"expiresAt,omitempty"`
	IssuedAt           uint64               `json:"issuedAt"`
	UpdatedAt          uint64               `json:"updatedAt"`
	AutoRenewEnabled   bool                 `json:"autoRenewEnabled,omitempty"`
	RenewBeforeDays    uint16               `json:"renewBeforeDays,omitempty"`
	RenewalHTTPPort    uint16               `json:"renewalHttpPort,omitempty"`
	ACMEStaging        bool                 `json:"acmeStaging,omitempty"`
	ACMECA             string               `json:"acmeCa,omitempty"`
	ACMEEmail          string               `json:"acmeEmail,omitempty"`
	CloudflareDNS      bool                 `json:"cloudflareDns,omitempty"`
	Settings           *certificateSettings `json:"settings,omitempty"`
	DeployError        string               `json:"deployError,omitempty"`
	LastRenewAttemptAt *uint64              `json:"lastRenewAttemptAt,omitempty"`
	LastRenewError     string               `json:"lastRenewError,omitempty"`
}

type CertListResult struct {
	Records []CertRecord `json:"records"`
}

func handleSiteCertsCert(args []string) {
	if len(args) == 0 {
		fail(2, "usage: star-ssh-helper site-certs cert <accounts|issue-managed|csr-gen|status|delete|list|record-save|external-save|external-delete|record-delete|issue-public|issue-dns|issue-origin|cloudflare-token-verify|renew|renew-due|auto-renew-save|auto-renew-install|challenge-config|challenge-set|challenge-clear>")
	}

	switch args[0] {
	case "accounts":
		var account certAccount
		action := flagValue(args[1:], "--action")
		if action == "list" {
			result, err := listCertAccounts()
			writeSiteCertsResult(result, err)
			return
		}
		if err := readCertInput(&account); err != nil {
			fail(2, err.Error())
		}
		result, err := changeCertAccount(action, account)
		writeSiteCertsResult(result, err)
	case "issue-managed":
		var req managedCertRequest
		if err := readCertInput(&req); err != nil {
			fail(2, err.Error())
		}
		result, err := issueManagedCertificate(req)
		if err == nil && result.Manual == nil {
			notifyClusterCert(req.Name)
		}
		writeSiteCertsResult(result, err)
	case "list":
		records, err := listCertRecords()
		if err == nil {
			// A failed background repair must not hide the certificate list.
			_ = reconcilePublicCertChallengeConfigs(records)
		}
		writeSiteCertsResult(CertListResult{Records: records}, err)
	case "record-save":
		record, err := certRecordFromFlags(args[1:])
		if err == nil {
			err = replaceCertRecord(record)
		}
		if err == nil {
			notifyClusterCert(record.Name)
		}
		writeSiteCertsResult(record, err)
	case "external-save":
		record, err := externalCertRecordFromFlags(args[1:])
		if err == nil {
			err = replaceCertRecord(record)
		}
		writeSiteCertsResult(record, err)
	case "external-delete":
		name := flagValue(args[1:], "--name")
		if name == "" {
			fail(2, "missing --name")
		}
		result, err := deleteExternalCert(name, flagValue(args[1:], "--cert-path"), flagValue(args[1:], "--key-path"))
		writeSiteCertsResult(result, err)
	case "record-delete":
		name := flagValue(args[1:], "--name")
		if name == "" {
			fail(2, "missing --name")
		}
		err := deleteCertRecord(name)
		writeSiteCertsResult(map[string]any{"ok": err == nil}, err)
	case "issue-public":
		writeACMEProgress("lock", "启动申请进程", "远端 helper 已开始执行 issue-public")
		result, err := issuePublicCertificateFromFlags(args[1:])
		if err == nil {
			notifyClusterCert(flagValue(args[1:], "--name"))
		}
		writeSiteCertsResult(result, err)
	case "issue-origin":
		result, err := issueOriginCertificateFromFlags(args[1:])
		if err == nil {
			notifyClusterCert(flagValue(args[1:], "--name"))
		}
		writeSiteCertsResult(result, err)
	case "issue-dns":
		result, err := issueCloudflareDNSCertificateFromFlags(args[1:])
		if err == nil {
			notifyClusterCert(flagValue(args[1:], "--name"))
		}
		writeSiteCertsResult(result, err)
	case "cloudflare-token-verify":
		err := verifyCloudflareTokenFromFlags(args[1:])
		writeSiteCertsResult(map[string]bool{"ok": err == nil}, err)
	case "renew":
		name := flagValue(args[1:], "--name")
		if name == "" {
			fail(2, "missing --name")
		}
		result, err := renewPublicCertificate(name, flagBool(args[1:], "--force"))
		if err == nil {
			notifyClusterCert(name)
		}
		writeSiteCertsResult(result, err)
	case "renew-due":
		if len(args) == 2 && args[1] == "--scheduled" {
			log, err := openRenewalLog()
			if err == nil {
				defer log.Close()
				os.Stdout = log
				os.Stderr = log
			}
		}
		result, err := renewDuePublicCertificates()
		if syncErr := reconcileClusters(); syncErr != nil {
			err = errors.Join(err, syncErr)
		}
		writeSiteCertsResult(result, err)
	case "auto-renew-save":
		result, err := saveAutoRenewConfig(args[1:])
		if err == nil {
			notifyClusterCert(result.Name)
		}
		writeSiteCertsResult(result, err)
	case "auto-renew-install":
		err := installAutoRenewTask()
		writeSiteCertsResult(map[string]any{"ok": err == nil}, err)
	case "csr-gen":
		name := flagValue(args[1:], "--name")
		hostsValue := flagValue(args[1:], "--hosts")
		if name == "" {
			fail(2, "missing --name")
		}
		hosts := splitCSV(hostsValue)
		if len(hosts) == 0 {
			fail(2, "missing --hosts")
		}
		result, err := generateServerCSR(name, hosts)
		writeSiteCertsResult(result, err)
	case "status":
		certDir := flagValue(args[1:], "--cert-dir")
		certPath := flagValue(args[1:], "--cert-path")
		keyPath := flagValue(args[1:], "--key-path")
		if certPath != "" || keyPath != "" {
			if certPath == "" || keyPath == "" {
				fail(2, "both --cert-path and --key-path are required")
			}
			writeSiteCertsResult(certStatusPaths(certPath, keyPath), nil)
			return
		}
		if certDir == "" {
			fail(2, "missing --cert-dir")
		}
		result := certStatus(certDir)
		writeSiteCertsResult(result, nil)
	case "delete":
		certDir := flagValue(args[1:], "--cert-dir")
		if certDir == "" {
			fail(2, "missing --cert-dir")
		}
		result, err := deleteCertDir(certDir)
		writeSiteCertsResult(result, err)
	case "challenge-config":
		name := flagValue(args[1:], "--name")
		domains := splitCSV(flagValue(args[1:], "--domains"))
		httpPortValue := flagValue(args[1:], "--http-port")
		if name == "" || len(domains) == 0 || httpPortValue == "" {
			fail(2, "missing --name, --domains or --http-port")
		}
		httpPort, err := strconv.ParseUint(httpPortValue, 10, 16)
		if err != nil || httpPort == 0 {
			fail(2, "invalid http port: "+httpPortValue)
		}
		result, err := writeAcmeChallengeConfig(name, domains, uint16(httpPort), false)
		writeSiteCertsResult(result, err)
	case "challenge-set":
		name := flagValue(args[1:], "--name")
		token := flagValue(args[1:], "--token")
		contentValue := flagValue(args[1:], "--content")
		contentBase64 := flagValue(args[1:], "--content-base64")
		if name == "" || token == "" {
			fail(2, "missing --name or --token")
		}
		result, err := writeAcmeChallenge(name, token, firstNonEmpty(contentValue, contentBase64), contentBase64 != "")
		writeSiteCertsResult(result, err)
	case "challenge-clear":
		name := flagValue(args[1:], "--name")
		token := flagValue(args[1:], "--token")
		if name == "" {
			fail(2, "missing --name")
		}
		result, err := clearAcmeChallenge(name, token)
		writeSiteCertsResult(result, err)
	default:
		fail(2, "unknown site-certs cert command: "+args[0])
	}
}

type AcmeChallengeResult struct {
	Name   string `json:"name"`
	Token  string `json:"token,omitempty"`
	Path   string `json:"path"`
	Exists bool   `json:"exists"`
}

type AcmeChallengeConfigResult struct {
	Name       string   `json:"name"`
	Domains    []string `json:"domains"`
	HTTPPort   uint16   `json:"httpPort"`
	ConfigPath string   `json:"configPath"`
	AttachedTo string   `json:"attachedTo,omitempty"`
}

func generateServerCSR(name string, hosts []string) (CertCsrResult, error) {
	certDir := filepath.Join(remoteDataDir(), dataLayout.Persistent.Certs, sanitizeSiteCertsName(name))
	if err := os.MkdirAll(certDir, 0o700); err != nil {
		return CertCsrResult{}, err
	}

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return CertCsrResult{}, fmt.Errorf("generate server key: %w", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return CertCsrResult{}, fmt.Errorf("marshal server key: %w", err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	keyPath := filepath.Join(certDir, "server.key")
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return CertCsrResult{}, fmt.Errorf("write server key: %w", err)
	}

	dnsNames := []string{}
	ipAddresses := []net.IP{}
	for _, host := range hosts {
		if ip := net.ParseIP(host); ip != nil {
			ipAddresses = append(ipAddresses, ip)
			continue
		}
		dnsNames = append(dnsNames, host)
	}
	request := &x509.CertificateRequest{
		Subject: pkix.Name{
			CommonName: hosts[0],
		},
		DNSNames:    dnsNames,
		IPAddresses: ipAddresses,
	}
	csrDER, err := x509.CreateCertificateRequest(rand.Reader, request, key)
	if err != nil {
		return CertCsrResult{}, fmt.Errorf("create csr: %w", err)
	}
	csrPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: csrDER})
	csrPath := filepath.Join(certDir, "server.csr")
	if err := os.WriteFile(csrPath, csrPEM, 0o600); err != nil {
		return CertCsrResult{}, fmt.Errorf("write csr: %w", err)
	}

	return CertCsrResult{
		CertDir: certDir,
		KeyPath: keyPath,
		CsrPath: csrPath,
		CsrPem:  string(csrPEM),
		Hosts:   hosts,
	}, nil
}

func certStatus(certDir string) CertStatusResult {
	files := map[string]CertFileStatus{
		"serverKey":  fileStatus(filepath.Join(certDir, "server.key")),
		"serverCsr":  fileStatus(filepath.Join(certDir, "server.csr")),
		"serverCert": fileStatus(filepath.Join(certDir, "server.crt")),
		"caCert":     fileStatus(filepath.Join(certDir, "ca.crt")),
	}
	ok := files["serverKey"].Exists && files["serverCert"].Exists && files["caCert"].Exists
	return CertStatusResult{CertDir: certDir, OK: ok, Files: files}
}

func certStatusPaths(certPath string, keyPath string) CertStatusResult {
	files := map[string]CertFileStatus{
		"serverKey":  fileStatus(keyPath),
		"serverCert": fileStatus(certPath),
	}
	ok := files["serverKey"].Exists && files["serverCert"].Exists
	return CertStatusResult{CertDir: filepath.Dir(certPath), OK: ok, Files: files}
}

func deleteCertDir(certDir string) (CertStatusResult, error) {
	cleanCertDir, err := cleanManagedCertDir(certDir)
	if err != nil {
		return certStatus(certDir), err
	}
	lock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return certStatus(certDir), err
	}
	defer lock.Close()
	if err := checkClusterSourceReferences(filepath.Base(cleanCertDir)); err != nil {
		return certStatus(cleanCertDir), err
	}
	paths := mustNginxPaths()
	nginxLock, err := lockNginxConfig(paths)
	if err != nil {
		return certStatus(cleanCertDir), err
	}
	defer nginxLock.Close()
	if err := checkNginxCertificateReferences(paths, cleanCertDir); err != nil {
		return certStatus(cleanCertDir), err
	}
	if err := checkXrayCertificateReferences(cleanCertDir); err != nil {
		return certStatus(cleanCertDir), err
	}
	if err := os.RemoveAll(cleanCertDir); err != nil {
		return certStatus(cleanCertDir), err
	}
	return certStatus(cleanCertDir), nil
}

func certRecordFromFlags(args []string) (CertRecord, error) {
	name := sanitizeSiteCertsName(flagValue(args, "--name"))
	if name == "" {
		return CertRecord{}, fmt.Errorf("missing --name")
	}
	hosts := splitCSV(flagValue(args, "--hosts"))
	if len(hosts) == 0 {
		return CertRecord{}, fmt.Errorf("missing --hosts")
	}
	certType := flagValue(args, "--cert-type")
	if !validCertType(certType) || certType == "cluster" {
		return CertRecord{}, fmt.Errorf("invalid certificate type %q", certType)
	}
	issuedAt, err := parseUintFlag(args, "--issued-at")
	if err != nil {
		return CertRecord{}, err
	}
	updatedAt, err := parseUintFlag(args, "--updated-at")
	if err != nil {
		return CertRecord{}, err
	}
	expiresAt, err := parseOptionalUintFlag(args, "--expires-at")
	if err != nil {
		return CertRecord{}, err
	}
	renewBeforeDays, err := parseUint16Flag(args, "--renew-before-days")
	if err != nil {
		return CertRecord{}, err
	}
	renewalHTTPPort, err := parseUint16Flag(args, "--renewal-http-port")
	if err != nil {
		return CertRecord{}, err
	}
	if existing, err := readCertRecord(name); err == nil && issuedAt == 0 {
		issuedAt = existing.IssuedAt
		if renewBeforeDays == 0 {
			renewBeforeDays = existing.RenewBeforeDays
		}
		if renewalHTTPPort == 0 {
			renewalHTTPPort = existing.RenewalHTTPPort
		}
	}
	now := uint64(time.Now().Unix())
	if issuedAt == 0 {
		issuedAt = now
	}
	if updatedAt == 0 {
		updatedAt = now
	}
	certDir := filepath.Join(remoteDataDir(), dataLayout.Persistent.Certs, name)
	return CertRecord{
		ID:               name,
		Name:             name,
		Hosts:            hosts,
		CertDir:          certDir,
		KeyPath:          filepath.Join(certDir, "server.key"),
		CertPath:         filepath.Join(certDir, "server.crt"),
		CaCertPath:       filepath.Join(certDir, "ca.crt"),
		CertType:         certType,
		ExpiresAt:        expiresAt,
		IssuedAt:         issuedAt,
		UpdatedAt:        updatedAt,
		AutoRenewEnabled: flagBool(args, "--auto-renew"),
		RenewBeforeDays:  renewBeforeDays,
		RenewalHTTPPort:  renewalHTTPPort,
		ACMEStaging:      flagBool(args, "--staging"),
	}, nil
}

func externalCertRecordFromFlags(args []string) (CertRecord, error) {
	name := sanitizeSiteCertsName(flagValue(args, "--name"))
	if name == "" {
		return CertRecord{}, fmt.Errorf("missing --name")
	}
	certPath := strings.TrimSpace(flagValue(args, "--cert-path"))
	keyPath := strings.TrimSpace(flagValue(args, "--key-path"))
	if certPath == "" || keyPath == "" {
		return CertRecord{}, fmt.Errorf("both certificate and private key paths are required")
	}
	if !filepath.IsAbs(certPath) || !filepath.IsAbs(keyPath) {
		return CertRecord{}, fmt.Errorf("certificate and private key paths must be absolute")
	}
	status := certStatusPaths(certPath, keyPath)
	if !status.OK {
		return CertRecord{}, missingCertPathError(status, certPath, keyPath)
	}
	certificate, err := parseCertificatePath(certPath)
	if err != nil {
		return CertRecord{}, fmt.Errorf("parse certificate file: %w", err)
	}
	hosts := append([]string{}, certificate.DNSNames...)
	for _, address := range certificate.IPAddresses {
		hosts = append(hosts, address.String())
	}
	if len(hosts) == 0 && strings.TrimSpace(certificate.Subject.CommonName) != "" {
		hosts = append(hosts, strings.TrimSpace(certificate.Subject.CommonName))
	}
	now := uint64(time.Now().Unix())
	expiresAt := uint64(certificate.NotAfter.Unix())
	return CertRecord{
		ID:        name,
		Name:      name,
		Hosts:     hosts,
		CertDir:   filepath.Dir(certPath),
		KeyPath:   keyPath,
		CertPath:  certPath,
		CertType:  "external",
		ExpiresAt: &expiresAt,
		IssuedAt:  now,
		UpdatedAt: now,
	}, nil
}

func missingCertPathError(status CertStatusResult, certPath string, keyPath string) error {
	var parts []string
	if message := certFileProblem("certificate", certPath, status.Files["serverCert"]); message != "" {
		parts = append(parts, message)
	}
	if message := certFileProblem("private key", keyPath, status.Files["serverKey"]); message != "" {
		parts = append(parts, message)
	}
	if len(parts) == 0 {
		return fmt.Errorf("certificate or private key file does not exist")
	}
	return fmt.Errorf("%s", strings.Join(parts, "; "))
}

func certFileProblem(label string, path string, status CertFileStatus) string {
	if status.Exists {
		return ""
	}
	if status.ErrorMessage != nil && strings.TrimSpace(*status.ErrorMessage) != "" {
		return fmt.Sprintf("%s %s: %s", label, path, strings.TrimSpace(*status.ErrorMessage))
	}
	if strings.TrimSpace(path) == "" {
		return fmt.Sprintf("%s file does not exist", label)
	}
	return fmt.Sprintf("%s file does not exist: %s", label, path)
}

func certRecordPath(name string) string {
	return filepath.Join(remoteDataDir(), dataLayout.Persistent.Certs, sanitizeSiteCertsName(name), "record.json")
}

func validCertType(kind string) bool {
	switch kind {
	case "selfSigned", "public", cloudflareOriginCertType, "external", "cluster":
		return true
	default:
		return false
	}
}

func readCertRecord(name string) (CertRecord, error) {
	data, err := os.ReadFile(certRecordPath(name))
	if err != nil {
		return CertRecord{}, err
	}
	var record CertRecord
	if err := json.Unmarshal(data, &record); err != nil {
		return CertRecord{}, err
	}
	if !validCertType(record.CertType) {
		return CertRecord{}, fmt.Errorf("invalid certificate type %q", record.CertType)
	}
	return record, nil
}

func writeCertRecord(record CertRecord) error {
	dir := filepath.Dir(certRecordPath(record.Name))
	if cloudflareCredentialFile(record) == "" {
		for _, filename := range []string{cloudflareTokenFile, cloudflareDNSTokenFile} {
			if _, err := os.Lstat(filepath.Join(dir, filename)); err == nil {
				emptyToken := ""
				return publishCertificateFiles(dir, record, &emptyToken, nil, nil)
			} else if !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(certRecordPath(record.Name), data, 0o600)
}

func replaceCertRecord(record CertRecord) error {
	lock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return err
	}
	defer lock.Close()
	if record.CertType == "external" {
		if err := checkClusterSourceReferences(record.Name); err != nil {
			return err
		}
		if err := checkXrayCertificateReferences(filepath.Dir(certRecordPath(record.Name))); err != nil {
			return err
		}
	}
	return writeCertRecord(record)
}

func deleteCertRecord(name string) error {
	lock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return err
	}
	defer lock.Close()
	if r, err := readCertRecord(name); err == nil && r.CertType == "cluster" {
		return errors.New("请先停止分发，再同时删除集群副本的文件和记录")
	}
	if err := checkClusterSourceReferences(sanitizeSiteCertsName(name)); err != nil {
		return err
	}
	if err := checkXrayCertificateReferences(filepath.Dir(certRecordPath(name))); err != nil {
		return err
	}
	return deleteCertRecordLocked(name)
}

func deleteCertRecordLocked(name string) error {
	for _, filename := range []string{cloudflareTokenFile, cloudflareDNSTokenFile} {
		if err := os.Remove(filepath.Join(filepath.Dir(certRecordPath(name)), filename)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if err := os.Remove(certRecordPath(name)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func deleteExternalCert(name, certPath, keyPath string) (CertStatusResult, error) {
	lock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return CertStatusResult{}, err
	}
	defer lock.Close()
	record, err := readCertRecord(name)
	if err != nil {
		return CertStatusResult{}, err
	}
	if record.CertType != "external" {
		return CertStatusResult{}, errors.New("该记录不是外部证书")
	}
	if record.CertPath != certPath || record.KeyPath != keyPath {
		return CertStatusResult{}, errors.New("证书文件路径已变化，请刷新证书列表后重试")
	}
	paths := mustNginxPaths()
	nginxLock, err := lockNginxConfig(paths)
	if err != nil {
		return CertStatusResult{}, err
	}
	defer nginxLock.Close()
	if err := checkNginxCertificateReferences(paths, "", certPath, keyPath); err != nil {
		return CertStatusResult{}, err
	}
	if err := checkXrayExternalCertificateFiles(certPath, keyPath); err != nil {
		return CertStatusResult{}, err
	}
	if err := unlinkExternalCertificateFiles(certPath, keyPath); err != nil {
		return CertStatusResult{}, err
	}
	return certStatusPaths(certPath, keyPath), deleteCertRecordLocked(name)
}

func unlinkExternalCertificateFiles(paths ...string) error {
	for _, path := range paths {
		if !filepath.IsAbs(path) {
			return fmt.Errorf("证书文件路径不是绝对路径：%s", path)
		}
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() && info.Mode()&os.ModeSymlink == 0 {
			return fmt.Errorf("无法作为证书文件删除：%s", path)
		}
	}
	for _, path := range paths {
		if err := syscall.Unlink(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("删除证书文件 %s：%w", path, err)
		}
	}
	return nil
}

func listCertRecords() ([]CertRecord, error) {
	root := filepath.Join(remoteDataDir(), dataLayout.Persistent.Certs)
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return []CertRecord{}, nil
	}
	if err != nil {
		return nil, err
	}
	records := make([]CertRecord, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		record, err := readCertRecord(entry.Name())
		if err != nil {
			continue
		}
		records = append(records, record)
	}
	sort.Slice(records, func(i, j int) bool {
		return records[i].UpdatedAt > records[j].UpdatedAt
	})
	return records, nil
}

func parseUintFlag(args []string, name string) (uint64, error) {
	value := flagValue(args, name)
	if value == "" {
		return 0, nil
	}
	parsed, err := strconv.ParseUint(value, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("invalid %s: %s", name, value)
	}
	return parsed, nil
}

func parseOptionalUintFlag(args []string, name string) (*uint64, error) {
	parsed, err := parseUintFlag(args, name)
	if err != nil || parsed == 0 {
		return nil, err
	}
	return &parsed, nil
}

func parseUint16Flag(args []string, name string) (uint16, error) {
	value := flagValue(args, name)
	if value == "" {
		return 0, nil
	}
	parsed, err := strconv.ParseUint(value, 10, 16)
	if err != nil {
		return 0, fmt.Errorf("invalid %s: %s", name, value)
	}
	return uint16(parsed), nil
}

func writeAcmeChallengeConfig(name string, domains []string, httpPort uint16, activate bool) (result AcmeChallengeConfigResult, err error) {
	cleanName := sanitizeSiteCertsName(name)
	if cleanName == "" {
		return AcmeChallengeConfigResult{}, fmt.Errorf("invalid certificate name")
	}
	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return AcmeChallengeConfigResult{}, err
	}
	defer lock.Close()

	if activate {
		if err := checkHTTPChallengePort(paths, httpPort); err != nil {
			return AcmeChallengeConfigResult{}, err
		}
	}
	if err := ensureAcmeChallengeDir(); err != nil {
		return AcmeChallengeConfigResult{}, fmt.Errorf("create challenge directory: %w", err)
	}
	if err := writeAcmeChallengeSnippet(); err != nil {
		return AcmeChallengeConfigResult{}, err
	}
	if err := os.MkdirAll(paths.confD, 0o700); err != nil {
		return AcmeChallengeConfigResult{}, fmt.Errorf("create nginx conf.d: %w", err)
	}
	result = AcmeChallengeConfigResult{
		Name:     cleanName,
		Domains:  domains,
		HTTPPort: httpPort,
	}
	var changes websiteFileChanges
	defer changes.finishACME(&err)
	attachedTo, err := changes.attachAcmeChallengeToHTTPServers(domains, httpPort)
	if err != nil {
		return AcmeChallengeConfigResult{}, err
	}
	dedicatedPath := dedicatedAcmeConfigPath(cleanName)
	var dedicated []byte
	if attachedTo != "" {
		result.ConfigPath = attachedTo
		result.AttachedTo = attachedTo
	} else {
		dedicated = []byte(renderDedicatedAcmeServer(cleanName, domains, httpPort))
		result.ConfigPath = dedicatedPath
	}
	if err := changes.replace(dedicatedPath, dedicated); err != nil {
		return AcmeChallengeConfigResult{}, fmt.Errorf("write challenge nginx config: %w", err)
	}
	err = testNginxConfig(paths)
	if err == nil && activate {
		err = ensureNginxRunningOrReloaded(paths)
	}
	if err != nil {
		return AcmeChallengeConfigResult{}, err
	}
	return result, nil
}

func checkHTTPChallengePort(paths nginxPaths, port uint16) error {
	loopback := netip.AddrFrom4([4]byte{127, 0, 0, 1})
	return checkNginxPorts(paths, []netip.AddrPort{netip.AddrPortFrom(loopback, port)})
}

func dedicatedAcmeConfigPath(name string) string {
	return filepath.Join(mustNginxPaths().confD, fmt.Sprintf("acme-%s.conf", sanitizeSiteCertsName(name)))
}

func acmeChallengeIncludePath() string {
	return filepath.Join(mustNginxPaths().root, "conf", "acme-challenge.inc")
}

func acmeChallengeIncludeDirective() string {
	return "    include " + nginxQuote(acmeChallengeIncludePath()) + ";"
}

func acmeChallengeLocationBlock() string {
	alias := nginxQuote(acmeChallengeDir() + string(os.PathSeparator))
	return fmt.Sprintf(`# star-ssh managed - ACME HTTP-01
location ^~ /.well-known/acme-challenge/ {
    alias %s;
    default_type text/plain;
}
`, alias)
}

func writeAcmeChallengeSnippet() error {
	path := acmeChallengeIncludePath()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("create nginx conf directory: %w", err)
	}
	if err := os.WriteFile(path, []byte(acmeChallengeLocationBlock()), 0o600); err != nil {
		return fmt.Errorf("write ACME challenge include: %w", err)
	}
	return nil
}

func renderDedicatedAcmeServer(name string, domains []string, httpPort uint16) string {
	return fmt.Sprintf(`# star-ssh managed - ACME challenge only
# cert: %s
# Used only when no website HTTP server already covers these names.

server {
    listen %d;
    server_name %s;

%s

    location / {
        return 404;
    }
}
`, name, httpPort, nginxServerNames(domains), acmeChallengeIncludeDirective())
}

// Publish hashes only after the entire configuration was accepted. An
// unsuccessful reload must leave both existing sites and ACME files intact.
func (changes *websiteFileChanges) finishACME(result *error) {
	if *result != nil {
		*result = changes.rollback(*result)
		return
	}
	for _, change := range *changes {
		if !strings.HasPrefix(filepath.Base(change.path), "acme-") {
			maybeRefreshWebsiteConfigHash(change.path, string(change.before), string(change.after))
		}
	}
}

func (changes *websiteFileChanges) attachAcmeChallengeToHTTPServers(domains []string, httpPort uint16) (string, error) {
	paths := mustNginxPaths()
	entries, err := os.ReadDir(paths.confD)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	attachedTo := ""
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".conf") || strings.HasPrefix(entry.Name(), "acme-") {
			continue
		}
		path := filepath.Join(paths.confD, entry.Name())
		original, err := os.ReadFile(path)
		if err != nil {
			return "", err
		}
		next, fileChanged, covers := ensureAcmeIncludeInHTTPConfig(string(original), domains, httpPort)
		if !covers {
			continue
		}
		if attachedTo == "" {
			attachedTo = path
		}
		if !fileChanged {
			continue
		}
		if err := changes.replace(path, []byte(next)); err != nil {
			return "", err
		}
	}
	return attachedTo, nil
}

func maybeRefreshWebsiteConfigHash(configPath, previous, next string) {
	websites, err := listWebsites()
	if err != nil {
		return
	}
	previousHash := configHash(previous)
	for _, website := range websites {
		if website.ConfigPath != configPath || website.ConfigHash != previousHash {
			continue
		}
		website.ConfigHash = configHash(next)
		_ = writeWebsiteRecord(website)
	}
}

func ensureAcmeIncludeInHTTPConfig(content string, domains []string, httpPort uint16) (string, bool, bool) {
	ranges := findServerBlockRanges(content)
	covers := false
	changed := false
	var builder strings.Builder
	last := 0
	for _, blockRange := range ranges {
		block := content[blockRange.start:blockRange.end]
		if !httpServerCovers(block, domains, httpPort) {
			continue
		}
		covers = true
		updated := ensureAcmeIncludeInServerBlock(block)
		if updated == block {
			continue
		}
		builder.WriteString(content[last:blockRange.start])
		builder.WriteString(updated)
		last = blockRange.end
		changed = true
	}
	if !changed {
		return content, false, covers
	}
	builder.WriteString(content[last:])
	return builder.String(), true, covers
}

func ensureAcmeIncludeInServerBlock(block string) string {
	if strings.Contains(block, "acme-challenge") {
		return block
	}
	brace := strings.Index(block, "{")
	if brace < 0 {
		return block
	}
	return block[:brace+1] + "\n" + acmeChallengeIncludeDirective() + "\n" + block[brace+1:]
}

func httpServerCovers(block string, domains []string, httpPort uint16) bool {
	if !httpListenHasPort(block, httpPort) {
		return false
	}
	names := parseNginxServerNames(block)
	wanted := map[string]struct{}{}
	for _, domain := range domains {
		domain = strings.ToLower(strings.TrimSpace(domain))
		if domain != "" {
			wanted[domain] = struct{}{}
		}
	}
	for _, name := range names {
		if _, ok := wanted[strings.ToLower(name)]; ok {
			return true
		}
	}
	return false
}

func httpListenHasPort(block string, httpPort uint16) bool {
	for _, listen := range parseNginxDirectives(block, "listen") {
		port, ssl := parseNginxListen(listen)
		if !ssl && port == httpPort {
			return true
		}
	}
	return false
}

func parseNginxServerNames(block string) []string {
	var names []string
	for _, value := range parseNginxDirectives(block, "server_name") {
		for _, name := range strings.Fields(value) {
			name = strings.TrimSpace(name)
			if name != "" && name != "_" {
				names = append(names, name)
			}
		}
	}
	return names
}

func parseNginxListen(value string) (uint16, bool) {
	ssl := false
	var port uint16
	for _, field := range strings.Fields(value) {
		lower := strings.ToLower(field)
		if lower == "ssl" || strings.HasPrefix(lower, "ssl=") {
			ssl = true
			continue
		}
		if lower == "default_server" || lower == "reuseport" || lower == "http2" || lower == "quic" {
			continue
		}
		hostport := field
		if strings.HasPrefix(hostport, "[") {
			if idx := strings.LastIndex(hostport, "]:"); idx >= 0 {
				hostport = hostport[idx+2:]
			}
		} else if idx := strings.LastIndex(hostport, ":"); idx >= 0 {
			hostport = hostport[idx+1:]
		}
		parsed, err := strconv.ParseUint(hostport, 10, 16)
		if err == nil {
			port = uint16(parsed)
		}
	}
	return port, ssl
}

func parseNginxDirectives(block, name string) []string {
	var values []string
	for _, line := range strings.Split(block, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if !strings.HasPrefix(trimmed, name) {
			continue
		}
		rest := trimmed[len(name):]
		if rest == "" || (rest[0] != ' ' && rest[0] != '\t') {
			continue
		}
		rest = strings.TrimSuffix(strings.TrimSpace(rest), ";")
		values = append(values, strings.TrimSpace(rest))
	}
	return values
}

type serverBlockRange struct {
	start int
	end   int
}

func findServerBlockRanges(content string) []serverBlockRange {
	var ranges []serverBlockRange
	from := 0
	for from < len(content) {
		idx := indexNginxServerKeyword(content, from)
		if idx < 0 {
			break
		}
		relBrace := strings.Index(content[idx:], "{")
		if relBrace < 0 {
			break
		}
		brace := idx + relBrace
		if strings.TrimSpace(content[idx+len("server"):brace]) != "" {
			from = idx + len("server")
			continue
		}
		end := matchingBraceIndex(content, brace)
		if end < 0 {
			break
		}
		ranges = append(ranges, serverBlockRange{start: idx, end: end + 1})
		from = end + 1
	}
	return ranges
}

func indexNginxServerKeyword(content string, from int) int {
	for {
		idx := strings.Index(content[from:], "server")
		if idx < 0 {
			return -1
		}
		idx += from
		if nginxIdentBoundary(content, idx, idx+len("server")) {
			return idx
		}
		from = idx + len("server")
	}
}

func nginxIdentBoundary(content string, start, end int) bool {
	if start > 0 {
		prev := content[start-1]
		if prev == '_' || prev == '-' || isNginxIdentByte(prev) {
			return false
		}
	}
	if end < len(content) {
		next := content[end]
		if next == '_' || next == '-' || isNginxIdentByte(next) {
			return false
		}
	}
	return true
}

func isNginxIdentByte(value byte) bool {
	return value >= 'a' && value <= 'z' || value >= 'A' && value <= 'Z' || value >= '0' && value <= '9'
}

func matchingBraceIndex(content string, open int) int {
	depth := 0
	for i := open; i < len(content); i++ {
		switch content[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func reconcilePublicCertChallengeConfigs(records []CertRecord) (err error) {
	paths := mustNginxPaths()
	lock, err := lockNginxConfig(paths)
	if err != nil {
		return err
	}
	defer lock.Close()

	if err := writeAcmeChallengeSnippet(); err != nil {
		return err
	}
	var changes websiteFileChanges
	defer changes.finishACME(&err)
	for _, record := range records {
		if record.CertType != "public" || record.CloudflareDNS || record.RenewalHTTPPort == 0 || len(record.Hosts) == 0 {
			continue
		}
		attachedTo, err := changes.attachAcmeChallengeToHTTPServers(record.Hosts, record.RenewalHTTPPort)
		if err != nil {
			return err
		}
		if attachedTo != "" {
			if err := changes.replace(dedicatedAcmeConfigPath(record.Name), nil); err != nil {
				return err
			}
		}
	}
	if len(changes) == 0 {
		return nil
	}
	if err := testNginxConfig(paths); err != nil {
		return err
	}
	if _, running := readRunningNginxPID(paths.pid); running {
		return signalNginx(paths, "reload")
	}
	return nil
}

func writeAcmeChallenge(name string, token string, content string, encoded bool) (AcmeChallengeResult, error) {
	if strings.TrimSpace(content) == "" {
		return AcmeChallengeResult{}, fmt.Errorf("missing challenge content")
	}
	if strings.ContainsAny(token, `/\`) || strings.Contains(token, "..") {
		return AcmeChallengeResult{}, fmt.Errorf("invalid challenge token")
	}
	challengeContent := []byte(content)
	if encoded {
		decoded, err := base64.StdEncoding.DecodeString(content)
		if err != nil {
			return AcmeChallengeResult{}, fmt.Errorf("decode challenge content: %w", err)
		}
		challengeContent = decoded
	}
	challengeDir := acmeChallengeDir()
	if err := ensureAcmeChallengeDir(); err != nil {
		return AcmeChallengeResult{}, fmt.Errorf("create challenge directory: %w", err)
	}
	path := filepath.Join(challengeDir, token)
	if err := os.WriteFile(path, challengeContent, 0o644); err != nil {
		return AcmeChallengeResult{}, fmt.Errorf("write challenge file: %w", err)
	}
	return AcmeChallengeResult{Name: sanitizeSiteCertsName(name), Token: token, Path: path, Exists: true}, nil
}

func clearAcmeChallenge(name string, token string) (AcmeChallengeResult, error) {
	challengeDir := acmeChallengeDir()
	if token == "" {
		err := os.RemoveAll(challengeDir)
		return AcmeChallengeResult{Name: sanitizeSiteCertsName(name), Path: challengeDir, Exists: false}, err
	}
	if strings.ContainsAny(token, `/\`) || strings.Contains(token, "..") {
		return AcmeChallengeResult{}, fmt.Errorf("invalid challenge token")
	}
	path := filepath.Join(challengeDir, token)
	err := os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	return AcmeChallengeResult{Name: sanitizeSiteCertsName(name), Token: token, Path: path, Exists: false}, err
}

func acmeChallengeDir() string {
	return filepath.Join(remoteDataDir(), dataLayout.Persistent.ACME, "http-01", ".well-known", "acme-challenge")
}

func ensureAcmeChallengeDir() error {
	root := remoteDataDir()
	for _, dir := range []string{
		filepath.Join(root, dataLayout.Persistent.ACME),
		filepath.Join(root, dataLayout.Persistent.ACME, "http-01"),
		filepath.Join(root, dataLayout.Persistent.ACME, "http-01", ".well-known"),
		acmeChallengeDir(),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
		if err := os.Chmod(dir, 0o755); err != nil {
			return err
		}
	}
	return nil
}

func cleanManagedCertDir(certDir string) (string, error) {
	root := filepath.Join(remoteDataDir(), dataLayout.Persistent.Certs)
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	absCertDir, err := filepath.Abs(certDir)
	if err != nil {
		return "", err
	}
	relative, err := filepath.Rel(absRoot, absCertDir)
	if err != nil {
		return "", err
	}
	if relative == "." || strings.HasPrefix(relative, "..") || filepath.IsAbs(relative) {
		return "", fmt.Errorf("cert-dir is outside managed cert root: %s", certDir)
	}
	return absCertDir, nil
}

func fileStatus(path string) CertFileStatus {
	status := CertFileStatus{Path: path}
	info, err := os.Stat(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			message := err.Error()
			status.ErrorMessage = &message
		}
		return status
	}
	if info.IsDir() {
		message := "path is a directory"
		status.ErrorMessage = &message
		return status
	}
	data, err := os.ReadFile(path)
	if err != nil {
		message := err.Error()
		status.ErrorMessage = &message
		return status
	}
	hash := sha256.Sum256(data)
	hashValue := hex.EncodeToString(hash[:])
	modifiedAt := info.ModTime().UTC().Format(time.RFC3339)
	status.Exists = true
	status.Size = info.Size()
	status.ModifiedAt = &modifiedAt
	status.SHA256 = &hashValue
	if cert, err := parseFirstCertificate(data); err == nil {
		notBefore := cert.NotBefore.UTC().Format(time.RFC3339)
		notAfter := cert.NotAfter.UTC().Format(time.RFC3339)
		status.NotBefore = &notBefore
		status.NotAfter = &notAfter
	}
	return status
}

func parseFirstCertificate(data []byte) (*x509.Certificate, error) {
	block, _ := pem.Decode(data)
	if block == nil {
		return nil, fmt.Errorf("missing certificate PEM block")
	}
	return x509.ParseCertificate(block.Bytes)
}

func parseCertificatePath(path string) (*x509.Certificate, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return parseFirstCertificate(data)
}

func helperBinPath() string {
	return remoteHelperPath
}

func splitCSV(value string) []string {
	var items []string
	for _, item := range strings.Split(value, ",") {
		item = strings.TrimSpace(item)
		if item != "" {
			items = append(items, item)
		}
	}
	return items
}

func sanitizeSiteCertsName(value string) string {
	value = strings.TrimSpace(value)
	var builder strings.Builder
	for _, character := range value {
		if character >= 'a' && character <= 'z' ||
			character >= 'A' && character <= 'Z' ||
			character >= '0' && character <= '9' ||
			character == '-' || character == '_' || character == '.' {
			builder.WriteRune(character)
		} else {
			builder.WriteByte('_')
		}
	}
	result := strings.Trim(builder.String(), "._")
	if result == "" {
		return "default"
	}
	return result
}
