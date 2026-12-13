FROM golang:1.26.1-alpine3.23 AS go-dependencies
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download

FROM golang:1.26.1-alpine3.23 AS backend-builder
WORKDIR /app
COPY --from=go-dependencies /go/pkg/mod /go/pkg/mod
COPY go.mod go.sum ./
COPY . .
ARG TARGETARCH=amd64
RUN CGO_ENABLED=0 GOOS=linux GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /out/star-ssh-sync ./cmd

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
    kill "$pid"

FROM runtime AS runner
COPY --from=backend-builder /out/star-ssh-sync ./star-ssh-sync
