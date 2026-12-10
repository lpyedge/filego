# FileGo self-hosted image: the same Worker handlers on the Node runtime, HTTPS only.
# Only two things are configured from outside: PORT (default 8080 here) and the system directory
# FILEGO_DATA_DIR (/data/filego, the volume). Everything else lives inside that directory and is created on
# first start: root secret, self-signed TLS pair (or put your own cert.pem + key.pem in <data>/tls), the
# optional config.json. See DEPLOYMENT.md.
# Run:    docker run -d --name filego -p 443:8080 -v filego-data:/data/filego ghcr.io/lpyedge/filego
#         (or docker compose -f docker-compose.example.yml up -d; docker build -t filego . to build it yourself)
# First Owner password: OWNER_SETUP_PASSWORD when given, otherwise generated once into
#         <data>/state/auth/initial-owner-password.txt (docker exec filego cat /data/filego/state/auth/initial-owner-password.txt).
# Extra host directories for Local providers: mount them under /mnt (e.g. -v /srv/photos:/mnt/photos).

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm run build:server

# Runtime: plain Alpine plus only the Node binary and its two shared libraries,
# copied from the build stage. Deleting files from node:24-alpine in a child layer
# would not shrink the image (the base blobs stay), so the base is not used here.
# openssl generates the self-signed TLS pair on first start and must stay.
FROM alpine:3.25 AS runtime
WORKDIR /app
RUN apk add --no-cache openssl \
	&& addgroup -g 1000 node && adduser -D -u 1000 -G node -h /home/node -s /sbin/nologin node \
	&& mkdir -p /data/filego /mnt && chown -R node:node /data
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/lib/libstdc++.so.6* /usr/lib/
COPY --from=build /usr/lib/libgcc_s.so.1* /usr/lib/
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
USER node
ENV NODE_ENV=production \
	PORT=8080 \
	FILEGO_DATA_DIR=/data/filego
EXPOSE 8080
VOLUME ["/data/filego"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
	CMD NODE_TLS_REJECT_UNAUTHORIZED=0 node -e "fetch('https://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["node", "dist-server/main.mjs"]
