package syncv3

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestDeltaHistoryAndRetry(t *testing.T) {
	s, err := Open(t.TempDir(), bytes.Repeat([]byte{1}, 32))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	_, err = s.db.Exec("INSERT INTO users(id,name,credential,record,wrapped) VALUES('u','sample',x'01',x'02',x'03')")
	if err != nil {
		t.Fatal(err)
	}
	call := func(op operation, r request) (any, error) {
		t.Helper()
		tx, e := s.db.Begin()
		if e != nil {
			t.Fatal(e)
		}
		defer tx.Rollback()
		value, e := op(tx, "u", r)
		if e != nil {
			return nil, e
		}
		return value, tx.Commit()
	}
	base := int64(0)
	first := request{Base: &base, Batch: fmt.Sprintf("%032x", 1), Changes: map[string][]byte{"script:x": bytes.Repeat([]byte{1}, 40)}}
	if _, err = call(s.push, first); err != nil {
		t.Fatal(err)
	}
	for i := int64(1); i < 8; i++ {
		key := "script:y"
		if i >= 5 {
			key = "script:x"
		}
		_, err = call(s.push, request{Base: &i, Batch: fmt.Sprintf("%032x", i+1), Changes: map[string][]byte{key: bytes.Repeat([]byte{byte(i + 1)}, 40)}})
		if err != nil {
			t.Fatal(err)
		}
	}
	reply, err := call(s.push, first)
	if err != nil || reply.(gin.H)["revision"] != int64(1) {
		t.Fatal(reply, err)
	}
	stale := first
	stale.Batch = fmt.Sprintf("%032x", 99)
	if _, err = call(s.push, stale); err == nil {
		t.Fatal("stale write accepted")
	}
	reply, err = call(s.history, request{})
	if err != nil || len(reply.([]gin.H)) != 5 {
		t.Fatal(reply, err)
	}
	at := int64(4)
	reply, err = call(s.version, request{Revision: &at})
	if err != nil {
		t.Fatal(err)
	}
	records := reply.(gin.H)["changes"].(map[string][]byte)
	if records["script:x"][0] != 1 || records["script:y"][0] != 4 {
		t.Fatal("history lost its boundary value")
	}
	rev := int64(8)
	reply, err = call(s.pull, request{Since: &rev})
	if err != nil || len(reply.(gin.H)["changes"].(map[string][]byte)) != 0 {
		t.Fatal("poll should be empty")
	}
	reply, err = call(s.pull, request{Since: &base})
	if err != nil || len(reply.(gin.H)["changes"].(map[string][]byte)) != 2 {
		t.Fatal("offline device lost delta")
	}
	var count int
	if err = s.db.QueryRow("SELECT COUNT(*) FROM commits").Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 8 {
		t.Fatal("duplicate commit")
	}
}

func TestSyncProtocolRequiresV3AndOpaqueMCPKeys(t *testing.T) {
	if !itemKey.MatchString("mcp:" + strings.Repeat("d", 64)) {
		t.Fatal("hashed MCP record rejected")
	}
	for _, id := range []string{"mcp:starssh-123456789abc", "mcp:invalid", "mcp:" + strings.Repeat("g", 64)} {
		if itemKey.MatchString(id) {
			t.Fatal("unhashed MCP ID accepted")
		}
	}
	s, err := Open(t.TempDir(), bytes.Repeat([]byte{1}, 32))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	router := gin.New()
	s.Routes(router)
	for path, status := range map[string]int{"/v2/push": http.StatusUpgradeRequired, "/v2/login/start": http.StatusUpgradeRequired, "/v3/pull": http.StatusUnauthorized} {
		out := httptest.NewRecorder()
		router.ServeHTTP(out, httptest.NewRequest(http.MethodPost, path, strings.NewReader("{}")))
		if out.Code != status {
			t.Fatalf("%s returned %d", path, out.Code)
		}
	}
}
