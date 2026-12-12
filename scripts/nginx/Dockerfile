ARG ALPINE_IMAGE=alpine:3.23@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2

FROM --platform=$BUILDPLATFORM ${ALPINE_IMAGE} AS sources
RUN apk add --no-cache curl
WORKDIR /sources
COPY sources.txt .
RUN set -eu; \
    while read -r name sha256 url; do \
      curl -fsSL --retry 3 --retry-all-errors --connect-timeout 15 --max-time 90 -o "$name.tar.gz" "$url"; \
      echo "$sha256  $name.tar.gz" | sha256sum -c -; \
      mkdir "$name"; \
      tar -xzf "$name.tar.gz" -C "$name" --strip-components=1; \
      rm "$name.tar.gz"; \
    done < sources.txt

FROM ${ALPINE_IMAGE} AS build
RUN apk add --no-cache build-base curl linux-headers \
    jansson-dev jansson-static openssl-dev openssl-libs-static \
    pcre-dev pcre-static zlib-dev zlib-static
COPY --from=sources /sources /build

WORKDIR /build/nginx
RUN NJS_LIBXSLT=NO ./configure \
    --prefix=. --sbin-path=nginx --conf-path=nginx.conf \
    --pid-path=nginx.pid --lock-path=nginx.lock --error-log-path=stderr \
    --http-log-path=access.log --http-client-body-temp-path=client_body_temp \
    --http-proxy-temp-path=proxy_temp --user=nobody --group=users \
    --with-cc-opt='-Os -fomit-frame-pointer -pipe' --with-ld-opt='-static -Wl,--as-needed' \
    --with-debug --with-file-aio --with-threads \
    --with-http_ssl_module --with-http_v2_module --with-http_realip_module \
    --with-http_auth_request_module --with-http_secure_link_module \
    --with-stream --with-stream_ssl_module --with-stream_realip_module --with-stream_ssl_preread_module \
    --add-module=../njs/nginx --add-module=../nginx-auth-jwt --add-module=../nginx-keyval \
    --add-module=../ngx_devel_kit --add-module=../echo-nginx-module \
    --add-module=../headers-more-nginx-module --add-module=../set-misc-nginx-module \
    && printf '\n#ifndef NGX_OPENSSL_NO_CONFIG\n#define NGX_OPENSSL_NO_CONFIG 1\n#endif\n' >> objs/ngx_auto_config.h \
    && make -j8 \
    && strip objs/nginx

FROM scratch
COPY --from=build /build/nginx/objs/nginx /nginx
RUN ["/nginx", "-v"]
