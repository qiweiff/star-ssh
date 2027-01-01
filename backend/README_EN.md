# StarSSH configuration sync v3

[简体中文](README.md)

> [!IMPORTANT]
> **v0.2.0 and v0.1.x cannot sync with each other.** Finish syncing and close all desktop clients. Stop the server, back up the entire `data/` directory and upgrade the server first. Keep the database and master key. Allow `/v3/` on path-restricted proxies. Upgrade all desktop clients before resuming sync. Restart any running AI clients to load the new local MCP service. Local-only users can update the desktop app directly.

Run one optional sync server for all your computers. Regular SSH and SFTP use does not require this service.

> [!WARNING]
> **Registration stays open after the first signup. Anyone who can reach the service can create a separate account and consume server resources.** Restrict access to trusted devices with a VPN, firewall or reverse proxy before enabling remote access. HTTPS alone does not restrict registration.

## Install from the StarSSH app store

1. Connect to a trusted server as root and open **App Store → StarSSH Sync**. Follow the prompts if Docker or Compose is missing.
2. Select a binding and choose **Install and start**. The default endpoint is `127.0.0.1:14403` on that server. You can also bind to all IPv4 interfaces, specify an IPv4 or IPv6 address, or skip publishing a host port. Registration is open, so restrict access to trusted clients. Open **Manage** once the health check passes.
3. Enter your domain, open the HTTPS website form, select a certificate and save. If you skipped port publishing, use a reverse proxy on the Docker network shown under **Manage** and forward to `http://app:14403`. You can also enter an existing reverse proxy's HTTPS URL. Confirm the address and choose **Use this sync service** to prefill the sync settings. Register or sign in manually.

Use **Manage → Edit binding** to change the address or port later. Recreating the container preserves its volume. Check your reverse proxy target and firewall rules after changing the binding.

The app store uses a separate Docker volume named `starssh-compose-star-ssh-sync_data`. Stop the service before backing up the whole volume. Uninstalling preserves the volume for reuse. To erase the server data after uninstalling, go to **App Store → All apps → StarSSH Sync**, select **Delete volume**, check the server, and enter the full volume name to confirm. **This permanently deletes every account and all synced data in that volume.** Existing manual deployments remain separate. The following instructions cover manual deployment.

## Docker Compose

Download `compose.yaml` and `SHA256SUMS` from the [same release](https://github.com/qiweiff/star-ssh/releases/latest) into a dedicated directory. On Linux you can also run these commands.

```sh
mkdir -p star-ssh-sync && cd star-ssh-sync
base=https://github.com/qiweiff/star-ssh/releases/latest/download
curl -fLO "$base/compose.yaml" &&
curl -fLO "$base/SHA256SUMS" &&
sha256sum --check --ignore-missing SHA256SUMS &&
docker compose up -d
docker compose ps
```

Wait for `healthy`. Docker selects the amd64 or arm64 image. The release file pins its version. The [standalone template](https://github.com/qiweiff/star-ssh/blob/main/backend/deploy/compose.yaml) tracks `latest`. No local build or pre-existing Docker network is needed. The service uses UID/GID 1001 and stores its files under `./data`. Only mount a dedicated data directory. Use `docker compose logs --tail 100` to view the logs.

## Standalone Linux binary

Download the archive for your server and the matching `SHA256SUMS` into a dedicated directory. Check `uname -m` and choose [amd64 for x86_64](https://github.com/qiweiff/star-ssh/releases/latest/download/star-ssh-sync-linux-amd64.tar.gz) or [arm64 for aarch64](https://github.com/qiweiff/star-ssh/releases/latest/download/star-ssh-sync-linux-arm64.tar.gz). Run as an unprivileged user. Replace `amd64` with `arm64` on ARM.

```sh
sha256sum --check --ignore-missing SHA256SUMS &&
tar -xzf star-ssh-sync-linux-amd64.tar.gz &&
./star-ssh-sync
```

No separate database or Rust installation is required. The server runs in the foreground. When using a service manager, set a fixed working directory or an absolute `STAR_SSH_SYNC_DATA_DIR`.

## Connect and upgrade

Run `curl -fsS http://127.0.0.1:14403/health` on the host. Look for `"ok":true`. In StarSSH, open configuration sync and enter the server's base URL without `/v3`. HTTP works only on loopback. For other devices, use a trusted HTTPS reverse proxy with restricted access, even on a LAN. A proxy running on the host can forward to `http://127.0.0.1:14403`. A containerized proxy must share a trusted network with the service and can use `http://star-ssh-sync:14403`. Other containers on that network can also register.

Stop the service and back up the full data directory and any external key before upgrading. For Compose, replace the release YAML in place, keep the original `.env`, then run `docker compose pull && docker compose up -d`. For a standalone installation, verify and replace the executable, then restart in the original directory. Check health again. Run only one instance per data directory.

## Upgrading from the Go server

Stop the service and back up the current database and master key. Reuse the same data mount, working directory, environment and key. The Rust service reads the existing `v2/sync.sqlite` and keeps the `/v3` protocol, accounts, second factors, valid sessions and history. Restart any incomplete login or password change.

Check a previous revision and sync a test change. To roll back to v0.2.32, stop the service, make a fresh backup and switch the binary or image back while keeping the current data and key. Restoring an older database discards subsequent changes. If startup reports a missing or incorrect master key, check the original directory and environment before attempting recovery. Invalid `.env` syntax stops startup.

## Development

The Rust service stores account records, device sessions, encrypted configuration changes and revision history in SQLite. Desktop clients authenticate with OPAQUE (RFC 9807) and encrypt individual records before upload. Accounts can enable authenticator-app TOTP and generate eight single-use recovery codes. The server can see item identifiers and revision metadata.

Install stable Rust and a C compiler for bundled SQLite. Run `cargo run --locked` from this directory. The process listens on `127.0.0.1:14403` by default.

From the repository's `backend/` directory, `docker compose up -d --build` builds a local image. Windows users can build and export this image with `build-and-export.bat`. If you previously used the external `1panel-network`, explicitly attach that network via a Compose override when your proxy needs it.

Copy `.env.docker.example` to `.env` to configure the Docker bind address, port and instance number. For a local process, `STAR_SSH_SYNC_ADDR` sets the listening address, `STAR_SSH_SYNC_DATA_DIR` selects the data directory, and `STAR_SSH_SYNC_LOG_DIR` selects the log directory.

The first start creates `data/v2/sync.sqlite` and a private `data/v2_master_key`. Deployments can provide `STAR_SSH_SYNC_MASTER_KEY` as a base64-encoded random 32-byte value instead. Keep the same key across restarts. Back up the master key and SQLite database together using a consistent SQLite backup or stopping the service before copying the data directory. The master key protects the OPAQUE server setup and authenticator seeds. Configuration payloads use a separate client-held account key.

## Account setup

Register an account on the first device, then sign in with it on other devices. The first account adopts the desktop's existing configurations. Further accounts and servers use independent local configuration directories.

## Protocol

`GET /health` checks readiness. Business endpoints use POST under `/v3` and use a JSON envelope. Registration and login use `start` and `finish` messages. Successful login returns a short-lived access token and a revocable device refresh token. An enabled second factor must be verified before a session or wrapped data key is released. Factor changes and password changes require fresh account verification and revoke prior sessions.

`pull` accepts the last applied revision. An unchanged account returns an empty changes map. `push` requires a base revision, unique batch ID and encrypted changes. The transaction checks the base revision, applies the batch and stores a receipt. Business status `10001` asks the client to pull and merge. Deleted records remain encrypted tombstones. `history` lists the last five commits and `version` retrieves their encrypted records.

Run `cargo test --locked` for server tests. From `src-tauri`, `cargo test --locked --lib two_devices_against_rust_backend -- --ignored` builds a temporary loopback Rust server and exercises two isolated desktop data directories. See the [cross-version tests](https://github.com/qiweiff/star-ssh/tree/main/backend/tests/interop) and [performance benchmark](https://github.com/qiweiff/star-ssh/tree/main/backend/bench).
