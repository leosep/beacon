# Architecture

One Node.js process serves the API and the static interface, keeps state in JSON files and controls Docker through its command-line client. There is no database and no runtime package.

## Invariants

1. State is written only through `JsonStore`: temporary file, sync, rename, `.bak` copy. A damaged file is set aside and the copy is used.
2. Child processes get argument arrays. No shell strings.
3. A route is private unless it declares `access: 'public'`. A test lists the public ones.
4. Large content is streamed. Request bodies have limits.
5. Changes to an app run one after another (`ServiceManager.enqueue`).
6. Long work runs in `JobService`: persistent, cancellable, two at a time. Handlers marked resumable continue after a restart.
7. Simulation follows the same code paths; only `DockerClient` differs.

## Modules

| Module | Responsibility |
| --- | --- |
| `index.js` | Wiring, scheduler, HTTP listener, graceful shutdown |
| `config.js` | Environment → absolute paths and switches |
| `http.js` | Tiny router, body parsing (JSON + multipart), static files, Range files, SSE |
| `routes.js` | All `/api/*` endpoints |
| `store.js` | `JsonStore`: atomic JSON document with coalesced writes |
| `catalog.js` | Loads and validates `catalog/*.json` |
| `docker.js` | Docker CLI adapter (containers, network, pull, logs, stats, ports) + simulation |
| `registry.js` | OCI/Docker registry client for arch-aware update checks |
| `services.js` | Catalog apps, custom apps, link tiles: lifecycle, preflight, logs, updates |
| `jobs.js` | Persistent background job queue with handlers, progress, cancel, retry |
| `zim.js` | ZIM library, Kiwix XML, curated/OPDS downloads, collections |
| `maps.js` | PMTiles extraction jobs, regions, markers, MapLibre style builder |
| `ollama.js` | Ollama HTTP client (chat streaming, pull jobs, embeddings, tags) |
| `rag.js` | Document upload, text extraction, chunking, Qdrant indexing, search |
| `chat.js` | Chat sessions, prompt building, streaming answers, offline fallback |
| `system.js` | System info, setup, settings, core updates, backups/restore, auto-update scheduler |
| `auth.js` | Setup code, password, sessions, download tickets |
| `content.js` | New library editions, uploads in parts, additional sources |
| `librarysearch.js` | Full-text search through Kiwix |
| `radio.js` | RTL-SDR detection, antenna position, listening log |
| `household.js` | Family plan, checklist, supplies, guide search |
| `health.js` | Drug label index, comparison, conditions |
| `openapi.js` | OpenAPI description built from the router |
| `maintenance.js` | Backup and restore from the command line |
| `benchmark.js` | CPU, memory, disk and AI benchmark |
| `docs.js` | Serves `docs/*.md` metadata and content |
| `util.js`, `logger.js` | Shared helpers, errors, SSRF guard, semver, logging ring |

`index.js` connects them in `createApp()`, which opens no port and is what the tests use. `maintenance.js` uses the same function for backups and restores from the command line.

## State

| File | Contents |
| --- | --- |
| `data/state.json` | Setup, settings, app state, benchmark results |
| `data/library.json` | ZIM metadata, collections, sources, map areas, layers, markers |
| `data/ai.json` | Chats, documents, models |
| `data/jobs.json` | Recent jobs |
| `data/auth.json` | Password hash and hashed session tokens; never in a backup |

`storage/` holds content, one folder per app. `storage/health` holds the drug index.

## App states

`installationStatus`: `idle → installing | updating | uninstalling → idle | error`. `status` is taken from Docker on each sync. A process that stops midway is recovered at the next start.

## Interface

Hash routes in `app.js` load modules from `js/views`. A view exports `render(container, ctx)` and may return a cleanup function. `ctx.signal` ends with the view.
