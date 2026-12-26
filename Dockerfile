FROM node:24-alpine

WORKDIR /app

# Create non-root writable data directory
RUN mkdir -p /data && chown -R node:node /app /data

COPY --chown=node:node package.json ./
COPY --chown=node:node bin ./bin
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    SMTP_PORT=2525 \
    SMTP_HOST=0.0.0.0 \
    BACKUPGRID_DATA_DIR=/data

EXPOSE 8080 2525

VOLUME ["/data"]

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "bin/backupgrid.mjs"]
