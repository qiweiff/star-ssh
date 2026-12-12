package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCheckTrustUsesOnlyFingerprintSpecificCertificates(t *testing.T) {
	route := trustRoute{certPath: filepath.Join(t.TempDir(), "star-ssh-ca.crt")}
	other := []byte("other CA")
	if err := os.WriteFile(route.certPath, other, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, cert := range [][]byte{[]byte("first CA"), []byte("second CA")} {
		fingerprint := certificateFingerprint(cert)
		path := trustCertificatePath(route.certPath, fingerprint)
		if err := os.WriteFile(path, cert, 0o644); err != nil {
			t.Fatal(err)
		}
		result, err := checkTrustedCAAt(route, fingerprint)
		if err != nil || !result.Trusted || result.CertPath != path {
			t.Fatalf("expected trust for %s, got %#v, %v", path, result, err)
		}
	}
	result, err := checkTrustedCAAt(route, certificateFingerprint(other))
	if err != nil || result.Trusted {
		t.Fatalf("unscoped certificate should not be trusted: %#v, %v", result, err)
	}
}
