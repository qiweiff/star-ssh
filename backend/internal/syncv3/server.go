package syncv3

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/bytemare/opaque"
	"github.com/gin-gonic/gin"
	_ "modernc.org/sqlite"

	"star-ssh/backend/pkg/response"
)

type Server struct {
	db       *sql.DB
	protocol *opaque.Server
	fake     *opaque.ClientRecord
	seal     cipher.AEAD
	mu       sync.Mutex
	tickets  map[string]ticket
	limits   map[string]window
}

type ticket struct {
	kind, user, name string
	mac, credential  []byte
	generation       int
	expires          time.Time
}

type window struct {
	until time.Time
	count int
}

type request struct {
	Username   string            `json:"username"`
	Message    []byte            `json:"message"`
	Ticket     string            `json:"ticket"`
	Code       string            `json:"code"`
	Purpose    string            `json:"purpose"`
	Grant      string            `json:"grant"`
	WrappedKey []byte            `json:"wrappedKey"`
	Refresh    string            `json:"refresh"`
	Since      *int64            `json:"since"`
	Base       *int64            `json:"base"`
	Batch      string            `json:"batch"`
	Changes    map[string][]byte `json:"changes"`
	Revision   *int64            `json:"revision"`
}

type failure struct {
	code int
	msg  string
}

func (f failure) Error() string { return f.msg }
func bad(s string) error        { return failure{400, s} }

var unauthorized = failure{401, "登录已失效，请重新登录"}
var invalidLogin = failure{403, "账号、密码或验证码无效"}
var names = regexp.MustCompile(`^[a-z0-9][a-z0-9_.@+-]{2,127}$`)

const schema = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, credential BLOB NOT NULL,
 record BLOB NOT NULL, wrapped BLOB NOT NULL, factor BLOB, last_step INTEGER NOT NULL DEFAULT -1,
 generation INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions (access TEXT PRIMARY KEY, refresh TEXT NOT NULL UNIQUE, user TEXT NOT NULL,
 access_until INTEGER NOT NULL, refresh_until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS recovery (user TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(user,digest));
CREATE TABLE IF NOT EXISTS versions (user TEXT NOT NULL, item TEXT NOT NULL, rev INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY(user,item,rev));
CREATE INDEX IF NOT EXISTS version_cursor ON versions(user,rev);
CREATE TABLE IF NOT EXISTS commits (user TEXT NOT NULL, batch TEXT NOT NULL, rev INTEGER NOT NULL, stamp INTEGER NOT NULL,
 PRIMARY KEY(user,batch), UNIQUE(user,rev));`

func Open(root string, master []byte) (*Server, error) {
	// The on-disk database and key derivation are independent of the HTTP protocol.
	dir := filepath.Join(root, "v2")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", filepath.Join(dir, "sync.sqlite"))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s, err := initialize(db, master)
	if err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func initialize(db *sql.DB, master []byte) (*Server, error) {
	if _, err := db.Exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;" + schema); err != nil {
		return nil, err
	}
	digest := sha256.Sum256(append([]byte("starssh/v2/server-secrets\x00"), master...))
	block, err := aes.NewCipher(digest[:])
	if err != nil {
		return nil, err
	}
	seal, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	conf := opaque.DefaultConfiguration()
	protocol, err := conf.Server()
	if err != nil {
		return nil, err
	}
	fake, err := conf.GetFakeRecord(opaque.RandomBytes(32))
	if err != nil {
		return nil, err
	}
	// INSERT OR IGNORE makes simultaneous initializations agree on one setup.
	priv, pub := conf.KeyGen()
	generated := (&opaque.ServerKeyMaterial{PrivateKey: priv, PublicKeyBytes: pub.Encode(), Identity: pub.Encode(), OPRFGlobalSeed: conf.GenerateOPRFSeed()}).Encode()
	aad := []byte("OPAQUE setup")
	if _, err = db.Exec("INSERT OR IGNORE INTO settings VALUES('opaque',?)", seal.Seal(nil, nil, generated, aad)); err != nil {
		return nil, err
	}
	var stored []byte
	if err = db.QueryRow("SELECT value FROM settings WHERE key='opaque'").Scan(&stored); err != nil {
		return nil, err
	}
	decoded, err := seal.Open(nil, nil, stored, aad)
	if err != nil {
		return nil, errors.New("cannot unlock v2 server keys")
	}
	material, err := conf.DecodeServerKeyMaterial(decoded)
	if err != nil {
		return nil, err
	}
	if err = protocol.SetKeyMaterial(material); err != nil {
		return nil, err
	}
	return &Server{db: db, protocol: protocol, fake: fake, seal: seal, tickets: map[string]ticket{}, limits: map[string]window{}}, nil
}
func (s *Server) Close() error { return s.db.Close() }

func random(n int) string      { b := make([]byte, n); rand.Read(b); return hex.EncodeToString(b) }
func hash(token string) string { v := sha256.Sum256([]byte(token)); return hex.EncodeToString(v[:]) }

func (s *Server) issue(t ticket) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for k, v := range s.tickets {
		if !now.Before(v.expires) {
			delete(s.tickets, k)
		}
	}
	if len(s.tickets) >= 4096 {
		return "", failure{429, "登录请求过多，请稍后重试"}
	}
	id := random(32)
	t.expires = now.Add(5 * time.Minute)
	s.tickets[id] = t
	return id, nil
}
func (s *Server) take(key, kind string) (ticket, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tickets[key]
	delete(s.tickets, key)
	if !ok || t.kind != kind || !time.Now().Before(t.expires) {
		return ticket{}, failure{403, "验证已失效，请重新验证"}
	}
	return t, nil
}
func (s *Server) allow(key string, max int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if len(s.limits) > 8192 {
		for k, v := range s.limits {
			if !now.Before(v.until) {
				delete(s.limits, k)
			}
		}
	}
	w := s.limits[key]
	if !now.Before(w.until) {
		if len(s.limits) > 8192 {
			return false
		}
		w = window{until: now.Add(time.Minute)}
	}
	w.count++
	s.limits[key] = w
	return w.count <= max
}

type operation func(*sql.Tx, string, request) (any, error)

func (s *Server) Routes(engine *gin.Engine) {
	// v3 adds independently revocable MCP records. Older clients cannot apply them.
	engine.POST("/v2/*path", func(c *gin.Context) {
		c.JSON(http.StatusUpgradeRequired, gin.H{"status": http.StatusUpgradeRequired, "errmessage": "请将 StarSSH 桌面端升级到 v0.2.0 或更新版本"})
	})
	g := engine.Group("/v3")
	bind := func(path string, protected bool, op operation) {
		g.POST(path, func(c *gin.Context) {
			c.Header("Cache-Control", "no-store")
			limit := int64(64 << 10)
			if path == "/push" {
				limit = 64 << 20
			}
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, limit)
			var r request
			if c.ShouldBindJSON(&r) != nil {
				response.WriteError(c, 400, "请求格式错误或内容过大")
				return
			}
			if !protected && path != "/refresh" && !s.allow("ip:"+c.RemoteIP(), 120) {
				response.WriteError(c, 429, "请求过多，请稍后重试")
				return
			}
			tx, err := s.db.BeginTx(c.Request.Context(), nil)
			if err == nil {
				defer tx.Rollback()
				user := ""
				if protected {
					bearer, ok := strings.CutPrefix(c.GetHeader("Authorization"), "Bearer ")
					if !ok {
						err = unauthorized
					} else {
						err = tx.QueryRow("SELECT user FROM sessions WHERE access=? AND access_until>?", hash(bearer), time.Now().Unix()).Scan(&user)
						if errors.Is(err, sql.ErrNoRows) {
							err = unauthorized
						}
					}
				}
				if err == nil {
					var data any
					data, err = op(tx, user, r)
					if err == nil {
						err = tx.Commit()
						if err == nil {
							response.WriteSuccess(c, data)
							return
						}
					}
				}
			}
			var f failure
			if errors.As(err, &f) {
				response.WriteError(c, f.code, f.msg)
				return
			}
			log.Printf("sync v3 %s: %v", path, err)
			response.WriteError(c, 500, "同步服务暂时不可用")
		})
	}
	bind("/register/start", false, s.registerStart)
	bind("/register/finish", false, s.registerFinish)
	bind("/login/start", false, s.loginStart)
	bind("/login/finish", false, s.loginFinish)
	bind("/refresh", false, s.refresh)
	bind("/logout", true, s.logout)
	bind("/factor/setup", true, s.factorSetup)
	bind("/factor/enable", true, s.factorEnable)
	bind("/factor/disable", true, s.factorDisable)
	bind("/password/start", true, s.passwordStart)
	bind("/password/finish", true, s.passwordFinish)
	bind("/pull", true, s.pull)
	bind("/push", true, s.push)
	bind("/history", true, s.history)
	bind("/version", true, s.version)
}
