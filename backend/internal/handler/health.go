package handler

import (
	"github.com/gin-gonic/gin"
	"star-ssh/backend/pkg/response"
)

func HealthCheck(c *gin.Context) {
	response.WriteSuccess(c, gin.H{"ok": true})
}
