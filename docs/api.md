# API

Everything the interface does is available over HTTP. The list of all endpoints is inside Beacon at `#/api`, and as an OpenAPI document at `/api/openapi.json`.

## Sign in

```bash
curl -s http://192.168.1.20:8080/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"password":"your password"}'
```

The answer contains a `token`. Send it with every request:

```bash
curl -s http://192.168.1.20:8080/api/search?q=water \
  -H 'Authorization: Bearer TOKEN'
```

## Rules

- Bodies and answers are JSON, except uploads and downloads.
- Errors look like `{"error": {"code": "not_found", "message": "…"}}` with a matching HTTP status.
- Long work returns a job. Follow it with `GET /api/jobs/{id}`.
- `POST /api/ai/chat` answers with server-sent events.

The API may still change before version 1.0.
