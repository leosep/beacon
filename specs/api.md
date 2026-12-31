# API specification

- Prefix `/api`. JSON in and out, except uploads, downloads and server-sent events.
- Errors: `{ "error": { "code", "message", "details"? } }`. 400 invalid input, 401 `auth_required`, 403 refused host, 404, 409 conflicting state, 413 too large, 429 too many attempts, 502 upstream failure, 507 no space.
- `Authorization: Bearer <token>` is required unless a line says **public**.
- Accepted long work returns 202 and a job.
- The same list is served at `/api/openapi.json`, built from the router.

## Contracts worth knowing

- **ZIM upload**: `POST /api/zim/uploads/{filename}?offset=&total=` with `application/octet-stream`. Parts of up to 64 MB arrive in order; the last one checks the file and adds it to the library.
- **Backup download**: `POST …/ticket` returns a one-minute ticket, used as `GET …/download?ticket=`.
- **Chat**: `POST /api/ai/chat` sends the events `meta`, `sources`, `thinking`, `token`, then `done` or `error`. At most three JPEG images.
- **Benchmark**: `POST /api/benchmark` starts; poll `GET /api/benchmark` until `running` is false.
- **Interactions**: two to eight names; an empty `mentions` list must never be presented as safe.

## Endpoints

### Health check

- `GET /api/health` **public**

### Sign-in

- `GET /api/auth/status` **public**
- `POST /api/auth/setup` **public**
- `POST /api/auth/login` **public**
- `POST /api/auth/logout`
- `POST /api/auth/password`

### Public portal

- `GET /api/portal` **public**

### Interface

- `GET /api/bootstrap`
- `GET /api/dashboard`

### Setup

- `GET /api/setup`
- `POST /api/setup`

### Settings

- `GET /api/settings`
- `PATCH /api/settings`

### Apps

- `GET /api/services`
- `GET /api/services/suggest-port`
- `POST /api/services/update-check-all`
- `POST /api/services/auto-update-all`
- `POST /api/services/{id}/preflight`
- `GET /api/services/{id}/preflight`
- `GET /api/services/{id}/logs`
- `GET /api/services/{id}/stats`
- `GET /api/services/{id}/update-check`
- `GET /api/services/{id}/versions`
- `POST /api/services/{id}/install`
- `POST /api/services/{id}/update`
- `POST /api/services/{id}/uninstall`
- `POST /api/services/{id}/start`
- `POST /api/services/{id}/stop`
- `POST /api/services/{id}/restart`
- `POST /api/services/{id}/discard`
- `GET /api/services/{id}`
- `PUT /api/services/{id}/custom-url`
- `PUT /api/services/{id}/auto-update`
- `PUT /api/services/{id}/env`
- `POST /api/custom-apps/preflight`
- `POST /api/custom-apps`
- `PUT /api/custom-apps/{id}`
- `DELETE /api/custom-apps/{id}`
- `GET /api/tiles`
- `POST /api/tiles`
- `PUT /api/tiles/{id}`
- `DELETE /api/tiles/{id}`

### Library

- `GET /api/zim`
- `GET /api/zim/curated`
- `GET /api/zim/explorer`
- `GET /api/zim/collections`
- `POST /api/zim/collections`
- `POST /api/zim/collections/{id}/install`
- `DELETE /api/zim/collections/{id}`
- `POST /api/zim/curated/{resourceId}/install`
- `POST /api/zim/wikipedia/{optionId}/install`
- `POST /api/zim/remote`
- `DELETE /api/zim/{filename}`
- `GET /api/zim/updates`
- `POST /api/zim/updates/check`
- `POST /api/zim/updates/apply`
- `POST /api/zim/rescan`
- `POST /api/zim/uploads/{filename}`
- `GET /api/zim/sources`
- `POST /api/zim/sources`
- `DELETE /api/zim/sources/{id}`
- `GET /api/zim/sources/{id}/browse`
- `POST /api/zim/sources/{id}/download`
- `GET /api/search`

### Survival, radio and hardware guides

- `GET /api/survival`
- `GET /api/survival/household`
- `PUT /api/survival/household`
- `POST /api/survival/items`
- `PUT /api/survival/items/:id`
- `DELETE /api/survival/items/:id`
- `GET /api/radio`
- `PUT /api/radio/location`
- `GET /api/radio/frequencies`
- `GET /api/radio/log`
- `POST /api/radio/log`
- `DELETE /api/radio/log/:id`
- `GET /api/hardware`

### Health reference

- `GET /api/medicine`
- `POST /api/medicine`
- `DELETE /api/medicine`
- `GET /api/medicine/conditions`
- `GET /api/medicine/drugs`
- `GET /api/medicine/drug`
- `POST /api/medicine/interactions`

### Offline maps

- `GET /api/maps/status`
- `GET /api/maps/style/{theme}`
- `POST /api/maps/areas`
- `POST /api/maps/areas/estimate`
- `POST /api/maps/remote`
- `POST /api/maps/layers`
- `PATCH /api/maps/layers/{id}`
- `DELETE /api/maps/layers/{id}`
- `GET /api/maps/markers/export`
- `POST /api/maps/markers/import`
- `POST /api/maps/markers/move`
- `GET /api/maps/files/{file}` **public**
- `POST /api/maps/world/install`
- `DELETE /api/maps/world`
- `POST /api/maps/regions/{id}/install`
- `DELETE /api/maps/regions/{id}`
- `POST /api/maps/markers`
- `PUT /api/maps/markers/{id}`
- `DELETE /api/maps/markers/{id}`

### AI assistant

- `GET /api/ai/status`
- `GET /api/ai/models`
- `DELETE /api/ai/models`
- `POST /api/ai/models/pull`
- `POST /api/ai/models/embedding/install`
- `POST /api/ai/models/unload`
- `GET /api/ai/suggestions`
- `POST /api/ai/chat`
- `GET /api/ai/chats`
- `POST /api/ai/chats`
- `DELETE /api/ai/chats`
- `POST /api/ai/chats/{id}/title`
- `GET /api/ai/chats/{id}`
- `PATCH /api/ai/chats/{id}`
- `DELETE /api/ai/chats/{id}`
- `GET /api/ai/documents`
- `POST /api/ai/documents`
- `POST /api/ai/documents/reindex`
- `POST /api/ai/documents/{id}/reindex`
- `PATCH /api/ai/documents/{id}`
- `DELETE /api/ai/documents/{id}`
- `GET /api/ai/documents/{id}/text`
- `GET /api/ai/documents/{id}/file`
- `GET /api/ai/search`

### Background jobs

- `GET /api/jobs`
- `GET /api/jobs/{id}`
- `DELETE /api/jobs/{id}`
- `POST /api/jobs/{id}/cancel`
- `POST /api/jobs/{id}/retry`

### Benchmark

- `GET /api/benchmark`
- `POST /api/benchmark`
- `DELETE /api/benchmark`
- `POST /api/benchmark/cancel`

### System

- `GET /api/system/info`
- `GET /api/system/logs`
- `GET /api/system/internet`
- `GET /api/system/debug`
- `GET /api/system/update`
- `POST /api/system/update/check`
- `POST /api/system/update/request`
- `POST /api/system/app-updates/check`
- `POST /api/system/app-updates/apply`
- `GET /api/system/backups`
- `POST /api/system/backups`
- `POST /api/system/backups/upload`
- `DELETE /api/system/backups/{name}`
- `POST /api/system/backups/{name}/ticket`
- `GET /api/system/backups/{name}/download` **public**
- `POST /api/system/backups/{name}/restore`

### Documentation

- `GET /api/docs`
- `GET /api/docs/{slug}`
- `GET /api/openapi.json`
