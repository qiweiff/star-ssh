package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/acme"
	"golang.org/x/crypto/ssh"
)

func clusterKey(t *testing.T) (string, ed25519.PrivateKey) {
	t.Helper()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(pub), key
}
func clusterTestStore(t *testing.T) clusterStore {
	t.Helper()
	dir := t.TempDir()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	host, err := ssh.NewPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "host.pub")
	if err = os.WriteFile(file, ssh.MarshalAuthorizedKey(host), 0600); err != nil {
		t.Fatal(err)
	}
	return clusterStore{dir: dir, sshDir: filepath.Join(dir, "ssh"), hostFile: file, schedule: func() error { return nil },
		call: func(*clusterState, clusterNode, clusterPacket) (clusterResponse, error) {
			t.Fatal("unexpected SSH request")
			return clusterResponse{}, nil
		}}
}

func TestClusterUserSignatureAndRevocation(t *testing.T) {
	actor, key := clusterKey(t)
	sign := func(when int64) signedClusterRequest {
		b, err := json.Marshal(map[string]any{"time": when, "request": clusterRequest{Action: "list"}})
		if err != nil {
			t.Fatal(err)
		}
		return signedClusterRequest{Actor: actor, Body: b, Signature: ed25519.Sign(key, append([]byte("StarSSH cluster v1\n"), b...))}
	}
	m := sign(time.Now().Unix())
	if r, err := m.verify(); err != nil || r.Action != "list" {
		t.Fatal(r, err)
	}
	m.Body[1] ^= 1
	if _, err := m.verify(); err == nil {
		t.Fatal("mutated payload accepted")
	}
	if _, err := sign(time.Now().Unix() - 3600).verify(); err == nil {
		t.Fatal("stale action accepted")
	}
	st := clusterTestStore(t)
	id, _ := certificateID()
	n, err := st.initialize(clusterRequest{Action: "create", ID: id, Name: "demo", Node: clusterNode{Name: "A", Host: "node-a", Port: 22}, User: clusterUser{Name: "admin"}}, actor)
	if err != nil {
		t.Fatal(err)
	}
	reader, _ := clusterKey(t)
	user := clusterUser{Name: "reader", PublicKey: reader, Role: "viewer"}
	grant := clusterRequest{Action: "user", ID: id, Revision: 1, User: user}
	if _, err = st.execute(m, grant, ""); err != nil {
		t.Fatal(err)
	}
	if _, err = st.execute(m, grant, ""); err == nil {
		t.Fatal("stale revision accepted")
	}
	if _, err = st.execute(m, clusterRequest{Action: "revoke", ID: id, Revision: 2, User: clusterUser{PublicKey: actor}}, ""); err == nil {
		t.Fatal("last admin removed")
	}
	if _, err = st.execute(signedClusterRequest{Actor: reader}, clusterRequest{Action: "sync", ID: id, Revision: 2}, ""); err == nil {
		t.Fatal("viewer triggered sync")
	}
	if _, err = st.execute(m, clusterRequest{Action: "catalog", ID: id}, strings.Repeat("b", 32)); err == nil {
		t.Fatal("unknown node forwarded a request")
	}
	views, err := st.list(reader)
	if err != nil || len(views.Items) != 1 || views.Items[0].Local != n.ID {
		t.Fatal(views, err)
	}
	data, _ := json.Marshal(views)
	if bytes.Contains(data, []byte("privateKey")) {
		t.Fatal("secret key exposed")
	}
	if err := os.WriteFile(st.path(strings.Repeat("5", 32)), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if views, err = st.list(reader); err != nil || len(views.Items) != 1 || views.Unreadable != 1 {
		t.Fatal("corrupt cluster blocked healthy clusters", err)
	}
	grant.Action = "revoke"
	grant.Revision = 2
	if _, err = st.execute(m, grant, ""); err != nil {
		t.Fatal(err)
	}
	if views, err = st.list(reader); err != nil || len(views.Items) != 0 {
		t.Fatal("revoked user still authorized")
	}
}

func TestClusterDNSDelegation(t *testing.T) {
	isolateCertData(t)
	st := clusterTestStore(t)
	st.dir = filepath.Join(remoteDataDir(), dataLayout.Persistent.Clusters)
	if err := os.Mkdir(st.dir, 0700); err != nil {
		t.Fatal(err)
	}
	actor, _ := clusterKey(t)
	id, _ := certificateID()
	if _, err := st.initialize(clusterRequest{Action: "create", ID: id, Name: "demo", Node: clusterNode{Name: "A", Host: "a", Port: 22}, User: clusterUser{Name: "admin"}}, actor); err != nil {
		t.Fatal(err)
	}
	profiles, err := changeCertAccount("save", certAccount{certAccountInfo: certAccountInfo{Name: "private label", Kind: "dns", Provider: "alidns"}, AccessID: "private-access", Secret: "private-credential"})
	if err != nil || len(profiles) != 1 {
		t.Fatal(err)
	}
	m := signedClusterRequest{Actor: actor}
	grant := clusterRequest{ID: id, Action: "grantDNS", Revision: 1, Domains: []string{"edge.example.test", "*.example.test"}, DNSAccount: profiles[0].ID}
	if _, err := st.execute(m, grant, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := changeCertAccount("delete", certAccount{certAccountInfo: profiles[0]}); err == nil {
		t.Fatal("deleted delegated profile")
	}
	s, err := st.read(id)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(s.clusterView)
	if bytes.Contains(data, []byte(profiles[0].ID)) || bytes.Contains(data, []byte("private-")) || bytes.Contains(data, []byte("private label")) {
		t.Fatal("issuer profile visible to member")
	}
	req := clusterRequest{Action: "issue", DNSAccount: "approved", Domains: []string{"EDGE.EXAMPLE.test.", "*.example.test"}}
	if err := s.authorizeIssuance(&req); err != nil || req.DNSAccount != profiles[0].ID || req.Domains[0] != "edge.example.test" {
		t.Fatal("allowed names", err)
	}
	if err := s.authorizeIssuance(&req); err == nil {
		t.Fatal("member chose local DNS account")
	}
	req.DNSAccount = "approved"
	req.Domains = []string{"edge.example.test", "another.example.test"}
	if err := s.authorizeIssuance(&req); err == nil {
		t.Fatal("unauthorized SAN")
	}
	if _, err := st.execute(m, clusterRequest{ID: id, Action: "grantDNS", Revision: 2}, ""); err != nil {
		t.Fatal(err)
	}
	s, err = st.read(id)
	req.Domains = []string{"edge.example.test"}
	if err != nil || s.authorizeIssuance(&req) == nil || len(s.Config.IssueDomains) != 0 || s.DNSProfile != "" {
		t.Fatal("delegation not revoked", err)
	}
	if _, err := changeCertAccount("delete", certAccount{certAccountInfo: profiles[0]}); err != nil {
		t.Fatal("unused profile could not be deleted", err)
	}
}

func TestClusterPairingAndIsolation(t *testing.T) {
	actor, _ := clusterKey(t)
	a, b := clusterTestStore(t), clusterTestStore(t)
	for i := 0; i < 2; i++ {
		id, _ := certificateID()
		create := clusterRequest{Action: "create", ID: id, Name: "demo", Node: clusterNode{Name: "A", Host: "a", Port: 22}, User: clusterUser{Name: "admin"}}
		leader, err := a.initialize(create, actor)
		if err != nil {
			t.Fatal(err)
		}
		create.Action = "prepare"
		create.Node = clusterNode{Name: "B", Host: "b", Port: 22}
		create.Leader = leader
		node, err := b.initialize(create, actor)
		if err != nil {
			t.Fatal(err)
		}
		retry, err := b.initialize(create, actor)
		if err != nil || retry != node {
			t.Fatal("cannot retry pending pair", err)
		}
		other, _ := clusterKey(t)
		if _, err = b.initialize(create, other); err == nil {
			t.Fatal("foreign pairing reused")
		}
		keys := filepath.Join(b.sshDir, "authorized_keys")
		content, err := os.ReadFile(keys)
		if err != nil || strings.Count(string(content), "restrict,command=") != i+1 {
			t.Fatal("bad forced commands", err)
		}
		if _, err = clusterAuthorization("bad id", node); err == nil {
			t.Fatal("invalid forced command")
		}
		if i == 1 {
			st, err := b.read(id)
			if err != nil {
				t.Fatal(err)
			}
			if err = b.disconnect(st); err != nil {
				t.Fatal(err)
			}
			content, err = os.ReadFile(keys)
			if err != nil || strings.Contains(string(content), id) || strings.Count(string(content), "restrict,command=") != 1 {
				t.Fatal("unrelated trust changed")
			}
		}
	}
}

func clusterTestPair(t *testing.T, extra ...string) clusterPair {
	t.Helper()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "demo.test"},
		DNSNames: append([]string{"demo.test"}, extra...), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(60 * 24 * time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	pk, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return clusterPair{pemEncodeChain([][]byte{der}), string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pk}))}
}

func TestClusterScopedDeploymentAndRecovery(t *testing.T) {
	isolateCertData(t)
	st := clusterTestStore(t)
	st.dir = filepath.Join(remoteDataDir(), dataLayout.Persistent.Clusters)
	if err := os.Mkdir(st.dir, 0700); err != nil {
		t.Fatal(err)
	}
	actor, _ := clusterKey(t)
	id, _ := certificateID()
	n, err := st.initialize(clusterRequest{Action: "create", ID: id, Name: "demo", Node: clusterNode{Name: "A", Host: "a", Port: 22}, User: clusterUser{Name: "admin"}}, actor)
	if err != nil {
		t.Fatal(err)
	}
	s, err := st.read(id)
	if err != nil {
		t.Fatal(err)
	}
	s.Config.Nodes = append(s.Config.Nodes, clusterNode{ID: "B"}, clusterNode{ID: "C"})
	pair := clusterTestPair(t)
	dir := filepath.Dir(certRecordPath("demo"))
	r := CertRecord{Name: "demo", CertType: "public", CertDir: dir, CertPath: filepath.Join(dir, "server.crt"), KeyPath: filepath.Join(dir, "server.key"), Hosts: []string{"demo.test"}, Settings: &certificateSettings{Method: "dns", Script: "private-script", DNSAccountID: "private-account"}}
	if err = writeCertRecord(r); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(r.CertPath, []byte(pair.Cert), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(r.KeyPath, []byte(pair.Key), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = validateClusterPair(clusterTestPair(t, "unshared.test"), r.Hosts); err == nil {
		t.Fatal("wider names accepted")
	}
	r.IssuedDigest = "stale"
	if err = writeCertRecord(r); err != nil {
		t.Fatal(err)
	}
	if _, err = changeClusterCertificate(s, clusterRequest{Action: "share", Name: r.Name}); err == nil {
		t.Fatal("partial update exposed to members")
	}
	r.IssuedDigest = certificateDigest(pair.Cert)
	if err = writeCertRecord(r); err != nil {
		t.Fatal(err)
	}
	if _, err = changeClusterCertificate(s, clusterRequest{Action: "share", Name: r.Name, Targets: []string{"B"}}); err != nil {
		t.Fatal(err)
	}
	p := s.Config.Certificates[0]
	if err = st.save(s); err != nil {
		t.Fatal(err)
	}
	if err = deleteCertRecord(r.Name); err == nil || !strings.Contains(err.Error(), "停止分发") {
		t.Fatal("shared record deleted", err)
	}
	if _, err = deleteCertDir(dir); err == nil || !strings.Contains(err.Error(), "停止分发") {
		t.Fatal("shared key deleted", err)
	}
	if p.Renewable {
		t.Fatal("must not run local deployment scripts via forwarded renewals")
	}
	allowed, err := st.bundle(s, "B")
	if err != nil || allowed.Pairs[p.ID] != pair {
		t.Fatal("missing grant")
	}
	denied, err := st.bundle(s, "C")
	if err != nil || len(denied.Pairs) != 0 {
		t.Fatal("unassigned key")
	}
	data, _ := json.Marshal(denied)
	for _, secret := range []string{"private-script", "private-account", "PRIVATE KEY", "privateKey"} {
		if bytes.Contains(data, []byte(secret)) {
			t.Fatal("secret in replica")
		}
	}
	if _, err = st.bundle(s, "deleted"); err == nil {
		t.Fatal("unknown peer")
	}
	local := clusterCopyName(id, p)
	target := filepath.Dir(certRecordPath(local))
	if err = os.MkdirAll(target, 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(target, "server.crt"), []byte("other"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = deployClusterPair(id, p, pair); err == nil {
		t.Fatal("adopted unrelated directory")
	}
	if err = os.WriteFile(filepath.Join(target, "server.crt"), []byte(pair.Cert), 0600); err != nil {
		t.Fatal(err)
	}
	if err = deployClusterPair(id, p, pair); err != nil {
		t.Fatal("partial first deployment prevented retry", err)
	}
	old, err := readCertRecord(local)
	if err != nil {
		t.Fatal(err)
	}
	old.IssuedDigest = "stale"
	if err = writeCertRecord(old); err != nil {
		t.Fatal(err)
	}
	if err = deployClusterPair(id, p, pair); err != nil {
		t.Fatal(err)
	}
	if repaired, err := readCertRecord(local); err != nil || !p.deployed(local, repaired) {
		t.Fatal("partial replacement reported as committed", err)
	}
	if err = deployClusterPair(id, p, clusterTestPair(t)); err == nil {
		t.Fatal("wrong digest accepted")
	}
	if err = deleteCertRecord(local); err == nil {
		t.Fatal("detached managed record")
	}
	copyOnB := &clusterState{clusterView: clusterView{Config: s.Config, Local: "B", Receipts: map[string]clusterReceipt{"B": {Revision: s.Config.Revision, Applied: map[string]string{p.ID: p.Digest}}}}}
	if clusterPullDue(copyOnB, time.Now()) {
		t.Fatal("healthy idle node would contact primary")
	}
	copyOnB.Config.Certificates[0].AutoRenew = true
	if !clusterPullDue(copyOnB, time.Unix(p.Expires, 0).Add(-time.Hour)) {
		t.Fatal("missed renewal deadline ignored")
	}
	if err = os.Remove(filepath.Join(target, "server.key")); err != nil {
		t.Fatal(err)
	}
	if !clusterPullDue(copyOnB, time.Now()) {
		t.Fatal("missing private key not noticed")
	}
	if err = deployClusterPair(id, p, pair); err != nil {
		t.Fatal(err)
	}
	if _, err = st.apply(copyOnB, &clusterBundle{Config: clusterConfig{ID: id, Primary: n.ID}}); err == nil {
		t.Fatal("stale replica accepted")
	}
	stale := s.Config
	stale.Name = "different"
	if _, err = st.apply(copyOnB, &clusterBundle{Config: stale}); err == nil {
		t.Fatal("forked revision accepted")
	}
	if err = s.recordReceipt("B", &clusterReceipt{Revision: 0}); err == nil {
		t.Fatal("accepted stale receipt")
	}
	if err = s.recordReceipt("B", &clusterReceipt{Revision: s.Config.Revision}); err != nil || s.Receipts["B"].Error == "" {
		t.Fatal("unverified delivery treated as successful")
	}
	calls := 0
	st.call = func(_ *clusterState, node clusterNode, _ clusterPacket) (clusterResponse, error) {
		calls++
		if node.ID == "B" {
			return clusterResponse{}, errors.New("offline")
		}
		return clusterResponse{Receipt: &clusterReceipt{Revision: s.Config.Revision}}, nil
	}
	if err = st.distribute(s, false, "admin"); err != nil || calls != 2 || s.Receipts["B"].Error == "" {
		t.Fatal("partial delivery", calls, err)
	}
	if err = st.distribute(s, false, "admin"); err != nil || calls != 3 {
		t.Fatal("retried healthy members", calls, err)
	}
}

type interruptedOrder struct {
	ready                  bool
	submissions, downloads int
}

func (c *interruptedOrder) WaitOrder(context.Context, string) (*acme.Order, error) {
	if c.ready {
		return &acme.Order{Status: acme.StatusReady, FinalizeURL: "https://demo.test/finalize"}, nil
	}
	return &acme.Order{Status: acme.StatusValid, CertURL: "https://demo.test/certificate"}, nil
}
func (c *interruptedOrder) FetchCert(context.Context, string, bool) ([][]byte, error) {
	c.downloads++
	return [][]byte{{1}}, nil
}
func (c *interruptedOrder) CreateOrderCert(context.Context, string, []byte, bool) ([][]byte, string, error) {
	c.submissions++
	return nil, "", context.DeadlineExceeded
}
func TestResumeInterruptedIssuanceUsesOriginalKey(t *testing.T) {
	isolateCertData(t)
	path := finalizationPath("demo")
	if err := os.MkdirAll(filepath.Dir(filepath.Dir(path)), 0700); err != nil {
		t.Fatal(err)
	}
	expected := pendingFinalization{Order: "https://demo.test/order/1", Account: "account1", Hosts: []string{"demo.test"}, KeyType: "EC256"}
	c := &interruptedOrder{ready: true}
	p := expected
	if _, _, err := p.finish(context.Background(), c, path); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	pending, err := loadFinalization("demo", expected)
	if err != nil || pending.PrivateKey == "" || pending.PrivateKey != p.PrivateKey {
		t.Fatal("did not preserve issuance key", err)
	}
	c.ready = false
	if _, key, err := pending.finish(context.Background(), c, path); err != nil || key != p.PrivateKey || c.submissions != 1 || c.downloads != 1 {
		t.Fatal("duplicate finalization", err)
	}
	expected.ClusterID = "other"
	if _, err := loadFinalization("demo", expected); err == nil {
		t.Fatal("wrong cluster")
	}
	expected.ClusterID, expected.Account = "", "other"
	if _, err := loadFinalization("demo", expected); err == nil {
		t.Fatal("wrong account")
	}
}

func TestClusterPartialPublishAndStaleJournal(t *testing.T) {
	isolateCertData(t)
	id, _ := certificateID()
	dir := filepath.Dir(certRecordPath("demo"))
	pair := clusterTestPair(t)
	p := pendingFinalization{Order: "order", Account: "account", ClusterID: id, DNSProfile: "dns-id", ACMEProfile: "acme-id",
		PrivateKey: pair.Key, CSR: []byte("csr"), Hosts: []string{"demo.test"}, Issued: certificateDigest(pair.Cert)}
	for _, path := range []string{dir, filepath.Dir(finalizationDir())} {
		if err := os.MkdirAll(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.save(finalizationPath("demo")); err != nil {
		t.Fatal(err)
	}
	for _, account := range []string{p.DNSProfile, p.ACMEProfile} {
		if err := checkPendingAccountReferences(account); err == nil {
			t.Fatal("unprotected account")
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "server.crt"), []byte(pair.Cert), 0600); err != nil {
		t.Fatal(err)
	}
	if !recoverableClusterDirectory(id, "demo") || recoverableClusterDirectory("different", "demo") {
		t.Fatal("incorrect directory ownership")
	}
	if err := os.WriteFile(filepath.Join(dir, "server.key"), []byte(pair.Key), 0600); err != nil {
		t.Fatal(err)
	}
	r := CertRecord{CertType: "public", Name: "demo", Hosts: p.Hosts, UpdatedAt: 123}
	if err := writeCertRecord(r); err != nil {
		t.Fatal(err)
	}
	if recoverableClusterDirectory(id, "demo") {
		t.Fatal("cannot adopt an existing record")
	}
	expected := p
	expected.ClusterID = "" // Local recovery after dissolving the cluster.
	expected.Previous, _ = currentCertificateDigest("demo")
	if pending, err := loadFinalization("demo", expected); err != nil || pending == nil {
		t.Fatal("incomplete deployment considered committed", err)
	}
	r.IssuedDigest, r.UpdatedAt = p.Issued, 234
	if err := writeCertRecord(r); err != nil {
		t.Fatal(err)
	}
	if pending, err := loadFinalization("demo", expected); err != nil || pending != nil {
		t.Fatal("committed deployment blocked next renewal", err)
	}
	if _, err := os.Stat(finalizationPath("demo")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("journal not cleared")
	}
}

func TestRemovingLastOfflineMemberRecordsCleanup(t *testing.T) {
	st := clusterTestStore(t)
	id, _ := certificateID()
	actor, _ := clusterKey(t)
	if _, err := st.initialize(clusterRequest{Action: "create", ID: id, Name: "demo", Node: clusterNode{Name: "A", Host: "a", Port: 22}, User: clusterUser{Name: "admin"}}, actor); err != nil {
		t.Fatal(err)
	}
	s, err := st.read(id)
	if err != nil {
		t.Fatal(err)
	}
	key, _ := clusterKey(t)
	member := clusterNode{ID: strings.Repeat("a", 32), Name: "B", PublicKey: key}
	s.Config.Nodes = append(s.Config.Nodes, member)
	st.call = func(_ *clusterState, _ clusterNode, _ clusterPacket) (clusterResponse, error) {
		return clusterResponse{}, errors.New("offline")
	}
	if err = st.mutate(s, clusterRequest{Action: "remove", Target: member.ID}, "admin"); err == nil {
		t.Fatal("silent cleanup failure")
	}
	s, err = st.read(id)
	if err != nil || len(s.Config.Nodes) != 1 || !strings.Contains(s.Events[0].Message, member.ID) {
		t.Fatal("lost removal audit", err)
	}
}
