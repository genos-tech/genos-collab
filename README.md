# genos-collab

Real-time collaboration server for the BlockNote editors in Genos. It is a
thin [Hocuspocus](https://tiptap.dev/docs/hocuspocus) (Yjs) WebSocket server:
clients connect over WebSocket, edits are merged as Yjs updates, and the
resulting document state is persisted to Postgres so a note survives restarts
and reconnects.

- **Runtime:** Node.js 22, ES modules (`"type": "module"`)
- **Entry point:** [`server.js`](server.js) (~210 lines, no framework beyond Hocuspocus), plus [`access.js`](access.js) for who may open and change a document, [`viewerComments.js`](viewerComments.js) for viewers' comments, and [`bodyReplace.js`](bodyReplace.js) for server-side body writes, and [`transport.js`](transport.js) for which connections may be plaintext
- **Persistence:** Postgres table `yjs_documents` (auto-created on boot)
- **AuthN:** JWT (HS256), shared secret with the Django backend
- **AuthZ:** per-document check delegated to Django (fail-closed, default-deny); viewers are read-only, and every open connection is re-checked periodically

## How it works

1. **Authenticate and authorize, together, per document.** `onAuthenticate`
   verifies the client's JWT with `JWT_SECRET` (HS256), then asks Django
   whether this user may open *this* document
   (`POST {DJANGO_BASE_URL}/collab/access/check/` with `{document_name}`).
   Either failure rejects the connection.

   **Both halves must live in this hook.** Hocuspocus keys its hook payloads
   by `documentName` and re-runs `onAuthenticate` for every document a
   connection opens, whereas `onLoadDocument` fires only on a *cold* load —
   `Hocuspocus.createDocument` returns an already-cached document before
   `loadDocument` is reached. Authorizing in `onLoadDocument` therefore
   skipped the check entirely for any document somebody already had open,
   which is precisely the interesting case for a shared note.

   The check is **fail-closed**: a transport error or any unexpected response
   rejects the connection. A Django outage denies access rather than leaking
   every document.

   Django owns the document-name grammar, so a new collaborative surface is
   a change in one repo. This server no longer parses prefixes.

2. **Read-only viewers** ([`access.js`](access.js)). Django's 200 says what
   the user may do: `{"role_id": 1|2|3}` for a note (owner, editor, viewer),
   `{"role_id": null}` for a surface with no note role (`task-body:`, whose
   project ACL already granted write). Anything but owner, editor or `null` —
   including a body that doesn't parse — opens the connection **read-only**,
   and Hocuspocus refuses every document update on it. Before MIP-714 a
   viewer was refused only by their own browser; talking to this server
   directly, they could edit.

   **Viewers can still comment**, on purpose (the note editors keep the
   comment button in view mode). A BlockNote comment writes to the same
   Y.Doc as the body — its thread into the `threads` map, its anchor as a
   `comment` mark on the text — so [`viewerComments.js`](viewerComments.js)
   applies a viewer's update itself when, applied to a throwaway copy, it
   leaves the document reading exactly as before apart from comment threads
   and comment marks. Any other change in the same update, or an update that
   can't be judged in full (structs waiting on missing dependencies), is
   refused whole.

3. **Re-check open connections** ([`access.js`](access.js)). Opening a
   document used to be the only check, so somebody removed from a project
   or a note's share list kept access until they closed the tab. Every
   `ACCESS_RECHECK_MS` (default 60 s) each open connection is asked about
   again (one Django call per document and token, at most 8 in flight):
   - **refused** → closed with `4403 Forbidden`, or `4401 Unauthorized` for
     an expired token (the provider then stops retrying with it);
   - **role changed** → `readOnly` follows it in place, no reconnect;
   - **no answer** (Django down, 5xx) → left alone. The connection was let in
     by a real check, and a Django blip must not drop every open editor.

4. **Load / store state.** The
   [`@hocuspocus/extension-database`](https://tiptap.dev/docs/hocuspocus/server/extensions#database)
   extension loads the existing Yjs state from `yjs_documents` on open and
   upserts the merged state back on change (keyed by `document_name`).

5. **Server-side body writes.** genos-api's `update_task` (agent / MCP) saves
   `TaskMaster.content` (and `update_note` a note's `body`), then calls
   `POST /internal/documents/replace-blocks` with `{documentName, blocks}`
   ([`bodyReplace.js`](bodyReplace.js)). The blocks are applied *into* the
   live Yjs doc as one diffed transaction through a Hocuspocus direct
   connection, so open editors get the change as a normal broadcast, stale
   IndexedDB replicas converge on their next sync, and the doc's comment
   threads are untouched. Without it, the editor (which seeds from
   `content` only while the doc is empty) kept showing the old body, and
   the next keystroke autosaved the old body back.

   The caller authenticates with a short-lived HS256 JWT signed with the
   shared secret and carrying `aud: "genos-collab-internal"`. A user access
   token (no `aud`) is refused, and only `task-body:<id>`, `my-note:<id>`,
   `task-note:<id>` and `chat-note:<id>` documents can be written (genos-api's
   `update_task` and `update_note`; MIP-697 added the personal and task note
   prefixes, MIP-749 the chat one).

## Document naming convention

Every document name is `<prefix>:<positive integer>`. **The grammar is defined
and enforced in Django**, in `origin/views/note/collab_access_views.py` — this
server forwards the name and does not interpret it.

| Prefix           | Authorized by                                    |
| ---------------- | ------------------------------------------------ |
| `my-note:<id>`   | note ACL (`get_effective_role`)                  |
| `task-note:<id>` | note ACL (`get_effective_role`)                  |
| `chat-note:<id>` | note ACL (`get_effective_role`)                  |
| `task-body:<id>` | task ACL — project members, assignee, reporter   |
| anything else    | **denied**                                       |

Unknown prefixes are refused. That default used to be the opposite: this server
parsed the three note prefixes itself and passed *everything else* through
unauthenticated, which included `task-body:` — a document the client opens for
every task. Any valid token could therefore read and write the body of any task
in any project. Adding a collaborative surface now means teaching Django a
prefix; forgetting to costs availability, not confidentiality.

## Environment variables

| Variable         | Default            | Notes                                                                 |
| ---------------- | ------------------ | --------------------------------------------------------------------- |
| `PORT`           | `8891`             | Listen port. Railway injects this. `COLLAB_PORT` is an alias.         |
| `JWT_SECRET`     | _required_         | **Must match the Django backend's JWT secret.** The server exits without it. |
| `DJANGO_BASE_URL`| `http://python:8890/api/v2` | Base URL for the document access check. **Required off docker-compose.** Plain `http://` only to a private host (`*.railway.internal`, a private IP, a compose service name): the check forwards each user's JWT. |
| `COLLAB_INTERNAL_SECRET` | _unset_    | Verifies genos-api's body push (`/internal/documents/replace-blocks`). Same value as genos-api's `COLLAB_INTERNAL_SECRET`, and must differ from `JWT_SECRET` (the server exits if they match). Unset turns the endpoint off (503). |
| `PG_HOST`        | `pg`               | Postgres host.                                                        |
| `PG_PORT`        | `5432`             | Postgres port.                                                        |
| `PG_DATABASE`    | `chat_app`         | Database name.                                                        |
| `PG_USER`        | `postgres`         | Database user.                                                        |
| `PG_PASSWORD`    | _required_         | Database password. The server exits without it.                       |
| `PG_SSLMODE`     | `require`          | Postgres TLS, as libpq names it: `require` (encrypted, certificate unchecked), `verify-ca`, `verify-full`, or `disable`. `disable` is allowed only to loopback or a compose service name; `prefer` / `allow` are refused because they fall back to plaintext. |
| `PG_SSLROOTCERT` | _system CAs_       | Path to a PEM CA bundle for `verify-ca` / `verify-full`.              |
| `ACCESS_RECHECK_MS` | `60000`         | How often open connections are re-checked with Django. Bounds how long a revoked user keeps a document. |

> **⚠️ `DJANGO_BASE_URL` on Railway / any non-compose deploy.**
> The default `http://python:8890/api/v2` only resolves on the docker-compose
> network (where the Django service is named `python`). Every other deploy
> **must** set `DJANGO_BASE_URL` (e.g. `https://<backend-django-host>/api/v2`).
> If it's wrong, the access-check fetch fails with `ENOTFOUND python`, and because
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
export PG_SSLMODE=disable     # a local Postgres without TLS

npm run dev    # node --watch server.js (reloads on change)
# or
npm start      # node server.js
```

The server listens on `PORT` (default `8891`) at `::`, which takes IPv4 too.
Railway's private network is IPv6-only on legacy environments.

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
- **Health check:** `/` (120s timeout). It answers only once Postgres is
  reachable, so a deploy that can't connect keeps the previous one serving.
- **Restart policy:** `ON_FAILURE`

Railway provides `PORT`; set `JWT_SECRET`, `COLLAB_INTERNAL_SECRET`,
`DJANGO_BASE_URL`, and the `PG_*` variables (or point them at a Railway
Postgres) as service variables. The runbook (genos-docs
`operations/RAILWAY_DEPLOY.md` §4.3) has the values, and the private-network
form of `DJANGO_BASE_URL`.

## CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs a minimal smoke gate
on push / PR: `npm ci`, `node --check server.js`, `npm test` (Node's built-in
runner; [`bodyReplace.test.js`](bodyReplace.test.js) drives a real Hocuspocus
over HTTP with an in-memory store, and [`access.test.js`](access.test.js) runs
the real access hooks against a stub Django, with the real
`@hocuspocus/provider` as the client — a dev dependency, never in the image;
[`server.test.js`](server.test.js) boots the real entry point to check its
refusals and that it asks Postgres for TLS),
and a Docker build that imports each module from the image, since the
`Dockerfile` copies source files by name.
