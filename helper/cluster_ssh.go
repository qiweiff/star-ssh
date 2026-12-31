package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/crypto/ssh"
)

const maxClusterPacket = 6 << 20

type clusterPacket struct {
	Kind    string                `json:"kind"`
	Bundle  *clusterBundle        `json:"bundle,omitempty"`
	Receipt *clusterReceipt       `json:"receipt,omitempty"`
	Request *signedClusterRequest `json:"request,omitempty"`
}
type clusterResponse struct {
	Peer    string          `json:"peer,omitempty"`
	Bundle  *clusterBundle  `json:"bundle,omitempty"`
	Receipt *clusterReceipt `json:"receipt,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   string          `json:"error,omitempty"`
}

func checkNode(n clusterNode) error {
	if !certificateIDPattern(n.ID) || !validClusterName(n.Name) || n.Port == 0 || !validClusterName(n.Host) || strings.ContainsAny(n.Host, " /@[]") {
		return errors.New("请检查节点名称、SSH 地址和端口")
	}
	if _, err := clusterPublicKey(n.PublicKey); err != nil {
		return err
	}
	_, err := parseHostKey(n.HostKey)
	return err
}

func (st clusterStore) hostKey() (string, error) {
	b, _, err := readRegularFile(st.hostFile)
	if err != nil {
		return "", errors.New("无法读取服务器的 Ed25519 SSH 主机公钥")
	}
	key, _, _, _, err := ssh.ParseAuthorizedKey(b)
	if err != nil || key.Type() != ssh.KeyAlgoED25519 {
		return "", errors.New("SSH 主机公钥无效")
	}
	return base64.StdEncoding.EncodeToString(key.Marshal()), nil
}
func parseHostKey(encoded string) (ssh.PublicKey, error) {
	data, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err == nil && base64.StdEncoding.EncodeToString(data) == encoded {
		if key, err := ssh.ParsePublicKey(data); err == nil && key.Type() == ssh.KeyAlgoED25519 {
			return key, nil
		}
	}
	return nil, errors.New("SSH 主机密钥无效")
}

func clusterAuthorization(id string, n clusterNode) (string, error) {
	if !certificateIDPattern(id) || !certificateIDPattern(n.ID) {
		return "", errors.New("无效的集群标识")
	}
	key, err := clusterPublicKey(n.PublicKey)
	if err != nil {
		return "", err
	}
	pub, err := ssh.NewPublicKey(key)
	if err != nil {
		return "", err
	}
	// Both IDs are fixed-size hex strings. Never interpolate a user-supplied
	// command or address, including SSH_ORIGINAL_COMMAND.
	return fmt.Sprintf(`restrict,command="%s cluster peer %s %s" %s starssh-cluster-%s-%s`,
		remoteHelperPath, id, n.ID, strings.TrimSpace(string(ssh.MarshalAuthorizedKey(pub))), id, n.ID), nil
}

func (st clusterStore) authorize(id string, n clusterNode, enable bool) error {
	line, err := clusterAuthorization(id, n)
	if err != nil {
		return err
	}
	if err = privateProgramDirectory(st.sshDir, enable); err != nil {
		if !enable && errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	// Use the same directory lock as ssh_management/authorized_keys.sh.
	lock, err := os.Open(st.sshDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return errors.New("正在更新 SSH 授权，请重试")
	}
	path := filepath.Join(st.sshDir, "authorized_keys")
	if info, err := os.Lstat(path); err == nil && info.Size() > 262144 {
		return errors.New("SSH 公钥文件超出大小限制")
	}
	data, mode, err := readRegularFile(path)
	missing := errors.Is(err, os.ErrNotExist)
	if err != nil && !missing {
		return err
	}
	if !missing {
		info, err := os.Lstat(path)
		if err != nil || !trustedProgramOwner(info) || mode&0022 != 0 {
			return errors.New("请先检查 authorized_keys 的所有者和写入权限")
		}
	}
	lines := strings.SplitAfter(string(data), "\n")
	matches := func(v string) bool { return strings.TrimSuffix(v, "\n") == line }
	found := slices.ContainsFunc(lines, matches)
	if enable == found {
		return nil
	}
	var next string
	if enable {
		next = string(data)
		if next != "" && !strings.HasSuffix(next, "\n") {
			next += "\n"
		}
		next += line + "\n"
	} else {
		next = strings.Join(slices.DeleteFunc(lines, matches), "")
	}
	current, _, err := readRegularFile(path)
	if !(missing && errors.Is(err, os.ErrNotExist)) && (err != nil || missing || !bytes.Equal(current, data)) {
		return errors.New("authorized_keys 已变更，请重试")
	}
	if len(next) > 262144 {
		return errors.New("SSH 公钥文件超出大小限制")
	}
	if missing {
		return writeAtomicFile(path, []byte(next), 0600)
	}
	stage, err := stageFile(st.sshDir, []byte(next))
	if err != nil {
		return err
	}
	defer os.Remove(stage)
	if err := exec.Command("cp", "--attributes-only", "--preserve=all", "--", path, stage).Run(); err != nil {
		return errors.New("无法保留 SSH 公钥文件属性，请检查 GNU cp")
	}
	if err = os.Chmod(stage, 0600); err != nil {
		return err
	}
	return os.Rename(stage, path)
}

func callClusterPeer(s *clusterState, n clusterNode, p clusterPacket) (clusterResponse, error) {
	var out clusterResponse
	host, err := parseHostKey(n.HostKey)
	if err != nil {
		return out, err
	}
	signer, err := ssh.NewSignerFromKey(ed25519.PrivateKey(s.PrivateKey))
	if err != nil {
		return out, err
	}
	address := net.JoinHostPort(n.Host, strconv.Itoa(int(n.Port)))
	conn, err := net.DialTimeout("tcp", address, 6*time.Second)
	if err != nil {
		return out, errors.New("无法连接节点 SSH，请检查节点地址和端口")
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(12 * time.Second))
	c, ch, req, err := ssh.NewClientConn(conn, address, &ssh.ClientConfig{
		User: "root", HostKeyAlgorithms: []string{host.Type()}, HostKeyCallback: ssh.FixedHostKey(host), Auth: []ssh.AuthMethod{ssh.PublicKeys(signer)},
	})
	if err != nil {
		return out, errors.New("节点 SSH 主机密钥核对或集群公钥认证失败")
	}
	client := ssh.NewClient(c, ch, req)
	defer client.Close()
	session, err := client.NewSession()
	if err != nil {
		return out, errors.New("无法建立节点会话")
	}
	defer session.Close()
	payload, err := json.Marshal(p)
	if err != nil || len(payload) > maxClusterPacket {
		return out, errors.New("集群请求过大")
	}
	session.Stdin = bytes.NewReader(payload)
	stdout, err := session.StdoutPipe()
	if err != nil {
		return out, err
	}
	timeout := 45 * time.Second
	if p.Kind == "forward" {
		timeout = 12 * time.Minute
	}
	_ = conn.SetDeadline(time.Now().Add(timeout))
	if err = session.Start("starssh-cluster-v1"); err != nil {
		return out, errors.New("无法启动节点 helper")
	}
	if err = readClusterJSON(stdout, &out, maxClusterPacket); err != nil || session.Wait() != nil || out.Peer != n.ID {
		return clusterResponse{}, errors.New("节点未正确响应，请检查双向 SSH 授权、强制命令和 helper 版本")
	}
	if out.Error != "" {
		return clusterResponse{}, errors.New(out.Error)
	}
	return out, nil
}

func (st clusterStore) probe(s *clusterState, n clusterNode) error {
	_, err := st.call(s, n, clusterPacket{Kind: "probe"})
	return err
}
func (st clusterStore) receive(id, from string, input io.Reader) (clusterResponse, error) {
	var p clusterPacket
	var reply clusterResponse
	if !certificateIDPattern(from) || os.Getenv("SSH_ORIGINAL_COMMAND") != "starssh-cluster-v1" {
		return reply, errors.New("仅允许集群协议")
	}
	if err := readClusterJSON(input, &p, maxClusterPacket); err != nil {
		return reply, err
	}
	s, err := st.read(id)
	if err != nil {
		return reply, err
	}
	reply.Peer = s.Local
	// During pairing, only a reverse reachability check is allowed before
	// membership has been committed on the primary.
	if s.primary() && p.Kind == "echo" {
		return reply, nil
	}
	if from == s.Local {
		return reply, errors.New("不允许自身调用")
	}
	if _, ok := s.Config.node(from); !ok {
		return reply, errors.New("节点未获授权")
	}
	if s.primary() {
		switch p.Kind {
		case "fetch", "ack":
			lock, lockErr := st.lock(id)
			if lockErr != nil {
				return reply, lockErr
			}
			defer lock.Close()
			s, err = st.read(id)
			if err != nil || !s.primary() {
				return reply, errors.New("主节点已变更")
			}
			if p.Kind == "ack" {
				if err = s.recordReceipt(from, p.Receipt); err == nil {
					err = st.save(s)
				}
				break
			}
			if p.Request != nil {
				r, verifyErr := p.Request.verify()
				u, ok := s.Config.user(p.Request.Actor)
				if verifyErr != nil || r.ID != id || r.Action != "sync" || !ok || (u.Role != "operator" && u.Role != "admin") {
					return reply, errors.New("无权同步集群")
				}
			}
			reply.Bundle, err = st.bundle(s, from)
		case "forward":
			if p.Request == nil {
				return reply, errors.New("缺少用户请求")
			}
			var r clusterRequest
			r, err = p.Request.verify()
			if err == nil {
				if r.ID != id {
					return reply, errors.New("请求的集群不匹配")
				}
				reply.Result, err = st.execute(*p.Request, r, from)
			}
		default:
			err = errors.New("不支持的成员请求")
		}
	} else if from == s.Config.Primary {
		var lock *os.File
		lock, err = st.lock(id)
		if err != nil {
			return reply, err
		}
		defer lock.Close()
		s, err = st.read(id)
		if err != nil || s.Config.Primary != from || s.Local != reply.Peer {
			return reply, errors.New("节点身份已变更")
		}
		switch p.Kind {
		case "probe":
			leader, _ := s.Config.node(from)
			_, err = st.call(s, leader, clusterPacket{Kind: "echo"})
		case "apply":
			reply.Receipt, err = st.apply(s, p.Bundle)
		case "remove":
			err = st.disconnect(s)
		default:
			err = errors.New("不支持的主节点请求")
		}
	} else {
		err = errors.New("不允许成员节点之间调用")
	}
	if err != nil {
		reply = clusterResponse{Peer: s.Local, Error: err.Error()}
	}
	return reply, nil
}
