package router

import (
	"github.com/gin-gonic/gin"

	"star-ssh/backend/internal/handler"
	"star-ssh/backend/internal/middleware"
	"star-ssh/backend/internal/syncv3"
)

func Setup(engine *gin.Engine, s *syncv3.Server) {
	engine.Use(gin.Logger(), gin.Recovery(), middleware.SecurityHeaders(), middleware.CORS())

	engine.GET("/health", handler.HealthCheck)

	s.Routes(engine)
}
