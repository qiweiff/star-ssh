package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestDataLayoutUsesDistinctTopLevelNames(t *testing.T) {
	seen := map[string]bool{}
	for _, name := range []string{
		dataLayout.Persistent.ACME, dataLayout.Persistent.Certs,
		dataLayout.Persistent.Nginx, dataLayout.Persistent.Websites, dataLayout.Persistent.Programs,
		dataLayout.Persistent.Apps,
		dataLayout.Runtime.NginxConfigLock, dataLayout.Runtime.CloudflareOriginLock,
	} {
		if name == "" || name == "." || name == ".." || filepath.Base(name) != name || seen[name] {
			t.Fatalf("invalid or repeated data layout entry %q", name)
		}
		seen[name] = true
	}
}

func TestListingUpstreamsBeforeSetupCreatesOnlyDeclaredRuntimeFiles(t *testing.T) {
	root := t.TempDir()
	paths := nginxPathsForRoot(filepath.Join(root, dataLayout.Persistent.Nginx))
	if _, err := listNginxUpstreams(paths); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != dataLayout.Runtime.NginxConfigLock {
		t.Fatalf("unexpected data directory entries after listing upstreams: %v", entries)
	}
}
