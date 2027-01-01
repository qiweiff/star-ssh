# Local source builds compile natively for the target Alpine platform.
# Releases consume prebuilt musl archives and skip this stage entirely.
FROM rust:1.95-alpine3.23 AS backend-builder
RUN apk add --no-cache musl-dev gcc
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src/ src/
ARG TARGETARCH
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=star-ssh-sync-${TARGETARCH},target=/app/target,sharing=locked \
    find src -name '*.rs' -exec touch {} + && \
    cargo build --release --locked --bin star-ssh-sync && \
    mkdir /out && cp target/release/star-ssh-sync /out/

FROM alpine:3.23.3 AS runtime
RUN apk add --no-cache ca-certificates su-exec tzdata wget && \
    addgroup -g 1001 -S appgroup && \
    adduser -S appuser -u 1001 -G appgroup
ENV TZ=Asia/Shanghai
WORKDIR /app
COPY docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh
EXPOSE 14403
ENTRYPOINT ["/app/docker-entrypoint.sh"]

# BuildKit only needs the staged release files for this target.
FROM runtime AS release
ARG TARGETARCH
ENV STAR_SSH_SYNC_ADDR=:14403
ADD star-ssh-sync-linux-${TARGETARCH}.tar.gz ./
RUN --network=none --mount=type=tmpfs,target=/app/data \
    set -eu; \
    test -x ./star-ssh-sync; \
    ./docker-entrypoint.sh & pid=$!; \
    wget --retry-connrefused -q -t 10 -T 3 -O - http://127.0.0.1:14403/health | grep -q '"ok":true'; \
    kill "$pid"; wait "$pid"

FROM runtime AS runner
COPY --from=backend-builder /out/star-ssh-sync ./star-ssh-sync
