# Tandem: Node app plus Litestream, which streams every database change to
# object storage (S3, Cloudflare R2, Fly Tigris...) so a lost server loses nothing.
FROM litestream/litestream:0.5.19 AS litestream

FROM node:24-alpine
RUN apk add --no-cache su-exec
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
WORKDIR /app
COPY package.json server.js ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY deploy/litestream.yml deploy/start.sh ./deploy/
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 DATA_DIR=/data TRUST_PROXY=1
EXPOSE 8080
HEALTHCHECK CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
# start.sh runs as root only long enough to fix the volume's owner, then drops to the node user.
CMD ["sh", "/app/deploy/start.sh"]
