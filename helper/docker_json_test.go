package main

import (
	"reflect"
	"testing"
)

func TestDockerComposeControlArgsTargetsOneService(t *testing.T) {
	got, err := dockerComposeControlArgs("/opt/app/docker-compose.yml", "example", "up", "web")
	if err != nil {
		t.Fatalf("dockerComposeControlArgs: %v", err)
	}
	want := []string{"compose", "-p", "example", "-f", "/opt/app/docker-compose.yml", "up", "-d", "web"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %#v, want %#v", got, want)
	}
}

func TestDockerComposeControlArgsRejectsServiceDown(t *testing.T) {
	if _, err := dockerComposeControlArgs("", "example", "down", "web"); err == nil {
		t.Fatal("expected single-service down to fail")
	}
}

func TestParseJSONRowsIgnoresComposeWarnings(t *testing.T) {
	output := `time="2026-08-20T20:22:19Z" level=warning msg="The APISIX_KEY variable is not set. Defaulting to a blank string."
time="2026-08-20T20:22:19Z" level=warning msg="The FOO variable is not set."
[{"Name":"example-etcd-1","Service":"etcd","State":"running","Image":"etcd:3.5"}]
`
	var rows []map[string]any
	if err := parseJSONRows(output, &rows); err != nil {
		t.Fatalf("parseJSONRows: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	if rows[0]["Service"] != "etcd" {
		t.Fatalf("service = %v", rows[0]["Service"])
	}
}

func TestParseJSONRowsIgnoresProgressPrefix(t *testing.T) {
	output := `[+] Running 6/6
time="2026-08-20T20:22:19Z" level=warning msg="unset"
[{"Name":"web-1","Service":"web","State":"running"}]
`
	var rows []map[string]any
	if err := parseJSONRows(output, &rows); err != nil {
		t.Fatalf("parseJSONRows: %v", err)
	}
	if len(rows) != 1 || rows[0]["Service"] != "web" {
		t.Fatalf("got %#v", rows)
	}
}

func TestParseJSONRowsNDJSONAfterLogfmt(t *testing.T) {
	output := "time=\"2026-08-20T20:22:19Z\" level=warning msg=\"unset\"\n" +
		"{\"Name\":\"web-1\",\"Service\":\"web\",\"State\":\"running\"}\n" +
		"{\"Name\":\"db-1\",\"Service\":\"db\",\"State\":\"exited\"}\n"
	var rows []map[string]any
	if err := parseJSONRows(output, &rows); err != nil {
		t.Fatalf("parseJSONRows: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("got %d rows, want 2: %#v", len(rows), rows)
	}
}

func TestParseJSONRowsEmptyOrWarningsOnly(t *testing.T) {
	var rows []map[string]any
	if err := parseJSONRows("time=\"now\" level=warning msg=\"hi\"\n", &rows); err != nil {
		t.Fatalf("parseJSONRows: %v", err)
	}
	if len(rows) != 0 {
		t.Fatalf("got %d rows, want 0", len(rows))
	}
}

func TestParseJSONRowsAfterPlainText(t *testing.T) {
	var rows []map[string]any
	if err := parseJSONRows("not json\n[{}]\n", &rows); err != nil || len(rows) != 1 {
		t.Fatalf("got rows %#v, err %v", rows, err)
	}
}

func TestParseJSONRowsDoesNotFailOnLogfmt(t *testing.T) {
	var rows []map[string]any
	err := parseJSONRows("time=\"2026-08-20T20:22:19Z\" level=warning msg=\"The APISIX_KEY variable is not set.\"\n", &rows)
	if err != nil {
		t.Fatalf("should skip logfmt, got %v", err)
	}
}
