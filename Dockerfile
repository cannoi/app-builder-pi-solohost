# App Builder — Pi SoloHost (release image). Runs as the non-root `node` user, listens on 8080, health at /health.
FROM node:22-alpine
LABEL org.opencontainers.image.source="https://github.com/cannoi/app-builder-pi-solohost" \
      org.opencontainers.image.title="App Builder — Pi SoloHost" \
      org.opencontainers.image.description="Idea in, working SoloHost app out."
RUN apk add --no-cache tini unzip git chromium curl ca-certificates su-exec python3
# Chromium runtime support: fonts for the 9 Pi languages (Latin, Arabic, Devanagari) + emoji, so Browser QA screenshots render real text.
RUN apk add --no-cache nss freetype harfbuzz ttf-freefont font-noto-arabic font-noto-devanagari font-noto-emoji \
 && chromium --version
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/app/data \
    WORKSPACE_DIR=/app/workspace \
    PROJECTS_DIR=/app/projects \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PLAYWRIGHT_CHROMIUM_EXECUTABLE=/usr/bin/chromium
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts || npm install --omit=dev --ignore-scripts
COPY . .
RUN adduser -D -H -u 10001 sandbox \
 && chmod +x docker-entrypoint.sh \
 && mkdir -p /app/data /app/workspace /app/workspace/sandbox-auth /app/projects \
 && chown -R node:node /app \
 && chmod 700 /app
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-8080}/health" || exit 1
ENTRYPOINT ["/sbin/tini", "--", "./docker-entrypoint.sh"]
