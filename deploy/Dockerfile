# Beacon admin image. Built on the device; supports linux/arm64 and linux/amd64.
FROM docker:29-cli AS docker-cli
FROM protomaps/go-pmtiles:v1.31.2 AS pmtiles

FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl gzip openssl procps tar \
  && rm -rf /var/lib/apt/lists/*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=pmtiles /go-pmtiles /usr/local/bin/pmtiles
RUN docker --version && pmtiles version

WORKDIR /app
COPY VERSION LICENSE LICENSES.md NOTICE.md ./
COPY catalog ./catalog
COPY docs ./docs
COPY server/package.json ./server/package.json
COPY server/src ./server/src
COPY server/public ./server/public

ENV NODE_ENV=production BEACON_HOME=/opt/beacon BEACON_RUNTIME=docker HOME=/tmp
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=10s --start-period=90s --retries=3 \
  CMD ["/bin/sh", "-c", "curl -fsSk \"$([ -n \"$BEACON_TLS_CERT\" ] && echo https || echo http)://127.0.0.1:8080/api/health\" >/dev/null"]
CMD ["node", "server/src/index.js"]
