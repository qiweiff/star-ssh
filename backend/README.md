# StarSSH configuration sync v2

The Go service stores account records, device sessions, encrypted configuration changes and revision history in SQLite. Desktop clients authenticate with OPAQUE (RFC 9807) and encrypt individual records before upload. Accounts can enable authenticator-app TOTP and generate eight single-use recovery codes. The server can see item identifiers and revision metadata.

## Run

Use Go 1.26.1 or later and run `go run ./cmd` from this directory. The process listens on `127.0.0.1:14403` by default. If you previously relied on the process listening on every interface, set `STAR_SSH_SYNC_ADDR` to the intended address explicitly.

For Docker, create the external `1panel-network` network if needed, then run `docker compose up -d --build`. Compose publishes `127.0.0.1:14403` on the host. The service listens on all container interfaces and is accessible to other containers on that network. Windows users can build and export the Docker image with `build-and-export.bat`.

Use an HTTPS reverse proxy for remote clients. Registration is available to anyone who can reach the service. Restrict access to trusted clients and networks before publishing a deployment.

Copy `.env.docker.example` to `.env` to configure the Docker bind address, port and instance number. For a local Go process, `STAR_SSH_SYNC_ADDR` sets the listening address, `STAR_SSH_SYNC_DATA_DIR` selects the data directory, and `STAR_SSH_SYNC_LOG_DIR` selects the log directory.

The first start creates `data/v2/sync.sqlite` and a private `data/v2_master_key`. Deployments can provide `STAR_SSH_SYNC_MASTER_KEY` as a base64-encoded random 32-byte value instead. Keep the same key across restarts. Back up the master key and SQLite database together using a consistent SQLite backup or stopping the service before copying the data directory. The master key protects the OPAQUE server setup and authenticator seeds. Configuration payloads use a separate client-held account key.

## Upgrade

Deploy the v2 backend and updated desktop client together. Register a v2 account on the first device, then sign in with it on other devices. The first account adopts the desktop's existing configurations. Further accounts and servers use independent local configuration directories. v2 starts with its own database and ignores the previous remote accounts, sessions, snapshots and recent-connection metadata.

## Protocol

`GET /health` checks readiness. Business endpoints use POST under `/v2` and the existing JSON envelope. Registration and login use `start` and `finish` messages. Successful login returns a short-lived access token and a revocable device refresh token. An enabled second factor must be verified before a session or wrapped data key is released. Factor changes and password changes require fresh account verification and revoke prior sessions.

`pull` accepts the last applied revision. An unchanged account returns an empty changes map. `push` requires a base revision, unique batch ID and encrypted changes. The transaction checks the base revision, applies the batch and stores a receipt. Business status `10001` asks the client to pull and merge. Deleted records remain encrypted tombstones. `history` lists the last five commits and `version` retrieves their encrypted records.

Run `go test ./...` for server tests. From `src-tauri`, `cargo test --lib two_devices_against_go_backend -- --ignored` builds a temporary loopback Go server and exercises two isolated desktop data directories.
