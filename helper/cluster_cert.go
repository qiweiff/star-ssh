package main

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"time"
)

// No DNS profile, ACME account, absolute path, script or token belongs here.
type clusterCert struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Hosts     []string `json:"hosts"`
	Digest    string   `json:"digest"`
	Expires   int64    `json:"expires"`
	AutoRenew bool     `json:"autoRenew"`
	RenewDays uint16   `json:"renewDays"`
	Renewable bool     `json:"renewable"`
	Targets   []string `json:"targets"`
	Problem   string   `json:"problem,omitempty"`
}
type clusterPair struct {
	Cert string `json:"cert"`
	Key  string `json:"key"`
}
type clusterBundle struct {
	Config clusterConfig          `json:"config"`
	Pairs  map[string]clusterPair `json:"pairs"`
}
type clusterOption struct {
	Name string `json:"name"`
	ID   string `json:"id"`
}

func clusterCatalogData() (any, error) {
	records, err := listCertRecords()
	if err != nil {
		return nil, err
	}
	profiles, err := listCertAccounts()
	if err != nil {
		return nil, err
	}
	names, dns := []clusterOption{}, []clusterOption{}
	for _, r := range records {
		if validSourceCert(r, r.Name) {
			names = append(names, clusterOption{r.Name, r.Name})
		}
	}
	for _, a := range profiles {
		if a.Kind == "dns" {
			dns = append(dns, clusterOption{a.Name, a.ID})
		}
	}
	return map[string]any{"certificates": names, "dns": dns}, nil
}

// Deleting a source and later reusing its name must not give a previous
// cluster access to the replacement private key.
func checkClusterSourceReferences(name string) error {
	dir := filepath.Join(remoteDataDir(), dataLayout.Persistent.Clusters)
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	st := clusterStore{dir: dir}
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
			return fmt.Errorf("无法核对集群 %s 的证书授权，请检查配置文件", id)
		}
		if s.primary() && slices.ContainsFunc(s.Config.Certificates, func(p clusterCert) bool { return p.Name == name }) {
			return fmt.Errorf("请先在集群「%s」停止分发此证书", s.Config.Name)
		}
	}
	return nil
}

func validSourceCert(r CertRecord, name string) bool {
	dir := filepath.Dir(certRecordPath(name))
	return name == sanitizeSiteCertsName(name) && len(name) <= 128 && name == r.Name && len(r.Hosts) > 0 &&
		slices.Contains([]string{"public", "selfSigned", cloudflareOriginCertType}, r.CertType) &&
		privateProgramDirectory(filepath.Dir(dir), false) == nil && privateProgramDirectory(dir, false) == nil &&
		r.CertPath == filepath.Join(dir, "server.crt") && r.KeyPath == filepath.Join(dir, "server.key")
}

func validateClusterPair(pair clusterPair, hosts []string) (*x509.Certificate, error) {
	leaf, err := validateIssuedDNSCertificate(pair.Cert, pair.Key, hosts, time.Now())
	if err != nil {
		return nil, err
	}
	// A renewed key must not implicitly grant additional DNS/IP names.
	for _, name := range leaf.DNSNames {
		if !slices.ContainsFunc(hosts, func(h string) bool { return strings.EqualFold(h, name) }) {
			return nil, errors.New("证书包含未授权的域名")
		}
	}
	for _, ip := range leaf.IPAddresses {
		if !slices.ContainsFunc(hosts, func(h string) bool { return ip.Equal(net.ParseIP(h)) }) {
			return nil, errors.New("证书包含未授权的 IP 地址")
		}
	}
	return leaf, nil
}

func readClusterPair(dir string, hosts []string) (clusterPair, int64, error) {
	var pair clusterPair
	cert, _, err := readRegularFile(filepath.Join(dir, "server.crt"))
	if err != nil {
		return pair, 0, err
	}
	key, _, err := readRegularFile(filepath.Join(dir, "server.key"))
	if err != nil {
		return pair, 0, err
	}
	if len(cert)+len(key) > 64<<10 {
		return pair, 0, errors.New("证书文件超过集群分发大小上限")
	}
	pair = clusterPair{string(cert), string(key)}
	leaf, err := validateClusterPair(pair, hosts)
	if err != nil {
		return clusterPair{}, 0, err
	}
	return pair, leaf.NotAfter.Unix(), nil
}

// Refuse to follow a replaced record or changed domain set. Explicitly
// sharing a certificate is the only way to widen an existing grant.
func (p *clusterCert) source() (clusterPair, error) {
	r, err := readCertRecord(p.Name)
	if err != nil || !validSourceCert(r, p.Name) || len(p.Hosts) > 0 && !slices.Equal(p.Hosts, r.Hosts) {
		return clusterPair{}, errors.New("源证书已变更，请检查主节点并重新授权")
	}
	pair, expires, err := readClusterPair(filepath.Dir(r.CertPath), r.Hosts)
	if err != nil {
		return clusterPair{}, err
	}
	if r.IssuedDigest != "" && r.IssuedDigest != certificateDigest(pair.Cert) {
		return clusterPair{}, errors.New("源证书文件和签发记录不一致")
	}
	p.Hosts = r.Hosts
	p.Digest = certificateDigest(pair.Cert)
	p.Expires = expires
	p.AutoRenew = r.AutoRenewEnabled
	p.RenewDays = r.RenewBeforeDays
	if p.RenewDays == 0 {
		p.RenewDays = defaultRenewBeforeDays
	}
	p.Renewable = clusterRenewable(r)
	p.Problem = ""
	if r.LastRenewError != "" {
		p.Problem = "续期未完成，请在主节点检查"
	}
	return pair, nil
}

func clusterRenewable(r CertRecord) bool {
	return r.CertType == "public" && r.Settings != nil && r.Settings.Method == "dns" && r.Settings.Script == "" && len(r.Settings.Directories) == 0
}

// A member may request exactly the DNS names delegated by the primary.
// A literal wildcard does not authorize arbitrary sibling names.
func (s *clusterState) authorizeIssuance(r *clusterRequest) error {
	if !s.primary() || r.DNSAccount != "approved" || !certAccountID.MatchString(s.DNSProfile) {
		return errors.New("请先在主节点的集群设置中授权成员申请证书")
	}
	names, err := normalizeCertificateDNSNames(r.Domains, 100)
	if err != nil {
		return err
	}
	for _, name := range names {
		if !slices.Contains(s.Config.IssueDomains, name) {
			return errors.New("申请的域名不在主节点授权范围内")
		}
	}
	r.Domains, r.DNSAccount = names, s.DNSProfile
	return nil
}

// A first deployment may have been interrupted after a rename but before
// record.json. Reuse only the exact output from this cluster's journal.
func recoverableClusterDirectory(id, name string) bool {
	p, err := readFinalization(name)
	if err != nil || p == nil || p.ClusterID != id || p.Previous != "" || p.Issued == "" {
		return false
	}
	return matchesStagedCertificate(filepath.Dir(certRecordPath(name)), p.Issued, p.PrivateKey, true)
}

func matchesStagedCertificate(dir, digest, key string, allowCA bool) bool {
	if privateProgramDirectory(dir, false) != nil {
		return false
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if entry.IsDir() && strings.HasPrefix(entry.Name(), ".cert-stage-") {
			continue
		}
		file := entry.Name()
		if file != "server.crt" && file != "server.key" && !(allowCA && file == "ca.crt") {
			return false
		}
		data, _, err := readRegularFile(filepath.Join(dir, file))
		if err != nil || (file == "server.key" && string(data) != key) ||
			(file != "server.key" && certificateDigest(string(data)) != digest) {
			return false
		}
	}
	return true
}

func changeClusterCertificate(s *clusterState, r clusterRequest) (string, error) {
	c := &s.Config
	index := slices.IndexFunc(c.Certificates, func(p clusterCert) bool { return p.Name == r.Name })
	if r.Action == "unshare" {
		if index < 0 {
			return "", errors.New("证书未共享")
		}
		c.Certificates = slices.Delete(c.Certificates, index, index+1)
		return "停止分发 · " + r.Name, nil
	}
	if len(r.Name) > 128 || sanitizeSiteCertsName(r.Name) != r.Name {
		return "", errors.New("请使用字母、数字、点、下划线和短横线命名证书")
	}
	if index < 0 && len(c.Certificates) >= 32 {
		return "", errors.New("每个集群最多共享 32 张证书")
	}
	if len(r.Targets) > len(c.Nodes) {
		return "", errors.New("部署节点无效")
	}
	for i, id := range r.Targets {
		if _, ok := c.node(id); !ok || id == c.Primary || slices.Contains(r.Targets[:i], id) {
			return "", errors.New("请选择不同的成员节点")
		}
	}
	p := clusterCert{Name: r.Name, Targets: r.Targets}
	if index >= 0 {
		p = c.Certificates[index]
	} else {
		var err error
		p.ID, err = certificateID()
		if err != nil {
			return "", err
		}
	}
	action := "更新证书分发"
	switch r.Action {
	case "issue":
		if index >= 0 || r.DNSAccount == "" {
			return "", errors.New("请使用新证书名称并选择主节点 DNS 账户")
		}
		if _, err := managedDataDirectory(remoteDataDir(), dataLayout.Persistent.Certs, true); err != nil {
			return "", err
		}
		dir := filepath.Dir(certRecordPath(r.Name))
		if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
			if !recoverableClusterDirectory(c.ID, r.Name) {
				return "", errors.New("主节点已存在同名证书目录，请选择已有证书")
			}
		}
		req := managedCertRequest{Name: r.Name, Domains: r.Domains, CA: "letsencrypt", AutoRenewEnabled: true, RenewBeforeDays: r.RenewDays, clusterID: c.ID,
			Settings: certificateSettings{Method: "dns", KeyType: "EC256", DNSAccountID: r.DNSAccount}}
		if _, _, err := issueManagedLocked(context.Background(), req, CertRecord{}, true); err != nil {
			return "", err
		}
		action = "申请集群证书"
	case "renew":
		if index < 0 || !p.Renewable {
			return "", errors.New("请在主节点证书管理中操作")
		}
		previous, err := readCertRecord(p.Name)
		if err != nil || !validSourceCert(previous, p.Name) || !slices.Equal(p.Hosts, previous.Hosts) || !clusterRenewable(previous) {
			return "", errors.New("请核对主节点的续期配置")
		}
		if _, err = renewManagedCertificate(previous, true); err != nil {
			return "", err
		}
		action = "手动续期"
	case "share":
		p.Targets = r.Targets
	default:
		return "", errors.New("无效的证书操作")
	}
	if _, err := p.source(); err != nil {
		return "", err
	}
	if index < 0 {
		c.Certificates = append(c.Certificates, p)
	} else {
		c.Certificates[index] = p
	}
	return action + " · " + p.Name, nil
}

// Use a local, stable, cluster-scoped record. The primary cannot choose
// filesystem paths, installation scripts or a local automatic renewal job.
func clusterCopyName(id string, p clusterCert) string { return "cluster-" + id + "-" + p.ID }
func (p clusterCert) deployed(name string, r CertRecord) bool {
	return r.Name == name && r.CertType == "cluster" && r.ClusterSource == p.Name && r.IssuedDigest == p.Digest &&
		slices.Equal(r.Hosts, p.Hosts) && r.ExpiresAt != nil && *r.ExpiresAt == uint64(p.Expires)
}

func deployClusterPair(id string, p clusterCert, pair clusterPair) error {
	if !certificateIDPattern(id) || !certificateIDPattern(p.ID) || len(p.Hosts) == 0 || certificateDigest(pair.Cert) != p.Digest {
		return errors.New("集群证书校验失败")
	}
	leaf, err := validateClusterPair(pair, p.Hosts)
	if err != nil || p.Expires != leaf.NotAfter.Unix() {
		return errors.New("证书、私钥、域名或有效期不匹配")
	}
	lock, err := lockCertificateFiles(context.Background())
	if err != nil {
		return err
	}
	defer lock.Close()
	name := clusterCopyName(id, p)
	dir := filepath.Dir(certRecordPath(name))
	if _, err := managedDataDirectory(remoteDataDir(), dataLayout.Persistent.Certs, true); err != nil {
		return err
	}
	if err := privateProgramDirectory(dir, false); err == nil {
		prev, err := readCertRecord(name)
		if errors.Is(err, os.ErrNotExist) {
			if !matchesStagedCertificate(dir, p.Digest, pair.Key, false) {
				return errors.New("本机同名目录已被占用")
			}
		} else {
			if err != nil || prev.CertType != "cluster" || prev.Name != name {
				return errors.New("本机同名目录已被占用")
			}
			if old, _, err := readClusterPair(dir, p.Hosts); err == nil && old == pair && p.deployed(name, prev) {
				return nil
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	at := uint64(leaf.NotAfter.Unix())
	record := CertRecord{Name: name, ID: name, CertType: "cluster", ClusterSource: p.Name, IssuedDigest: p.Digest, Hosts: p.Hosts, CertDir: dir,
		CertPath: filepath.Join(dir, "server.crt"), KeyPath: filepath.Join(dir, "server.key"),
		ExpiresAt: &at, IssuedAt: uint64(leaf.NotBefore.Unix()), UpdatedAt: uint64(time.Now().Unix())}
	return deployManagedCertificate(mustNginxPaths(), record, pair.Cert, pair.Key, "")
}

func (st clusterStore) bundle(s *clusterState, target string) (*clusterBundle, error) {
	if !s.primary() || target == s.Local {
		return nil, errors.New("分发角色错误")
	}
	if _, ok := s.Config.node(target); !ok {
		return nil, errors.New("成员已移除")
	}
	b := &clusterBundle{Config: s.Config, Pairs: map[string]clusterPair{}}
	for _, p := range s.Config.Certificates {
		if !slices.Contains(p.Targets, target) {
			continue
		}
		digest := p.Digest
		pair, err := p.source()
		if err == nil && digest == p.Digest {
			b.Pairs[p.ID] = pair
		}
	}
	return b, nil
}
func (st clusterStore) apply(s *clusterState, b *clusterBundle) (*clusterReceipt, error) {
	if s.primary() || b == nil || b.Config.ID != s.Config.ID || b.Config.Revision < s.Config.Revision || b.Config.Primary != s.Config.Primary || b.Config.Revision == 0 {
		return nil, errors.New("过期或不匹配的集群配置")
	}
	for _, id := range []string{s.Local, s.Config.Primary} {
		prev, _ := s.Config.node(id)
		next, ok := b.Config.node(id)
		if !ok || prev != next {
			return nil, errors.New("节点身份发生变化，请重新配对")
		}
	}
	if len(b.Config.Certificates) > 32 || len(b.Config.Nodes) > 32 || len(b.Config.Users) > 128 {
		return nil, errors.New("集群配置超过限制")
	}
	if b.Config.Revision == s.Config.Revision && !reflect.DeepEqual(b.Config, s.Config) {
		return nil, errors.New("相同版本的集群配置内容不一致")
	}
	// Persist the new revision before touching files. A crash cannot make
	// an older delivery replace a newer deployment.
	s.Config = b.Config
	s.Pending = false
	receipt := clusterReceipt{Revision: b.Config.Revision, At: time.Now().Unix(), Applied: map[string]string{}, Error: "等待部署"}
	s.Receipts[s.Local] = receipt
	if err := st.save(s); err != nil {
		return nil, err
	}
	receipt.Error = ""
	for _, p := range b.Config.Certificates {
		if !slices.Contains(p.Targets, s.Local) {
			continue
		}
		if err := deployClusterPair(b.Config.ID, p, b.Pairs[p.ID]); err != nil {
			receipt.Error = "部分证书未部署，请检查成员任务记录"
			s.event("系统", fmt.Sprintf("%s 部署失败 · %s", p.Name, err))
			continue
		}
		receipt.Applied[p.ID] = p.Digest
	}
	s.Receipts[s.Local] = receipt
	s.Receipts[s.Config.Primary] = clusterReceipt{Revision: b.Config.Revision, At: receipt.At}
	s.event("主节点", fmt.Sprintf("收到配置 v%d · 已部署 %d 张证书", b.Config.Revision, len(receipt.Applied)))
	return &receipt, st.save(s)
}

func (st clusterStore) pull(s *clusterState, actor string, signed *signedClusterRequest) error {
	leader, _ := s.Config.node(s.Config.Primary)
	response, err := st.call(s, leader, clusterPacket{Kind: "fetch", Request: signed})
	if err == nil {
		var receipt *clusterReceipt
		receipt, err = st.apply(s, response.Bundle)
		if err == nil {
			_, ackErr := st.call(s, leader, clusterPacket{Kind: "ack", Receipt: receipt})
			if receipt.Error != "" {
				err = errors.New(receipt.Error)
			} else if ackErr != nil {
				s.event(actor, "已部署，主节点未确认回执")
				return st.save(s)
			}
		}
	}
	if err != nil {
		s.event(actor, "拉取未完成，保留现有证书 · "+err.Error())
		return errors.Join(err, st.save(s))
	}
	return nil
}

// A peer can only report its own assigned resources for the current revision.
func (s *clusterState) recordReceipt(id string, r *clusterReceipt) error {
	node, member := s.Config.node(id)
	if !s.primary() || !member || id == s.Local || r == nil || r.Revision != s.Config.Revision {
		return errors.New("部署回执已过期或节点已移除")
	}
	rec := clusterReceipt{Revision: r.Revision, At: time.Now().Unix(), Applied: map[string]string{}}
	for _, p := range s.Config.Certificates {
		if !slices.Contains(p.Targets, id) {
			continue
		}
		if r.Applied[p.ID] == p.Digest {
			rec.Applied[p.ID] = p.Digest
		} else {
			rec.Error = "部分证书未部署，请检查成员任务记录"
		}
	}
	s.Receipts[id] = rec
	msg := "已确认部署"
	if rec.Error != "" {
		msg = rec.Error
	}
	s.event(node.Name, msg)
	return nil
}

func (st clusterStore) distribute(s *clusterState, force bool, actor string) error {
	if !s.primary() {
		return errors.New("仅主节点可分发")
	}
	dirty := false
	for i, p := range s.Config.Certificates {
		next := p
		if _, err := next.source(); err != nil {
			next.Problem = "源证书不可用，请检查主节点"
		}
		if next.Digest != p.Digest || next.Problem != p.Problem || next.AutoRenew != p.AutoRenew || next.RenewDays != p.RenewDays || next.Renewable != p.Renewable {
			s.Config.Certificates[i] = next
			dirty = true
		}
	}
	if dirty {
		s.Config.Revision++
		s.event(actor, "更新共享证书状态")
		if err := st.save(s); err != nil {
			return err
		}
	}
	for _, n := range s.Config.Nodes {
		previous := s.Receipts[n.ID]
		if n.ID == s.Local || (!force && previous.Revision == s.Config.Revision && previous.Error == "") {
			continue
		}
		bundle, err := st.bundle(s, n.ID)
		if err != nil {
			return err
		}
		result, err := st.call(s, n, clusterPacket{Kind: "apply", Bundle: bundle})
		if err != nil || s.recordReceipt(n.ID, result.Receipt) != nil {
			previous.Applied = nil
			previous.Error = "等待节点确认"
			if err != nil {
				previous.Error = err.Error()
			}
			s.Receipts[n.ID] = previous
			s.event(actor, n.Name+" · "+previous.Error)
		}
		if err := st.save(s); err != nil {
			return err
		}
	}
	return nil
}

func clusterPullDue(s *clusterState, now time.Time) bool {
	if s.primary() || s.Pending {
		return false
	}
	own := s.Receipts[s.Local]
	if own.Error != "" || own.Revision != s.Config.Revision {
		return true
	}
	for _, p := range s.Config.Certificates {
		if !slices.Contains(p.Targets, s.Local) {
			continue
		}
		if own.Applied[p.ID] != p.Digest {
			return true
		}
		name := clusterCopyName(s.Config.ID, p)
		if record, err := readCertRecord(name); err != nil || !p.deployed(name, record) {
			return true
		}
		if pair, _, err := readClusterPair(filepath.Dir(certRecordPath(name)), p.Hosts); err != nil || certificateDigest(pair.Cert) != p.Digest {
			return true
		}
		if p.AutoRenew && !now.Before(time.Unix(p.Expires, 0).Add(-time.Duration(p.RenewDays)*24*time.Hour+24*time.Hour)) {
			return true
		}
	}
	return false
}

// Called after a successful interactive commit, outside the certificate
// lock. A failed distribution must not turn issuance into a failed order.
func notifyClusterCert(name string) {
	notifyOtherClusters(name, "")
}

func notifyOtherClusters(name, skip string) {
	st, err := openClusters(false)
	if err != nil {
		return
	}
	entries, err := os.ReadDir(st.dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		id, ok := strings.CutSuffix(e.Name(), ".json")
		if !ok || id == skip || !certificateIDPattern(id) {
			continue
		}
		s, err := st.read(id)
		if err == nil && s.primary() && slices.ContainsFunc(s.Config.Certificates, func(p clusterCert) bool { return p.Name == name }) {
			// Do not consume the interactive certificate command's SSH
			// timeout waiting on other machines. This one-shot worker reads
			// current data under the cluster lock. The daily task also
			// detects outstanding changes if startup or delivery fails.
			cmd := exec.Command(remoteHelperPath, "cluster", "reconcile", id)
			cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
			if cmd.Start() == nil {
				_ = cmd.Process.Release()
			}
		}
	}
}

// Run from the existing daily renewal task. Healthy replicas make no calls.
func reconcileClusters() error {
	if _, err := os.Lstat(filepath.Join(remoteDataDir(), dataLayout.Persistent.Clusters)); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	st, err := openClusters(false)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(st.dir)
	if err != nil {
		return err
	}
	var failures []error
	for _, e := range entries {
		id, ok := strings.CutSuffix(e.Name(), ".json")
		if !ok || !certificateIDPattern(id) {
			continue
		}
		if err := st.reconcile(id); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}
func (st clusterStore) reconcile(id string) error {
	lock, err := st.lock(id)
	if err != nil {
		return err
	}
	defer lock.Close()
	s, err := st.read(id)
	if err != nil {
		return err
	}
	if s.primary() {
		return st.distribute(s, false, "自动续期")
	}
	if clusterPullDue(s, time.Now()) {
		return st.pull(s, "到期检查", nil)
	}
	return nil
}
