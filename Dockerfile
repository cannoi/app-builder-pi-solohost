# App Builder — Pi SoloHost
# Lean production image for GHCR / SoloHost
FROM node:22-bookworm-slim

# System deps for node:sqlite + basic runtime (no full Playwright browsers for lean image)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy package files first for better layer caching
COPY package.json package-lock.json ./

# Install production deps only. Skip Playwright browser download to keep image lean.
# Preview/E2E browsers can be installed on demand or via host if needed.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
ENV NODE_ENV=production
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# Copy application source
COPY . .

# Ensure entrypoint is executable
RUN chmod +x /app/docker-entrypoint.sh \
    && mkdir -p /app/data /app/workspace /app/projects \
    && chown -R node:node /app

# Runtime user (non-root) — matches smoke-test expectation of declared default user
USER node

ENV PORT=8080
ENV BIND=0.0.0.0
ENV DATA_DIR=/app/data
ENV WORKSPACE_DIR=/app/workspace
ENV PROJECTS_DIR=/app/projects
ENV NODE_ENV=production

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/health || exit 1

ENTRYPOINT ["/app/docker-entrypoint.sh"]
