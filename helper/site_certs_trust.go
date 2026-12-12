package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

type TrustResult struct {
	Trusted                 bool    `json:"trusted"`
	InstalledFingerprint    *string `json:"installedFingerprint,omitempty"`
	CertPath                string  `json:"certPath,omitempty"`
	RefreshCommand          string  `json:"refreshCommand,omitempty"`
	OSID                    string  `json:"osId,omitempty"`
	ExpectedFingerprint     string  `json:"expectedFingerprint,omitempty"`
	FingerprintMatches      bool    `json:"fingerprintMatches"`
	InstallRequiresRootLike bool    `json:"installRequiresRootLike"`
}

type trustRoute struct {
	osID           string
	certPath       string
	refreshCommand string
}

func handleSiteCertsTrust(args []string) {
	if len(args) == 0 {
		fail(2, "usage: star-ssh-helper site-certs trust <install|check>")
	}

	switch args[0] {
	case "install":
		caCertValue := flagValue(args[1:], "--ca-cert")
		if caCertValue == "" {
			fail(2, "missing --ca-cert")
		}
		result, err := installTrustedCA(caCertValue)
		writeSiteCertsResult(result, err)
	case "check":
		fingerprint := strings.ToLower(strings.TrimSpace(flagValue(args[1:], "--ca-fingerprint")))
		if fingerprint == "" {
			fail(2, "missing --ca-fingerprint")
		}
		result, err := checkTrustedCA(fingerprint)
		writeSiteCertsResult(result, err)
	default:
		fail(2, "unknown site-certs trust command: "+args[0])
	}
}

func installTrustedCA(encodedCert string) (TrustResult, error) {
	certPEM, err := base64.StdEncoding.DecodeString(encodedCert)
	if err != nil {
		return TrustResult{}, fmt.Errorf("decode ca certificate: %w", err)
	}
	if len(strings.TrimSpace(string(certPEM))) == 0 {
		return TrustResult{}, fmt.Errorf("ca certificate is empty")
	}
	route, err := detectTrustRoute()
	if err != nil {
		return TrustResult{}, err
	}
	fingerprint := certificateFingerprint(certPEM)
	route.certPath = trustCertificatePath(route.certPath, fingerprint)
	if err := os.MkdirAll(filepath.Dir(route.certPath), 0o755); err != nil {
		return TrustResult{}, fmt.Errorf("create trust directory: %w", err)
	}
	if err := os.WriteFile(route.certPath, certPEM, 0o644); err != nil {
		return TrustResult{}, fmt.Errorf("write trust certificate: %w", err)
	}
	if err := runTrustRefresh(route.refreshCommand); err != nil {
		return TrustResult{}, err
	}

	result := trustResult(route)
	result.Trusted = true
	result.InstalledFingerprint = &fingerprint
	result.ExpectedFingerprint = fingerprint
	result.FingerprintMatches = true
	return result, nil
}

func checkTrustedCA(expectedFingerprint string) (TrustResult, error) {
	if decoded, err := hex.DecodeString(expectedFingerprint); err != nil || len(decoded) != sha256.Size {
		return TrustResult{}, fmt.Errorf("invalid CA fingerprint")
	}
	route, err := detectTrustRoute()
	if err != nil {
		return TrustResult{}, err
	}
	return checkTrustedCAAt(route, expectedFingerprint)
}

func checkTrustedCAAt(route trustRoute, expectedFingerprint string) (TrustResult, error) {
	legacyPath := route.certPath
	route.certPath = trustCertificatePath(legacyPath, expectedFingerprint)
	result := trustResult(route)
	result.ExpectedFingerprint = expectedFingerprint

	data, err := os.ReadFile(route.certPath)
	if errors.Is(err, os.ErrNotExist) {
		// A CA installed by an older helper can still be trusted at the shared path.
		legacy, legacyErr := os.ReadFile(legacyPath)
		if legacyErr == nil && certificateFingerprint(legacy) == expectedFingerprint {
			result.CertPath = legacyPath
			data, err = legacy, nil
		} else if legacyErr != nil && !errors.Is(legacyErr, os.ErrNotExist) {
			return result, fmt.Errorf("read legacy trust certificate: %w", legacyErr)
		}
	}
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return result, nil
		}
		return result, fmt.Errorf("read trust certificate: %w", err)
	}
	installedFingerprint := certificateFingerprint(data)
	result.InstalledFingerprint = &installedFingerprint
	result.FingerprintMatches = installedFingerprint == expectedFingerprint
	result.Trusted = result.FingerprintMatches
	return result, nil
}

func trustCertificatePath(legacyPath, fingerprint string) string {
	ext := filepath.Ext(legacyPath)
	return strings.TrimSuffix(legacyPath, ext) + "-" + fingerprint + ext
}

func trustResult(route trustRoute) TrustResult {
	return TrustResult{
		CertPath:                route.certPath,
		RefreshCommand:          route.refreshCommand,
		OSID:                    route.osID,
		InstallRequiresRootLike: true,
	}
}

func detectTrustRoute() (trustRoute, error) {
	osID, osIDLike := trustOSIDs()
	for _, id := range append([]string{osID}, osIDLike...) {
		switch id {
		case "debian", "ubuntu", "alpine":
			return trustRoute{
				osID:           osID,
				certPath:       "/usr/local/share/ca-certificates/star-ssh-ca.crt",
				refreshCommand: "update-ca-certificates",
			}, nil
		case "rhel", "centos", "fedora", "rocky", "almalinux":
			return trustRoute{
				osID:           osID,
				certPath:       "/etc/pki/ca-trust/source/anchors/star-ssh-ca.crt",
				refreshCommand: "update-ca-trust",
			}, nil
		case "arch", "manjaro":
			return trustRoute{
				osID:           osID,
				certPath:       "/etc/ca-certificates/trust-source/anchors/star-ssh-ca.crt",
				refreshCommand: "trust extract-compat",
			}, nil
		}
	}
	if osID == "" {
		osID = "unknown"
	}
	return trustRoute{}, fmt.Errorf("unsupported linux distribution for trust install: %s", osID)
}

func trustOSIDs() (string, []string) {
	osRelease := readKeyValueFile("/etc/os-release", "=")
	id := strings.ToLower(osRelease["ID"])
	idLike := splitFields(strings.ToLower(osRelease["ID_LIKE"]))
	return id, idLike
}

func splitFields(value string) []string {
	if value == "" {
		return nil
	}
	items := strings.Fields(strings.ReplaceAll(value, ",", " "))
	result := make([]string, 0, len(items))
	for _, item := range items {
		if item = strings.TrimSpace(item); item != "" {
			result = append(result, item)
		}
	}
	return result
}

func runTrustRefresh(commandLine string) error {
	parts := strings.Fields(commandLine)
	if len(parts) == 0 {
		return fmt.Errorf("empty trust refresh command")
	}
	command := exec.Command(parts[0], parts[1:]...)
	output, err := command.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s: %w: %s", commandLine, err, strings.TrimSpace(string(output)))
	}
	return nil
}

func certificateFingerprint(data []byte) string {
	hash := sha256.Sum256(data)
	return hex.EncodeToString(hash[:])
}
