# Photo Gallery & Upload

Zero-dependency Node.js 22 ESM web application for uploading, validating, browsing, and deleting images with SQLite persistence across restarts.

## Features
- Multipart image upload (`POST /api/photos`) supporting PNG, JPEG, GIF, and WebP with magic-byte verification
- Strict rejection of non-image files (`400 INVALID_MIME`) without hanging connections
- Persistent SQLite metadata and uploaded files stored under `DATA_DIR` (`/data` in Docker)
- Safe serving via `GET /uploads/:filename` with `X-Content-Type-Options: nosniff`
- Health and readiness endpoints (`GET /health`, `GET /ready`)

## Quick Start
```bash
npm start
npm test
```
