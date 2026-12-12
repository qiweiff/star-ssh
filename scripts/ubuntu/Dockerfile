# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS nodejs
FROM golang:1.25-bookworm AS golang
FROM rust:1.95-slim-bookworm AS rust

FROM ubuntu:22.04 AS build
RUN --mount=type=cache,id=star-ssh-jammy-amd64-apt,target=/var/cache/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
    && apt-get -o Acquire::Retries=3 update \
    && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
        build-essential ca-certificates file pkg-config libwebkit2gtk-4.1-dev \
        libxdo-dev libssl-dev librsvg2-dev libayatana-appindicator3-dev \
    && rm -rf /var/lib/apt/lists/*

COPY --from=nodejs /usr/local/bin/node /usr/local/bin/node
COPY --from=nodejs /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=golang /usr/local/go /usr/local/go
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo/bin /usr/local/cargo/bin
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
ENV PATH=/usr/local/cargo/bin:/usr/local/go/bin:$PATH \
    RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo GOPATH=/go

WORKDIR /build
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY licenses/upstream.txt licenses/
COPY index.html tsconfig.json tsconfig.node.json vite.config.ts ./
COPY src/ src/
COPY public/ public/
COPY helper/ helper/
COPY scripts/build-helper.mjs scripts/build-notices.mjs scripts/prepare-nginx.mjs scripts/
COPY scripts/nginx/ scripts/nginx/
COPY src-tauri/ src-tauri/
COPY tmp/nginx/resources.json tmp/nginx/

# Refresh the app's Cargo fingerprints when source files predate the target cache.
ARG STAR_SSH_UPDATER_PUBKEY
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,id=star-ssh-jammy-amd64-target,target=/build/src-tauri/target,sharing=locked \
    touch src-tauri/build.rs src-tauri/src/lib.rs \
    && rm -f src-tauri/target/release/bundle/deb/*.deb \
    && npm run tauri build -- --ci \
    && mkdir /packages \
    && cp src-tauri/target/release/bundle/deb/*.deb /packages/

FROM scratch AS package
COPY --from=build /packages/ /
