# Messages service. No npm dependencies, so nothing to install.
FROM node:24-alpine
ENV NODE_ENV=production NODE_NO_WARNINGS=1 DB_PATH=/data/messages.db
WORKDIR /app
RUN mkdir -p /data && chown node:node /data
COPY index.mjs ./
USER node
EXPOSE 8801 8802
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8801/api/health >/dev/null || exit 1
CMD ["node", "index.mjs"]
