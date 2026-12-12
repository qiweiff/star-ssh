package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCheckTrustKeepsMultipleCAsAndRecognizesLegacyInstallation(t *testing.T) {
	directory := t.TempDir()
	legacyPath := filepath.Join(directory, "star-ssh-ca.crt")
	route := trustRoute{certPath: legacyPath}
	legacyCA := []byte("legacy CA")
	newCA := []byte("new CA")
	newPath := trustCertificatePath(legacyPath, certificateFingerprint(newCA))
	if err := os.WriteFile(legacyPath, legacyCA, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newPath, newCA, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		cert []byte
		path string
	}{{legacyCA, legacyPath}, {newCA, newPath}} {
		result, err := checkTrustedCAAt(route, certificateFingerprint(tc.cert))
		if err != nil || !result.Trusted || result.CertPath != tc.path {
			t.Fatalf("expected trust for %s, got %#v, %v", tc.path, result, err)
		}
	}
	result, err := checkTrustedCAAt(route, certificateFingerprint([]byte("other CA")))
	if err != nil || result.Trusted {
		t.Fatalf("unknown CA should not be trusted: %#v, %v", result, err)
	}
}
