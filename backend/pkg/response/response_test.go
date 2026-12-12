package response

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestWriteSuccessEnvelope(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(http.MethodPost, "/f/getconfig", nil)

	WriteSuccess(context, gin.H{"ok": true})

	if recorder.Code != http.StatusOK {
		t.Fatalf("http status = %d", recorder.Code)
	}
	assertJSON(t, recorder.Body.Bytes(), map[string]any{
		"status": float64(StatusOK),
		"data":   map[string]any{"ok": true},
	})
}

func TestWriteErrorUsesBusinessStatusAndHTTP200(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(http.MethodPost, "/v/register", nil)

	WriteError(context, StatusBadRequest, "username is required")

	if recorder.Code != http.StatusOK {
		t.Fatalf("http status = %d", recorder.Code)
	}
	assertJSON(t, recorder.Body.Bytes(), map[string]any{
		"status":     float64(StatusBadRequest),
		"errmessage": "username is required",
	})
}

func TestWriteErrorUnauthorizedUsesHTTP401(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(http.MethodPost, "/f/getconfig", nil)

	WriteError(context, StatusUnauthorized, "invalid token")

	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("http status = %d", recorder.Code)
	}
	assertJSON(t, recorder.Body.Bytes(), map[string]any{
		"status":     float64(StatusUnauthorized),
		"errmessage": "invalid token",
	})
}

func TestWriteErrorForbiddenUsesHTTP403(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	context, _ := gin.CreateTestContext(recorder)
	context.Request = httptest.NewRequest(http.MethodPost, "/f/getconfig", nil)

	WriteError(context, StatusForbidden, "permission denied")

	if recorder.Code != http.StatusForbidden {
		t.Fatalf("http status = %d", recorder.Code)
	}
	assertJSON(t, recorder.Body.Bytes(), map[string]any{
		"status":     float64(StatusForbidden),
		"errmessage": "permission denied",
	})
}

func assertJSON(t *testing.T, body []byte, want map[string]any) {
	t.Helper()
	var got map[string]any
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("unmarshal: %v body=%s", err, body)
	}
	gotJSON, _ := json.Marshal(got)
	wantJSON, _ := json.Marshal(want)
	if string(gotJSON) != string(wantJSON) {
		t.Fatalf("json = %s, want %s", gotJSON, wantJSON)
	}
}
