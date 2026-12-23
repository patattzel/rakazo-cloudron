# syntax=docker/dockerfile:1.7
FROM ghcr.io/elie222/rakazo/app:v0.41.0@sha256:719dab260f2daedb7b13a84ba0129549f9bf4dbd7ad633f97d119fe02a2d2de2

USER root

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gosu \
    openssl \
    tini \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json /app/cloudron/
RUN npm ci --prefix /app/cloudron --omit=dev --no-audit --no-fund \
  && npm cache clean --force \
  && rm -rf /root/.npm

COPY bridge /app/cloudron/bridge
COPY start.sh /app/cloudron/start.sh
COPY CloudronManifest.json /app/cloudron/CloudronManifest.json

RUN chmod 0755 /app/cloudron/start.sh \
  && node /app/cloudron/bridge/patch-image.mjs /app \
  && mkdir -p /app/data \
  && chown -R node:node /app/cloudron /app/data

WORKDIR /app
EXPOSE 3000

ENTRYPOINT ["/usr/bin/tini", "-g", "--"]
CMD ["/app/cloudron/start.sh"]
