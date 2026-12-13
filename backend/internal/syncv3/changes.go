package syncv3

import (
	"database/sql"
	"errors"
	"regexp"
	"time"

	"github.com/gin-gonic/gin"
)

var itemKey = regexp.MustCompile(`^((connection|group|script|recent|ca):[A-Za-z0-9_.-]{1,256}|mcp:[a-f0-9]{64})$`)
var batchID = regexp.MustCompile(`^[a-fA-F0-9-]{32,36}$`)

func head(tx *sql.Tx, user string) (int64, error) {
	var rev int64
	err := tx.QueryRow("SELECT revision FROM users WHERE id=?", user).Scan(&rev)
	return rev, err
}
func readChanges(tx *sql.Tx, user string, since, until int64) (any, error) {
	items := map[string][]byte{}
	if since < until {
		// SQLite returns the body from the row with the single MAX(rev).
		rows, err := tx.Query("SELECT item,body,MAX(rev) FROM versions WHERE user=? AND rev>? AND rev<=? GROUP BY item", user, since, until)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var key string
			var body []byte
			var rev int64
			if err = rows.Scan(&key, &body, &rev); err != nil {
				return nil, err
			}
			items[key] = body
		}
		if err = rows.Err(); err != nil {
			return nil, err
		}
	}
	return gin.H{"revision": until, "changes": items}, nil
}
func (s *Server) pull(tx *sql.Tx, user string, r request) (any, error) {
	rev, err := head(tx, user)
	if err != nil {
		return nil, err
	}
	if r.Since == nil || *r.Since < 0 || *r.Since > rev {
		return nil, bad("同步游标无效，请检查服务器数据")
	}
	return readChanges(tx, user, *r.Since, rev)
}
func (s *Server) push(tx *sql.Tx, user string, r request) (any, error) {
	if r.Base == nil || *r.Base < 0 || !batchID.MatchString(r.Batch) || len(r.Changes) == 0 {
		return nil, bad("提交格式无效")
	}
	var revision int64
	err := tx.QueryRow("SELECT rev FROM commits WHERE user=? AND batch=?", user, r.Batch).Scan(&revision)
	if err == nil {
		return gin.H{"revision": revision}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	for id, body := range r.Changes {
		if !itemKey.MatchString(id) || len(body) < 29 {
			return nil, bad("配置条目无效")
		}
	}
	revision = *r.Base + 1
	res, err := tx.Exec("UPDATE users SET revision=? WHERE id=? AND revision=?", revision, user, *r.Base)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n != 1 {
		return nil, failure{10001, "远端版本已更新"}
	}
	if _, err = tx.Exec("INSERT INTO commits VALUES(?,?,?,?)", user, r.Batch, revision, time.Now().Unix()); err != nil {
		return nil, err
	}
	for id, body := range r.Changes {
		if _, err = tx.Exec("INSERT INTO versions VALUES(?,?,?,?)", user, id, revision, body); err != nil {
			return nil, err
		}
		// Preserve the last value at the oldest restorable revision, including deletion markers.
		if _, err = tx.Exec("DELETE FROM versions WHERE user=? AND item=? AND rev<(SELECT MAX(rev) FROM versions WHERE user=? AND item=? AND rev<=?)", user, id, user, id, revision-4); err != nil {
			return nil, err
		}
	}
	return gin.H{"revision": revision}, nil
}
func (s *Server) history(tx *sql.Tx, user string, r request) (any, error) {
	rows, err := tx.Query("SELECT rev,stamp FROM commits WHERE user=? ORDER BY rev DESC LIMIT 5", user)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	versions := []gin.H{}
	for rows.Next() {
		var rev, stamp int64
		if err = rows.Scan(&rev, &stamp); err != nil {
			return nil, err
		}
		versions = append(versions, gin.H{"revision": rev, "stamp": stamp})
	}
	return versions, rows.Err()
}
func (s *Server) version(tx *sql.Tx, user string, r request) (any, error) {
	rev, err := head(tx, user)
	if err != nil {
		return nil, err
	}
	if r.Revision == nil || *r.Revision < 1 || *r.Revision > rev || *r.Revision <= rev-5 {
		return nil, bad("该版本已过期")
	}
	return readChanges(tx, user, 0, *r.Revision)
}
