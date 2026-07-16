# genos-collab

Real-time collaboration server for the BlockNote editors in Genos. It is a
thin [Hocuspocus](https://tiptap.dev/docs/hocuspocus) (Yjs) WebSocket server:
clients connect over WebSocket, edits are merged as Yjs updates, and the
resulting document state is persisted to Postgres so a note survives restarts
and reconnects.

- **Runtime:** Node.js 22, ES modules (`"type": "module"`)
- **Entry point:** [`server.js`](server.js) (~165 lines, no framework beyond Hocuspocus)
- **Persistence:** Postgres table `yjs_documents` (auto-created on boot)
- **AuthN:** JWT (HS256), shared secret with the Django backend
- **AuthZ:** per-note role check delegated to Django (fail-closed)

## How it works

1. **Connect / authenticate.** On each connection `onAuthenticate` verifies the
   client's JWT with `JWT_SECRET` (HS256). The raw token is stashed on the
   connection context so it can be forwarded to Django later without
   re-verifying. An invalid or missing token rejects the connection.

2. **Authorize per document.** When a client opens a document, `onLoadDocument`
   maps the document name to a note and asks Django whether this user may access
   it (`POST {DJANGO_BASE_URL}/note/role/check/`). Only note documents are
   gated; other document names pass through unchanged (see below).

   The check is **fail-closed**: a transport error or any unexpected response
   rejects the load. A Django outage denies access rather than leaking every
   document.

3. **Load / store state.** The
   [`@hocuspocus/extension-database`](https://tiptap.dev/docs/hocuspocus/server/extensions#database)
   extension loads the existing Yjs state from `yjs_documents` on open and
   upserts the merged state back on change (keyed by `document_name`).

## Document naming convention

The document name a client opens determines whether — and how — it is
authorized. The note-type ids match the Django constants in
`origin/views/utils/note_role.py`:

| Prefix        | Note type       | Authorization                     |
| ------------- | --------------- | --------------------------------- |
| `my-note:<id>`   | 1 — Personal | Django role check (gated)         |
| `task-note:<id>` | 2 — Task     | Django role check (gated)         |
| `chat-note:<id>` | 3 — Chat     | Django role check (gated)         |
| `task-body:<id>` | —            | Passthrough (allow-all, legacy)   |
| anything else    | —            | Passthrough (allow-all, legacy)   |

Gating the passthrough document types is a separate follow-up; today they keep
their pre-existing allow-all behavior (any authenticated client may open them).

## Environment variables

| Variable         | Default            | Notes                                                                 |
| ---------------- | ------------------ | --------------------------------------------------------------------- |
| `PORT`           | `8891`             | Listen port. Railway injects this. `COLLAB_PORT` is an alias.         |
| `JWT_SECRET`     | `your_secret_key`  | **Must match the Django backend's JWT secret.** Set a real value.     |
| `DJANGO_BASE_URL`| `http://python:8890/api/v2` | Base URL for the note role check. **Required off docker-compose.** |
| `PG_HOST`        | `pg`               | Postgres host.                                                        |
| `PG_PORT`        | `5432`             | Postgres port.                                                        |
| `PG_DATABASE`    | `chat_app`         | Database name.                                                        |
| `PG_USER`        | `postgres`         | Database user.                                                        |
| `PG_PASSWORD`    | `postgres`         | Database password.                                                    |

> **⚠️ `DJANGO_BASE_URL` on Railway / any non-compose deploy.**
> The default `http://python:8890/api/v2` only resolves on the docker-compose
> network (where the Django service is named `python`). Every other deploy
> **must** set `DJANGO_BASE_URL` (e.g. `https://<backend-django-host>/api/v2`).
> If it's wrong, the role-check fetch fails with `ENOTFOUND python`, and because
> the check is fail-closed, **every note document load is rejected.**

## Persistence

On boot the server ensures this table exists (it does not run migrations):

```sql
CREATE TABLE IF NOT EXISTS yjs_documents (
  document_name VARCHAR(255) PRIMARY KEY,
  data          BYTEA NOT NULL,
  updated_at    TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);
```

Each row holds the serialized Yjs state for one document, upserted on every
change.

## Running locally

```bash
npm install

# Set at least these for anything beyond docker-compose defaults:
export JWT_SECRET=... # must match the Django backend
export DJANGO_BASE_URL=http://localhost:8890/api/v2
export PG_HOST=localhost PG_DATABASE=chat_app PG_USER=postgres PG_PASSWORD=postgres

npm run dev    # node --watch server.js (reloads on change)
# or
npm start      # node server.js
```

The server listens on `PORT` (default `8891`) at `0.0.0.0`.

## Docker

```bash
docker build -t genos-collab .
docker run -p 8891:8891 \
  -e JWT_SECRET=... \
  -e DJANGO_BASE_URL=https://<backend-django-host>/api/v2 \
  -e PG_HOST=... -e PG_DATABASE=... -e PG_USER=... -e PG_PASSWORD=... \
  genos-collab
```

The [`Dockerfile`](Dockerfile) is `node:22-slim` and exposes port `8891`.

## Deployment (Railway)

Configured by [`railway.toml`](railway.toml):

- **Builder:** Nixpacks — `npm ci --omit=dev`
- **Start:** `node server.js`
- **Restart policy:** `ON_FAILURE`

Railway provides `PORT`; set `JWT_SECRET`, `DJANGO_BASE_URL`, and the `PG_*`
variables (or point them at a Railway Postgres) as service variables.

## CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs a minimal smoke gate
on push / PR: `npm install` then `node --check server.js` (syntax check). There
are no tests or lint scripts yet — add a `test`/`lint` script to `package.json`
and a matching CI step when they exist. Once a `package-lock.json` is committed,
switch CI to `npm ci` with `cache: npm`.

<!-- CI skip-path probe: docs-only change; PR closed after verification -->
