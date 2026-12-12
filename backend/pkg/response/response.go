package response

import (
	"net/http"

	"github.com/gin-gonic/gin"
)

const (
	StatusOK                = 200
	StatusBadRequest        = 400
	StatusUnauthorized      = 401
	StatusForbidden         = 403
	StatusNotFound          = 404
	StatusInternal          = 500
	StatusRevisionConflict  = 10001
	StatusUserExists        = 10002
	StatusInternalStore     = 10500
)

func WriteSuccess(c *gin.Context, data any) {
	c.JSON(http.StatusOK, gin.H{
		"status": StatusOK,
		"data":   data,
	})
}

func WriteError(c *gin.Context, code int, message string) {
	httpStatus := http.StatusOK
	switch code {
	case StatusUnauthorized:
		httpStatus = http.StatusUnauthorized
	case StatusForbidden:
		httpStatus = http.StatusForbidden
	}
	c.JSON(httpStatus, gin.H{
		"status":     code,
		"errmessage": message,
	})
}
