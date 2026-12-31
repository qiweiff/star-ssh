package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode"
)

// Only clusterConfig travels between machines. Node identity, credentials,
// receipts and local audit history must never be copied into a replica.
type clusterNode struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Host      string `json:"host"`
	Port      uint16 `json:"port"`
	HostKey   string `json:"hostKey"`
	PublicKey string `json:"publicKey"`
}
type clusterUser struct {
	Name      string `json:"name"`
	PublicKey string `json:"publicKey"`
	Role      string `json:"role"`
}
type clusterConfig struct {
	ID           string        `json:"id"`
	Name         string        `json:"name"`
	Revision     uint64        `json:"revision"`
	Primary      string        `json:"primary"`
	Nodes        []clusterNode `json:"nodes"`
	Users        []clusterUser `json:"users"`
	Certificates []clusterCert `json:"certificates"`
	IssueDomains []string      `json:"issueDomains,omitempty"`
}
type clusterEvent struct {
	At      int64  `json:"at"`
	Actor   string `json:"actor"`
	Message string `json:"message"`
}
type clusterReceipt struct {
	Revision uint64            `json:"revision"`
	At       int64             `json:"at"`
	Error    string            `json:"error,omitempty"`
	Applied  map[string]string `json:"applied,omitempty"`
}
type clusterView struct {
	Config   clusterConfig             `json:"config"`
	Local    string                    `json:"local"`
	Pending  bool                      `json:"pending"`
	Receipts map[string]clusterReceipt `json:"receipts"`
	Events   []clusterEvent            `json:"events"`
}
type clusterListing struct {
	Items      []clusterView `json:"items"`
	Unreadable int           `json:"unreadable"`
}
type clusterState struct {
	clusterView
	PrivateKey []byte `json:"privateKey"`
	DNSProfile string `json:"dnsProfile,omitempty"`
}

func (s *clusterState) event(actor, message string) {
	s.Events = append([]clusterEvent{{time.Now().Unix(), actor, message}}, s.Events...)
	if len(s.Events) > 60 {
		s.Events = s.Events[:60]
	}
}
func (c clusterConfig) node(id string) (clusterNode, bool) {
	for _, n := range c.Nodes {
		if n.ID == id {
			return n, true
		}
	}
	return clusterNode{}, false
}
func (c clusterConfig) user(key string) (clusterUser, bool) {
	for _, u := range c.Users {
		if u.PublicKey == key {
			return u, true
		}
	}
	return clusterUser{}, false
}
func (s *clusterState) primary() bool { return s.Config.Primary == s.Local }

type clusterRequest struct {
	Action     string      `json:"action"`
	ID         string      `json:"id"`
	Revision   uint64      `json:"revision"`
	Name       string      `json:"name"`
	Node       clusterNode `json:"node"`
	Leader     clusterNode `json:"leader"`
	User       clusterUser `json:"user"`
	Target     string      `json:"target"`
	Targets    []string    `json:"targets"`
	Domains    []string    `json:"domains"`
	DNSAccount string      `json:"dnsAccount"`
	RenewDays  uint16      `json:"renewDays"`
}
type signedClusterRequest struct {
	Actor     string `json:"actor"`
	Body      []byte `json:"body"`
	Signature []byte `json:"signature"`
}

func clusterPublicKey(s string) (ed25519.PublicKey, error) {
	key, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil || len(key) != ed25519.PublicKeySize || base64.StdEncoding.EncodeToString(key) != s {
		return nil, errors.New("StarSSH 用户公钥无效")
	}
	return key, nil
}
func (m signedClusterRequest) verify() (clusterRequest, error) {
	var data struct {
		Time    int64          `json:"time"`
		Request clusterRequest `json:"request"`
	}
	key, err := clusterPublicKey(m.Actor)
	if err != nil || !ed25519.Verify(key, append([]byte("StarSSH cluster v1\n"), m.Body...), m.Signature) || json.Unmarshal(m.Body, &data) != nil {
		return clusterRequest{}, errors.New("无法验证 StarSSH 用户身份")
	}
	now := time.Now().Unix()
	if data.Time < now-300 || data.Time > now+300 {
		return clusterRequest{}, errors.New("请求已过期，请核对设备和服务器时间")
	}
	return data.Request, nil
}

type clusterStore struct {
	dir, sshDir, hostFile string
	schedule              func() error
	call                  func(*clusterState, clusterNode, clusterPacket) (clusterResponse, error)
}

func openClusters(create bool) (clusterStore, error) {
	if os.Geteuid() != 0 {
		return clusterStore{}, errors.New("管理集群需要 root 权限")
	}
	dir, err := managedDataDirectory(remoteDataDir(), dataLayout.Persistent.Clusters, create)
	return clusterStore{dir, "/root/.ssh", "/etc/ssh/ssh_host_ed25519_key.pub", installAutoRenewTask, callClusterPeer}, err
}
func (st clusterStore) path(id string) string { return filepath.Join(st.dir, id+".json") }
func (st clusterStore) read(id string) (*clusterState, error) {
	if !certificateIDPattern(id) {
		return nil, errors.New("集群 ID 无效")
	}
	b, mode, err := readRegularFile(st.path(id))
	if err != nil {
		return nil, err
	}
	var s clusterState
	if mode&0077 != 0 || json.Unmarshal(b, &s) != nil || s.Config.ID != id || len(s.PrivateKey) != ed25519.PrivateKeySize || s.Receipts == nil {
		return nil, errors.New("集群配置或权限无效")
	}
	n, ok := s.Config.node(s.Local)
	if !ok || n.PublicKey != base64.StdEncoding.EncodeToString(s.PrivateKey[32:]) {
		return nil, errors.New("集群节点身份不匹配")
	}
	if _, ok = s.Config.node(s.Config.Primary); !ok {
		return nil, errors.New("缺少主节点")
	}
	return &s, nil
}
func certificateIDPattern(id string) bool { return certAccountID.MatchString(id) }
func (st clusterStore) save(s *clusterState) error {
	b, err := json.Marshal(s)
	if err != nil {
		return err
	}
	return writeAtomicFile(st.path(s.Config.ID), b, 0600)
}
func (st clusterStore) lock(id string) (*os.File, error) {
	if !certificateIDPattern(id) {
		return nil, errors.New("集群 ID 无效")
	}
	f, err := os.OpenFile(filepath.Join(st.dir, id+".lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, errors.New("正在处理其他集群任务，请稍后重试")
	}
	return f, nil
}
func (st clusterStore) list(actor string) (clusterListing, error) {
	views := clusterListing{Items: []clusterView{}}
	entries, err := os.ReadDir(st.dir)
	if err != nil {
		return views, err
	}
	for _, e := range entries {
		id, ok := strings.CutSuffix(e.Name(), ".json")
		if !ok || !certificateIDPattern(id) {
			continue
		}
		s, err := st.read(id)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			views.Unreadable++
			continue
		}
		if _, ok := s.Config.user(actor); ok || actor == "" {
			views.Items = append(views.Items, s.clusterView)
		}
	}
	return views, nil
}
func validClusterName(s string) bool {
	return strings.TrimSpace(s) != "" && len(s) <= 96 && strings.IndexFunc(s, unicode.IsControl) < 0
}

func (st clusterStore) initialize(r clusterRequest, actor string) (clusterNode, error) {
	var empty clusterNode
	if !validClusterName(r.Name) || !validClusterName(r.User.Name) {
		return empty, errors.New("请填写集群和用户名称")
	}
	id := r.ID
	pending := r.Action == "prepare"
	if pending {
		if err := checkNode(r.Leader); err != nil {
			return empty, err
		}
	}
	lock, err := st.lock(id)
	if err != nil {
		return empty, err
	}
	defer lock.Close()
	if _, err = os.Lstat(st.path(id)); !errors.Is(err, os.ErrNotExist) {
		if pending {
			state, readErr := st.read(id)
			if readErr == nil && state.Pending {
				primary, _ := state.Config.node(state.Config.Primary)
				user, _ := state.Config.user(actor)
				if primary == r.Leader && user.Role == "admin" {
					n, _ := state.Config.node(state.Local)
					n.Host, n.Port, n.Name = r.Node.Host, r.Node.Port, r.Node.Name
					if err := checkNode(n); err != nil {
						return empty, err
					}
					if err := st.authorize(id, primary, true); err != nil {
						return empty, err
					}
					state.Config.Nodes = []clusterNode{n, primary}
					return n, st.save(state)
				}
			}
		}
		return empty, errors.New("该服务器已加入此集群或存在待配对记录")
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return empty, err
	}
	n := r.Node
	n.ID, err = certificateID()
	if err != nil {
		return empty, err
	}
	n.PublicKey = base64.StdEncoding.EncodeToString(pub)
	n.HostKey, err = st.hostKey()
	if err != nil {
		return empty, err
	}
	if err = checkNode(n); err != nil {
		return empty, err
	}
	c := clusterConfig{ID: id, Name: r.Name, Revision: 1, Primary: n.ID, Nodes: []clusterNode{n}, Users: []clusterUser{{r.User.Name, actor, "admin"}}, Certificates: []clusterCert{}}
	if pending {
		if n.HostKey == r.Leader.HostKey {
			return empty, errors.New("主节点与成员的 SSH 主机密钥相同，请选择不同服务器")
		}
		c.Primary = r.Leader.ID
		c.Nodes = append(c.Nodes, r.Leader)
		c.Revision = 0
	}
	s := &clusterState{clusterView: clusterView{Config: c, Local: n.ID, Pending: pending, Receipts: map[string]clusterReceipt{}}, PrivateKey: priv}
	if err = st.schedule(); err != nil {
		return empty, err
	}
	s.event(r.User.Name, "创建集群身份")
	if err = st.save(s); err != nil {
		return empty, err
	}
	if pending {
		if err = st.authorize(id, r.Leader, true); err != nil {
			_ = os.Remove(st.path(id))
			return empty, err
		}
	}
	return n, nil
}

func (st clusterStore) disconnect(s *clusterState) error {
	if !s.primary() {
		primary, _ := s.Config.node(s.Config.Primary)
		if err := st.authorize(s.Config.ID, primary, false); err != nil {
			return err
		}
	} else if len(s.Config.Nodes) > 1 {
		return errors.New("请先移除所有成员节点")
	}
	return os.Remove(st.path(s.Config.ID))
}

func clusterCommand(args []string, input io.Reader) (any, error) {
	if len(args) == 2 && args[0] == "reconcile" && certificateIDPattern(args[1]) {
		st, err := openClusters(false)
		if err != nil {
			return nil, err
		}
		return true, st.reconcile(args[1])
	}
	if len(args) == 3 && args[0] == "peer" {
		st, err := openClusters(false)
		if err != nil {
			return nil, err
		}
		return st.receive(args[1], args[2], input)
	}
	if len(args) != 0 {
		return nil, errors.New("无效的集群命令")
	}
	var m signedClusterRequest
	if err := readClusterJSON(input, &m, 64<<10); err != nil {
		return nil, err
	}
	r, err := m.verify()
	if err != nil {
		return nil, err
	}
	st, err := openClusters(r.Action == "create" || r.Action == "prepare")
	if r.Action == "list" && errors.Is(err, os.ErrNotExist) {
		return clusterListing{Items: []clusterView{}}, nil
	}
	if err != nil {
		return nil, err
	}
	return st.execute(m, r, "")
}

func (st clusterStore) execute(m signedClusterRequest, r clusterRequest, from string) (any, error) {
	forwarded := from != ""
	if !forwarded {
		switch r.Action {
		case "list":
			return st.list(m.Actor)
		case "create", "prepare":
			return st.initialize(r, m.Actor)
		}
	}
	lock, err := st.lock(r.ID)
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	s, err := st.read(r.ID)
	if err != nil {
		return nil, err
	}
	user, ok := s.Config.user(m.Actor)
	if _, member := s.Config.node(from); forwarded && (!member || from == s.Local) {
		return nil, errors.New("来源节点已移除")
	}
	if !ok {
		return nil, errors.New("该 StarSSH 身份未获授权")
	}
	if !forwarded && r.Action == "disconnect" && user.Role == "admin" && s.Config.Revision == r.Revision {
		return true, st.disconnect(s)
	}
	if s.Pending {
		return nil, errors.New("请先在主节点完成配对")
	}
	if user.Role != "admin" && !(user.Role == "operator" && (r.Action == "sync" || r.Action == "renew")) {
		return nil, errors.New("当前用户无权执行此操作")
	}
	if !s.primary() {
		if forwarded {
			return nil, errors.New("此节点不是主节点")
		}
		if r.Action == "sync" {
			return true, st.pull(s, user.Name, &m)
		}
		// A forwarded mutation may cause the primary to call this node back.
		lock.Close()
		leader, _ := s.Config.node(s.Config.Primary)
		reply, err := st.call(s, leader, clusterPacket{Kind: "forward", Request: &m})
		return reply.Result, err
	}
	if forwarded && (r.Action == "add" || r.Action == "catalog" || r.Action == "grantDNS" || r.Action == "share" && !slices.ContainsFunc(s.Config.Certificates, func(p clusterCert) bool { return p.Name == r.Name })) {
		return nil, errors.New("请直连主节点授权本机资源")
	}
	if r.Action == "catalog" {
		return clusterCatalogData()
	}
	if r.Revision != s.Config.Revision {
		return nil, errors.New("集群配置已变更，请刷新后再操作")
	}
	if r.Action == "sync" {
		return true, st.distribute(s, true, user.Name)
	}
	if forwarded && r.Action == "issue" {
		if err := s.authorizeIssuance(&r); err != nil {
			return nil, err
		}
	}
	err = st.mutate(s, r, user.Name)
	if r.Action == "renew" {
		lock.Close()
		notifyOtherClusters(r.Name, r.ID)
	}
	return true, err
}

func (st clusterStore) mutate(s *clusterState, r clusterRequest, actor string) error {
	c := &s.Config
	var message string
	var removed *clusterNode
	var added *clusterNode
	var certLock *os.File
	// Account and source deletion use the same lock. Hold it until the
	// references are durable, then release it before calling other nodes.
	if r.Action == "share" || r.Action == "issue" || r.Action == "grantDNS" && r.DNSAccount != "" {
		var err error
		certLock, err = lockCertificateFiles(context.Background())
		if err != nil {
			return err
		}
		defer certLock.Close()
	}
	switch r.Action {
	case "rename":
		if !validClusterName(r.Name) {
			return errors.New("请输入有效的集群名称")
		}
		c.Name = r.Name
		message = "更改集群名称"
	case "user", "revoke":
		key := r.User.PublicKey
		if _, err := clusterPublicKey(key); err != nil {
			return err
		}
		previous, exists := c.user(key)
		c.Users = slices.DeleteFunc(c.Users, func(u clusterUser) bool { return u.PublicKey == key })
		if r.Action == "user" {
			if !validClusterName(r.User.Name) || !slices.Contains([]string{"admin", "operator", "viewer"}, r.User.Role) || len(c.Users) >= 128 {
				return errors.New("用户名或角色无效，最多支持 128 位用户")
			}
			if slices.ContainsFunc(c.Users, func(u clusterUser) bool { return u.Name == r.User.Name }) {
				return errors.New("该用户名已使用")
			}
			c.Users = append(c.Users, r.User)
			message = "更新用户权限 · " + r.User.Name
		} else {
			if !exists {
				return errors.New("该用户不存在")
			}
			message = "撤销用户 · " + previous.Name
		}
		if !slices.ContainsFunc(c.Users, func(u clusterUser) bool { return u.Role == "admin" }) {
			return errors.New("至少保留一位管理员")
		}
	case "add":
		n := r.Node
		if err := checkNode(n); err != nil {
			return err
		}
		if len(c.Nodes) >= 32 || slices.ContainsFunc(c.Nodes, func(other clusterNode) bool {
			return n.ID == other.ID || other.Name == n.Name || other.PublicKey == n.PublicKey || other.HostKey == n.HostKey
		}) {
			return errors.New("节点名称或身份重复，或已达到 32 台上限")
		}
		if err := st.authorize(c.ID, n, true); err != nil {
			return err
		}
		if err := st.probe(s, n); err != nil {
			return errors.Join(err, st.authorize(c.ID, n, false))
		}
		c.Nodes = append(c.Nodes, n)
		added = &n
		message = "加入节点 · " + n.Name
	case "remove":
		n, ok := c.node(r.Target)
		if !ok || n.ID == c.Primary {
			return errors.New("请选择成员节点")
		}
		c.Nodes = slices.DeleteFunc(c.Nodes, func(x clusterNode) bool { return x.ID == n.ID })
		for i := range c.Certificates {
			p := &c.Certificates[i]
			p.Targets = slices.DeleteFunc(p.Targets, func(id string) bool { return id == n.ID })
		}
		delete(s.Receipts, n.ID)
		removed = &n
		message = "移除节点 · " + n.Name
	case "grantDNS":
		if r.DNSAccount == "" && len(r.Domains) == 0 {
			c.IssueDomains, s.DNSProfile = nil, ""
			message = "关闭成员端证书申请"
			break
		}
		a, err := readCertAccount(r.DNSAccount)
		if err != nil || a.Kind != "dns" || a.validate() != nil {
			return errors.New("请先在主节点配置有效的 DNS 账户")
		}
		names, err := normalizeCertificateDNSNames(r.Domains, 100)
		if err != nil {
			return err
		}
		c.IssueDomains, s.DNSProfile = names, a.ID
		message = "更新成员端可申请的域名"
	case "share", "issue", "unshare", "renew":
		var err error
		message, err = changeClusterCertificate(s, r)
		if err != nil {
			s.event(actor, "证书任务未完成 · "+r.Name)
			return errors.Join(err, st.save(s))
		}
	default:
		return errors.New("不支持的集群操作")
	}
	c.Revision++
	s.event(actor, message)
	if err := st.save(s); err != nil {
		if added != nil {
			return errors.Join(err, st.authorize(c.ID, *added, false))
		}
		return err
	}
	if certLock != nil {
		certLock.Close()
	}
	var cleanupErr error
	if removed != nil {
		localErr := st.authorize(c.ID, *removed, false)
		_, remoteErr := st.call(s, *removed, clusterPacket{Kind: "remove"})
		if localErr != nil || remoteErr != nil {
			msg := "节点已移除，请在离线节点清理集群副本并检查两端的 SSH 授权 · " + removed.Name + " · " + removed.ID
			s.event(actor, msg)
			cleanupErr = errors.Join(errors.New(msg), st.save(s))
		}
	}
	return errors.Join(cleanupErr, st.distribute(s, false, actor))
}

func readClusterJSON(in io.Reader, v any, max int64) error {
	data, err := io.ReadAll(io.LimitReader(in, max+1))
	if err != nil || int64(len(data)) > max || json.Unmarshal(data, v) != nil {
		return fmt.Errorf("无效的集群消息或超过 %d 字节", max)
	}
	return nil
}
