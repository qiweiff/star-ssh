// Independent SSH server for Rust authentication regression tests. Run from
// backend/ to reuse the project's existing golang.org/x/crypto dependency.
package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"time"

	"golang.org/x/crypto/ssh"
)

func main() {
	passwordFirst := flag.Bool("password-first", false, "require password authentication before 2FA")
	passwordOnly := flag.Bool("password-only", false, "accept password without 2FA")
	timeBasedOTP := flag.Bool("totp", false, "check a time-based OTP")
	flag.Parse()
	output := json.NewEncoder(os.Stdout)
	key, err := ssh.NewSignerFromKey(ed25519.NewKeyFromSeed(bytes.Repeat([]byte{29}, 32)))
	if err != nil {
		panic(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	defer listener.Close()
	output.Encode(map[string]any{"port": listener.Addr().(*net.TCPAddr).Port, "fingerprint": ssh.FingerprintSHA256(key.PublicKey())})
	badAnswer := errors.New("incorrect authentication response")
	otp := func(conn ssh.ConnMetadata, challenge ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
		answers, err := challenge(conn.User(), "Complete authentication", []string{"Verification code:"}, []bool{false})
		if err != nil {
			return nil, err
		}
		if len(answers) != 1 {
			return nil, badAnswer
		}
		if (*timeBasedOTP && !validTOTP(answers[0])) || (!*timeBasedOTP && answers[0] != "123456") {
			return nil, badAnswer
		}
		return nil, nil
	}
	config := &ssh.ServerConfig{
		PasswordCallback: func(_ ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
			if string(password) != "fixed-secret" {
				return nil, badAnswer
			}
			if *passwordOnly {
				return nil, nil
			}
			return nil, &ssh.PartialSuccessError{Next: ssh.ServerAuthCallbacks{KeyboardInteractiveCallback: otp}}
		},
		AuthLogCallback: func(_ ssh.ConnMetadata, method string, err error) {
			// On cancellation the client closes the connection without answering.
			// EOF may reach this callback before the test stops the server.
			if method == "keyboard-interactive" && errors.Is(err, io.EOF) {
				return
			}
			output.Encode(map[string]string{"method": method})
		},
	}
	if !*passwordFirst && !*passwordOnly {
		config.KeyboardInteractiveCallback = func(conn ssh.ConnMetadata, challenge ssh.KeyboardInteractiveChallenge) (*ssh.Permissions, error) {
			answers, err := challenge(conn.User(), "Complete authentication", []string{"Password:"}, []bool{false})
			if err != nil {
				return nil, err
			}
			if len(answers) != 1 || answers[0] != "fixed-secret" {
				return nil, badAnswer
			}
			return otp(conn, challenge)
		}
	}
	config.AddHostKey(key)
	socket, err := listener.Accept()
	if err != nil {
		panic(err)
	}
	defer socket.Close()
	conn, channels, requests, err := ssh.NewServerConn(socket, config)
	if err != nil {
		return // Failed or cancelled authentication is also tested.
	}
	defer conn.Close()
	go ssh.DiscardRequests(requests)
	for channel := range channels {
		channel.Reject(ssh.Prohibited, "authentication fixture does not open channels")
	}
}

func validTOTP(code string) bool {
	counter := time.Now().Unix() / 30
	for step := counter - 1; step <= counter+1; step++ {
		var message [8]byte
		binary.BigEndian.PutUint64(message[:], uint64(step))
		mac := hmac.New(sha1.New, []byte("12345678901234567890"))
		mac.Write(message[:])
		digest := mac.Sum(nil)
		offset := digest[len(digest)-1] & 0x0f
		number := binary.BigEndian.Uint32(digest[offset:offset+4]) & 0x7fffffff
		if code == fmt.Sprintf("%06d", number%1000000) {
			return true
		}
	}
	return false
}
