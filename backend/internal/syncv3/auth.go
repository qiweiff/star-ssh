package syncv3

import (
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/bytemare/opaque"
	"github.com/gin-gonic/gin"
	"github.com/pquerna/otp"
	"github.com/pquerna/otp/totp"
)

func (s *Server) registration(r request, t ticket) (any, error) {
	req, err := s.protocol.Deserialize.RegistrationRequest(r.Message)
	if err != nil {
		return nil, bad("注册消息无效")
	}
	t.credential = opaque.RandomBytes(32)
	reply, err := s.protocol.RegistrationResponse(req, t.credential, nil)
	if err != nil {
		return nil, err
	}
	id, err := s.issue(t)
	if err != nil {
		return nil, err
	}
	return gin.H{"message": reply.Serialize(), "ticket": id}, nil
}
func (s *Server) registerStart(tx *sql.Tx, _ string, r request) (any, error) {
	name := strings.ToLower(strings.TrimSpace(r.Username))
	if !names.MatchString(name) {
		return nil, bad("用户名须为 3–128 位字母、数字或邮箱字符")
	}
	return s.registration(r, ticket{kind: "register", name: name})
}
func (s *Server) registrationRecord(r request) ([]byte, error) {
	if len(r.WrappedKey) != 60 {
		return nil, bad("账户数据密钥格式无效")
	}
	record, err := s.protocol.Deserialize.RegistrationRecord(r.Message)
	if err != nil {
		return nil, bad("注册凭据无效")
	}
	return record.Serialize(), nil
}
func (s *Server) registerFinish(tx *sql.Tx, _ string, r request) (any, error) {
	t, err := s.take(r.Ticket, "register")
	if err != nil {
		return nil, err
	}
	record, err := s.registrationRecord(r)
	if err != nil {
		return nil, err
	}
	uid := random(16)
	result, err := tx.Exec("INSERT OR IGNORE INTO users(id,name,credential,record,wrapped) VALUES(?,?,?,?,?)", uid, t.name, t.credential, record, r.WrappedKey)
	if err != nil {
		return nil, err
	}
	if n, _ := result.RowsAffected(); n != 1 {
		return nil, failure{10002, "用户名已存在"}
	}
	return s.newSession(tx, uid)
}
func (s *Server) loginStart(tx *sql.Tx, _ string, r request) (any, error) {
	name := strings.ToLower(strings.TrimSpace(r.Username))
	if !names.MatchString(name) {
		return nil, invalidLogin
	}
	if !s.allow("login:"+name, 25) {
		return nil, failure{429, "登录尝试过多，请稍后重试"}
	}
	ke1, err := s.protocol.Deserialize.KE1(r.Message)
	if err != nil {
		return nil, invalidLogin
	}
	var id string
	var cred, raw []byte
	var gen int
	err = tx.QueryRow("SELECT id,credential,record,generation FROM users WHERE name=?", name).Scan(&id, &cred, &raw, &gen)
	record := s.fake
	if err == nil {
		rec, e := s.protocol.Deserialize.RegistrationRecord(raw)
		if e != nil {
			return nil, e
		}
		record = &opaque.ClientRecord{CredentialIdentifier: cred, RegistrationRecord: rec}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	reply, out, err := s.protocol.GenerateKE2(ke1, record)
	if err != nil {
		return nil, invalidLogin
	}
	key, err := s.issue(ticket{kind: "login", user: id, generation: gen, mac: out.ClientMAC})
	if err != nil {
		return nil, err
	}
	return gin.H{"ticket": key, "message": reply.Serialize()}, nil
}
func (s *Server) loginFinish(tx *sql.Tx, _ string, r request) (any, error) {
	t, err := s.take(r.Ticket, "login")
	if err != nil {
		return nil, err
	}
	proof, err := s.protocol.Deserialize.KE3(r.Message)
	if err != nil || s.protocol.LoginFinish(proof, t.mac) != nil || t.user == "" {
		return nil, invalidLogin
	}
	var seed []byte
	var gen int
	if err = tx.QueryRow("SELECT factor,generation FROM users WHERE id=?", t.user).Scan(&seed, &gen); err != nil {
		return nil, err
	}
	if gen != t.generation {
		return nil, invalidLogin
	}
	if len(seed) > 0 {
		if r.Code == "" {
			return gin.H{"needsCode": true}, nil
		}
		if err = s.checkFactor(tx, t.user, seed, r.Code); err != nil {
			return nil, err
		}
	}
	if r.Purpose == "security" {
		grant, e := s.issue(ticket{kind: "security", user: t.user, generation: gen})
		return gin.H{"grant": grant}, e
	}
	return s.newSession(tx, t.user)
}
func (s *Server) newSession(tx *sql.Tx, user string) (gin.H, error) {
	var name string
	var wrapped, seed []byte
	if err := tx.QueryRow("SELECT name,wrapped,factor FROM users WHERE id=?", user).Scan(&name, &wrapped, &seed); err != nil {
		return nil, err
	}
	now := time.Now().Unix()
	token, refresh := random(32), random(32)
	if _, err := tx.Exec("DELETE FROM sessions WHERE refresh_until<=?", now); err != nil {
		return nil, err
	}
	expiry := now + 900
	if _, err := tx.Exec("INSERT INTO sessions VALUES(?,?,?,?,?)", hash(token), hash(refresh), user, expiry, now+90*86400); err != nil {
		return nil, err
	}
	return gin.H{"userId": user, "username": name, "token": token, "refresh": refresh, "expiresAt": expiry, "wrappedKey": wrapped, "mfa": len(seed) > 0}, nil
}
func (s *Server) refresh(tx *sql.Tx, _ string, r request) (any, error) {
	now := time.Now().Unix()
	token := random(32)
	res, err := tx.Exec("UPDATE sessions SET access=?,access_until=?,refresh_until=? WHERE refresh=? AND refresh_until>?", hash(token), now+900, now+90*86400, hash(r.Refresh), now)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil, unauthorized
	}
	return gin.H{"token": token, "expiresAt": now + 900}, nil
}
func (s *Server) logout(tx *sql.Tx, user string, r request) (any, error) {
	_, err := tx.Exec("DELETE FROM sessions WHERE user=? AND refresh=?", user, hash(r.Refresh))
	return gin.H{}, err
}
func (s *Server) verified(tx *sql.Tx, user, key, kind string) (ticket, error) {
	t, err := s.take(key, kind)
	if err != nil {
		return ticket{}, err
	}
	var gen int
	if err = tx.QueryRow("SELECT generation FROM users WHERE id=?", user).Scan(&gen); err != nil {
		return ticket{}, err
	}
	if t.user != user || t.generation != gen {
		return ticket{}, invalidLogin
	}
	return t, nil
}
func (s *Server) resetSessions(tx *sql.Tx, user string) (gin.H, error) {
	if _, err := tx.Exec("UPDATE users SET generation=generation+1 WHERE id=?", user); err != nil {
		return nil, err
	}
	if _, err := tx.Exec("DELETE FROM sessions WHERE user=?", user); err != nil {
		return nil, err
	}
	return s.newSession(tx, user)
}
func (s *Server) passwordStart(tx *sql.Tx, user string, r request) (any, error) {
	t, err := s.verified(tx, user, r.Grant, "security")
	if err != nil {
		return nil, err
	}
	t.kind = "password"
	return s.registration(r, t)
}
func (s *Server) passwordFinish(tx *sql.Tx, user string, r request) (any, error) {
	t, err := s.verified(tx, user, r.Ticket, "password")
	if err != nil {
		return nil, err
	}
	record, err := s.registrationRecord(r)
	if err != nil {
		return nil, err
	}
	if _, err = tx.Exec("UPDATE users SET credential=?,record=?,wrapped=? WHERE id=?", t.credential, record, r.WrappedKey, user); err != nil {
		return nil, err
	}
	return s.resetSessions(tx, user)
}

func validStep(seed, code string) int64 {
	now := time.Now().Unix() / 30
	for _, step := range []int64{now, now - 1, now + 1} {
		ok, err := totp.ValidateCustom(code, seed, time.Unix(step*30, 0), totp.ValidateOpts{Period: 30, Digits: otp.DigitsSix, Algorithm: otp.AlgorithmSHA1})
		if err == nil && ok {
			return step
		}
	}
	return -1
}
func (s *Server) checkFactor(tx *sql.Tx, user string, encrypted []byte, code string) error {
	if !s.allow("factor:"+user, 8) {
		return failure{429, "验证码尝试过多，请稍后重试"}
	}
	code = strings.TrimSpace(code)
	if len(code) != 6 {
		res, err := tx.Exec("DELETE FROM recovery WHERE user=? AND digest=?", user, hash(strings.ToLower(code)))
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 1 {
			return nil
		}
		return invalidLogin
	}
	seed, err := s.seal.Open(nil, nil, encrypted, []byte(user))
	if err != nil {
		return err
	}
	step := validStep(string(seed), code)
	if step < 0 {
		return invalidLogin
	}
	res, err := tx.Exec("UPDATE users SET last_step=? WHERE id=? AND last_step<?", step, user, step)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return failure{403, "验证码已使用，请等待下一个验证码"}
	}
	return nil
}
func (s *Server) factorSetup(tx *sql.Tx, user string, r request) (any, error) {
	t, err := s.verified(tx, user, r.Grant, "security")
	if err != nil {
		return nil, err
	}
	var name string
	var existing []byte
	if err = tx.QueryRow("SELECT name,factor FROM users WHERE id=?", user).Scan(&name, &existing); err != nil {
		return nil, err
	}
	if len(existing) > 0 {
		return nil, bad("请先关闭原双重验证")
	}
	key, err := totp.Generate(totp.GenerateOpts{Issuer: "StarSSH", AccountName: name})
	if err != nil {
		return nil, err
	}
	t.kind = "factor"
	t.credential = []byte(key.Secret())
	id, err := s.issue(t)
	if err != nil {
		return nil, err
	}
	return gin.H{"ticket": id, "uri": key.URL(), "secret": key.Secret()}, nil
}
func (s *Server) factorEnable(tx *sql.Tx, user string, r request) (any, error) {
	t, err := s.verified(tx, user, r.Ticket, "factor")
	if err != nil {
		return nil, err
	}
	step := validStep(string(t.credential), r.Code)
	if step < 0 {
		return nil, bad("验证码无效，请重新绑定")
	}
	seed := s.seal.Seal(nil, nil, t.credential, []byte(user))
	if _, err = tx.Exec("UPDATE users SET factor=?,last_step=? WHERE id=?", seed, step, user); err != nil {
		return nil, err
	}
	codes := make([]string, 8)
	for i := range codes {
		codes[i] = random(10)
		if _, err = tx.Exec("INSERT INTO recovery VALUES(?,?)", user, hash(codes[i])); err != nil {
			return nil, err
		}
	}
	session, err := s.resetSessions(tx, user)
	if err != nil {
		return nil, err
	}
	session["codes"] = codes
	return session, nil
}
func (s *Server) factorDisable(tx *sql.Tx, user string, r request) (any, error) {
	if _, err := s.verified(tx, user, r.Grant, "security"); err != nil {
		return nil, err
	}
	if _, err := tx.Exec("UPDATE users SET factor=NULL,last_step=-1 WHERE id=?", user); err != nil {
		return nil, err
	}
	if _, err := tx.Exec("DELETE FROM recovery WHERE user=?", user); err != nil {
		return nil, err
	}
	return s.resetSessions(tx, user)
}
