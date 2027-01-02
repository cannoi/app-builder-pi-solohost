# Playbook: gallery-upload (v1.59 P4)

Kind: media gallery with image upload.

## Skeleton expectations
- `public/index.html` gallery UI
- `POST /api/photos` multipart upload
- `GET /api/photos` list
- Reject invalid MIME with JSON `{ ok:false, error:{ code, message } }` and always end the response (never hang)

## Acceptance (running app)
1. POST valid PNG → 2xx and appears in GET list
2. POST .txt → 4xx with code INVALID_MIME (or equivalent) within timeout
3. Restart process → previous photos still listed (persistence)
4. Frontend reads `error.message` from nested or flat error shapes safely

## Contract tests
Prefer behavior against running preview (`preview_request` multipart + GET), not library-specific regex alone.
