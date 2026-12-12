package main

import (
	"log"
	"os"

	"github.com/gin-gonic/gin"
	"github.com/joho/godotenv"

	"star-ssh/backend/internal/config"
	"star-ssh/backend/internal/logging"
	"star-ssh/backend/internal/router"
	"star-ssh/backend/internal/syncv2"
)

func main() {
	if err := godotenv.Load(); err != nil {
		log.Println("未找到 .env 文件，使用默认值")
	}

	cfg, err := config.LoadConfig()
	if err != nil {
		log.Fatalf("load config: %v", err)
	}

	logFile, err := logging.Configure(cfg.LogDir)
	if err != nil {
		log.Fatalf("configure logging: %v", err)
	}
	if logFile != nil {
		defer logFile.Close()
	}

	server, err := syncv2.Open(cfg.DataDir, cfg.MasterKey)
	if err != nil {
		log.Fatalf("init sync v2: %v", err)
	}
	defer server.Close()

	if os.Getenv("GIN_MODE") == "" {
		gin.SetMode(gin.ReleaseMode)
	}
	engine := gin.New()
	router.Setup(engine, server)

	log.Printf("star-ssh sync backend listening on %s", cfg.Addr)
	if err := engine.Run(cfg.Addr); err != nil {
		log.Fatalf("run server: %v", err)
	}
}
