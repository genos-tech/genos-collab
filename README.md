# genos-collab

Real-time collaboration server for the BlockNote editors in Genos. It is a
thin [Hocuspocus](https://tiptap.dev/docs/hocuspocus) (Yjs) WebSocket server:
clients connect over WebSocket, edits are merged as Yjs updates, and the
resulting document state is persisted to Postgres so a note survives restarts
and reconnects.

- **Runtime:** Node.js 24, ES modules (`"type": "module"`)
- **Entry point:** [`server.js`](server.js) (~210 lines, no framework beyond Hocuspocus), plus [`access.js`](access.js) for who may open and change a document, [`viewerComments.js`](viewerComments.js) for viewers' comments, [`serverOnlyMetadata.js`](serverOnlyMetadata.js) for comment metadata a browser may not write, and [`bodyReplace.js`](bodyReplace.js) for server-side body writes, [`threadsRead.js`](threadsRead.js) and [`threadsWrite.js`](threadsWrite.js) for server-side comment reads and writes, [`threadsDelete.js`](threadsDelete.js) for deleting one comment, [`commentAuthors.js`](commentAuthors.js) for the server's own record of who sent each comment, [`blockEdit.js`](blockEdit.js) for server-side block reads and edits, and [`transport.js`](transport.js) for which connections may be plaintext
- **Persistence:** Postgres tables `yjs_documents` and `yjs_comment_authors` (auto-created on boot)
- **AuthN:** JWT (HS256), shared secret with the Django backend
- **AuthZ:** per-document check delegated to Django (fail-closed, default-deny); viewers are read-only, and every open connection is re-checked periodically

## How it works

1. **Authenticate and authorize, together, per document.** `onAuthenticate`
   verifies the client's JWT (RS256 with `JWT_PUBLIC_KEY`, or HS256 with `JWT_SECRET` during the transition), then asks Django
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

   Before refusing for want of an answer, opening a document **asks twice
   more** (1 s, then 2 s later; each try is abandoned after 4 s, so the open
   takes 15 s at the very worst against Hocuspocus' 30 s auth timeout). A
   deploy of the api answers 502 for a few seconds, and a refused open
   leaves the person in a dead editor. Only a no-answer is retried: a 400,
   401, 403 or 404 is an answer and is final. If there is still no answer, the
   connection is refused with the reason **`access-check-unavailable`** (any
   other refusal reaches the client as Hocuspocus' `permission-denied`), which
   genos-frontend matches to reconnect instead of settling for its offline
   copy. Treat that string as a contract.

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

   **Archived projects and group chats** (MIP-1938). For a document of an archived
   project (task notes, task bodies) or of an archived chat (or the chat of an
   archived project), Django answers `{"role_id": 3, "archived": true}`. The
   connection is read-only, **and a viewer's comments are refused too**: an archive
   is read-only for everyone, as it is over REST. The flag follows an archive or a
   restore in place at the next re-check (60 s), no reconnect. A Django that never
   sends `archived` changes nothing, so the two repos can deploy in either order
   (api first is the one that closes the gap).

   **Viewers can still comment**, on purpose (the note editors keep the
   comment button in view mode). A BlockNote comment writes to the same
   Y.Doc as the body — its thread into the `threads` map, its anchor as a
   `comment` mark on the text — so [`viewerComments.js`](viewerComments.js)
   applies a viewer's update itself when, applied to a throwaway copy, it
   leaves the document reading exactly as before apart from comment threads
   and comment marks, and the threads changed only as the editor lets a viewer
   change them: comments and reactions of their own, resolve, reopen, delete.
   Any other change in the same update, or an update that can't be judged in
   full (structs waiting on missing dependencies), is refused whole.

   **Server-only comment metadata** ([`serverOnlyMetadata.js`](serverOnlyMetadata.js),
   MIP-1752). genos-api's MCP comment writes stamp `metadata.via = {kind, app?}`,
   shown in the editor as the "by Claude" label, and a browser writes the same Y.Doc
   directly, so it could forge that label on its own comment. A transaction whose
   origin is a browser `Connection` (editors and viewers alike; the server's own
   writes have a string origin) has `via` taken off every comment or thread it
   added or changed, in a correcting transaction right after; other metadata keys
   stay. It is cleaned, not refused, because Hocuspocus can only refuse by closing
   the connection and a browser legitimately replays what the server missed,
   possibly including a real `via` (a refusal would lock that person out of the
   note). Other open tabs may see a forged `via` for the instant between the two
   updates; the store is debounced, so it is not stored in practice, and the correction's own store overwrites it. Only the comments a transaction touched are
   looked at, so resolving or replying never strips a server-written `via`. A
   forged `via` written before this guard stays in the stored doc until its
   comment is next written to by a client.

3. **Re-check open connections** ([`access.js`](access.js)). Opening a
   document used to be the only check, so somebody removed from a project
   or a note's share list kept access until they closed the tab. Every
   `ACCESS_RECHECK_MS` (default 60 s) each open connection is asked about
   again: one `POST collab/access/check/batch/` per token, naming all its
   documents (100 a request, one request at a time; MIP-2735). An api without
   that route, or one that answers the batch with a 500 (one document it fails
   on must not stop the rest being re-checked), is asked once per document and
   token, at most 8 in flight. Each document's answer is the same either way:
   - **refused** → closed with `4403 Forbidden`, or `4401 Unauthorized` for
     an expired token (the provider then stops retrying with it);
   - **role changed** → `readOnly` follows it in place, no reconnect;
   - **no answer** (Django down, 5xx) → left alone. The connection was let in
     by a real check, and a Django blip must not drop every open editor. The
     sweep logs it as one warning (how many checks, and why), not a line per
     document;
   - **429** (the person is over their own request limit) three re-checks in a
     row, with no real answer between them → closed with `4205`. The provider
     reconnects, and opening asks Django first.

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

6. **Server-side comment reads.** A note's comments live in the same Yjs doc
   (the `threads` map, plus a `comment` mark on the commented text), which
   genos-api cannot read from Postgres. `get_note` calls
   `POST /internal/documents/read-threads` with `{documentName}`
   ([`threadsRead.js`](threadsRead.js)) and gets every thread back: its
   comments (author id, times, body as BlockNote blocks), resolved state and
   anchor text (MIP-1064). It is read-only and never creates a document: an
   open doc is read from memory, otherwise from the stored state, and a note
   nobody has opened has no threads. Same token as `replace-blocks`; only
   `my-note:`, `task-note:` and `chat-note:` documents can be read.

7. **Server-side comment writes: reply and resolve.** genos-api's MCP tools
   `reply_to_note_comment` and `resolve_note_comment` call
   `POST /internal/documents/reply-thread` with
   `{documentName, threadId, userId, text, metadata?}` and
   `POST /internal/documents/resolve-thread` with
   `{documentName, threadId, userId, mayResolveAny}`
   ([`threadsWrite.js`](threadsWrite.js), MIP-1100). Starting a thread on a
   passage is `create-thread`, described after this.

   The write is made by BlockNote's own `YjsThreadStore` (`addComment`,
   `resolveThread`) on the live doc's `threads` map, inside a Hocuspocus
   direct connection, so ids, times and fields are exactly what an editor
   writes and an open editor gets it as a normal broadcast. A reply is plain
   text, one paragraph per non-empty line (the editors' comment schema is
   paragraph-only), and its only allowed `metadata` is
   `{via: {kind, app?}}`, how it arrived, reduced to what any reader of the
   note may know (never a key's name or a connection id: the whole doc goes to
   every reader). Checked inside the same transaction: the thread exists and
   is not soft-deleted; **resolving** needs the thread's author
   (`comments[0].userId`) or `mayResolveAny` (genos-api sets it for the note's
   owner), which is narrower than the editor, where any commenter can resolve
   (`DefaultThreadStoreAuth.canResolveThread` is `true`); resolving a resolved
   thread changes nothing (`alreadyResolved`). Neither endpoint creates a
   document (a note nobody opened answers 404). Same token as `replace-blocks`;
   only `my-note:`, `task-note:` and `chat-note:` documents.

   **Starting a thread** (`POST /internal/documents/create-thread`, MIP-1644,
   [`threadsCreate.js`](threadsCreate.js)) takes
   `{documentName, userId, text, anchorText, blockId?, occurrence?, metadata?}`
   and makes TWO writes in one Yjs transaction: the thread, by BlockNote's own
   `YjsThreadStore.createThread` (the call the editor's composer makes), and a
   `comment` mark on the anchor text. The mark is not hand-built: a scratch
   ProseMirror node carrying it goes through y-prosemirror's `updateYFragment`
   (what the editor's sync plugin writes with) and the attribute it produces
   (`comment--<hash>`: the comment mark may overlap, so y-prosemirror keys it
   with a hash of the mark) is put on the live text with `XmlText.format`. The
   hash function is not exported by y-prosemirror and is never reimplemented.
   Nothing else in the body changes, and the anchor is found by walking the live
   doc read-only, never with `yXmlFragmentToBlocks` (see `edit-block` below for
   why). The anchor is plain text, matched exactly (case and spacing, repeats
   counted without overlapping) inside ONE run of ONE block's own text, so a
   mention or other chip splits it, and nested blocks are their own. It is
   refused, writing nothing, with a `code`: `anchor_not_found` (also when it is
   only in a code, math or diagram block, whose schema allows no `comment` mark;
   `blockedBlocks` says so), `anchor_ambiguous` (409: `matches`, `blockIds`),
   `block_not_found`, `occurrence_out_of_range`, `no_document` (404; none is
   created). A thread whose mark could not be written is taken back in the same
   transaction. `metadata` is the same reduced `{via: {kind, app?}}`.

   **A note nobody opened** answers 404 `no_document` and creates nothing, unless the request carries
   `seedBlocks`, the note's stored body (MIP-1670: genos-api sends it only after that refusal). Then the
   document is made from it by the same `applyBlocksToDoc` the body push uses, and the thread and mark are
   written in the same transaction: what a person opening the note and commenting would have produced. Every
   check that could refuse (the body not fitting the editor's schema, `seed_invalid`, the anchor, the block, the
   occurrence) runs FIRST on a scratch document, so a refusal creates no document. Seeding happens only if the
   document is still empty when the write runs, so a person's editor that got there first keeps its copy (a body
   seeded twice appears twice, MIP-921), and the blocks keep the ids they are sent with (genos-api sends the ids
   it showed the caller, MIP-1672). The answer says `seeded: true` when it made the document.

   **Deleting one comment** (`POST /internal/documents/delete-comment`, MIP-3672,
   [`threadsDelete.js`](threadsDelete.js)) takes `{documentName, commentId, userId}` and is how genos-api
   carries out the answer to a report of a comment that lives in a document. It leaves what the editor's Delete
   button leaves: the comment is out of its thread, and the thread goes with its last comment. The answer is
   `deleted: true`, or `deleted: false` when there is no such comment (or no such document; none is created).
   `userId` is the author genos-api read with the comment; when the comment with this id is by somebody else
   nothing is deleted (409). Who may ask for it is genos-api's check. Same token, for `task-body:` documents too.

8. **Server-side block edits: read and change ONE block of a note** (MIP-1646).
   genos-api's MCP tool `edit_note_block` (and `get_note` with `include_blocks`)
   call `POST /internal/documents/read-blocks` with `{documentName}` and
   `POST /internal/documents/edit-block` with
   `{documentName, blockId, op, blocks?, baseBlockHash?}`
   ([`blockEdit.js`](blockEdit.js)), `op` being `replace` (the block and its
   children become `blocks`), `insert_after`, `insert_before` or `delete`. It runs HERE, on the
   live doc, because the editor autosaves a note's `body` to genos-api only
   after a pause: a splice made on the API's copy and pushed back whole could
   undo words typed seconds ago in other blocks.

   The edit is **surgical**: only the target `blockContainer` is removed and/or
   inserted in the live Yjs tree, in one transaction. Every other block keeps
   its Yjs nodes and everything on them (comment anchors included), and open
   editors get an ordinary update. A replaced block's first new block keeps its
   id, so a link to the block still opens it. A caller-supplied block id is
   dropped (ids are BlockNote's to assign). Refused with nothing written: no
   such block (404 `block not found`), `baseBlockHash` no longer names the block
   as it is now (409), bad `op` or a block the schema cannot hold, tried on a
   scratch doc first (400). A document nobody opened answers 404
   `document not found`, and nothing is created: genos-api then edits its
   stored body, which is the truth for such a note.

   **Never read the live doc with `yXmlFragmentToBlocks`.** y-prosemirror
   DELETES from the Yjs doc any text it cannot map onto the schema it is given.
   Read with the headless schema (which has no `comment` mark), it wiped the
   commented text from the live doc (measured). `readDocBlocks` therefore reads
   a COPY of the doc, through a reader editor that has `CommentMark`, so a
   commented block still reads in full and a mark a newer editor adds costs the
   copy, never the live doc. `read-blocks` answers every block (children too,
   in document order) with `id`, `type`, `depth`, `parentId`, `text`, `hash` and
   `hasChildren`, or `exists: false` for a note nobody opened. Same token as
   `replace-blocks`; only `my-note:`, `task-note:` and `chat-note:` documents.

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
| `JWT_SECRET`     | _unset_            | The Django backend's HS256 secret. Verifies tokens only while `JWT_ACCEPT_HS256` is on. The server exits unless it or `JWT_PUBLIC_KEY` can verify tokens. Removed from this service at the MIP-2243 cutover. |
| `JWT_PUBLIC_KEY` | _unset_            | The api's RS256 public key (PEM; `\n` escapes accepted). With it this service can verify tokens but never mint one (MIP-2243). |
| `JWT_EXTRA_PUBLIC_KEYS` | _unset_   | More PEM public keys that only verify, while the api's key pair is rotated (MIP-2687). Anything that is not a public key stops the boot. |
| `JWT_ACCEPT_HS256` | `true`           | `false` ends the HS256 transition window: a token signed with the shared secret, forged or real, is refused. |
| `DJANGO_BASE_URL`| `http://python:8890/api/v2` | Base URL for the document access check. **Required off docker-compose.** Plain `http://` only to a private host (`*.railway.internal`, a private IP, a compose service name): the check forwards each user's JWT. |
| `COLLAB_INTERNAL_SECRET` | _unset_    | Verifies genos-api's body push (`/internal/documents/replace-blocks`), comment read (`/internal/documents/read-threads`) and comment writes (`/internal/documents/create-thread`, `/internal/documents/reply-thread`, `/internal/documents/resolve-thread`, `/internal/documents/delete-comment`). Same value as genos-api's `COLLAB_INTERNAL_SECRET`, and must differ from `JWT_SECRET` (the server exits if they match). Unset turns the endpoint off (503). |
| `PG_HOST`        | `pg`               | Postgres host.                                                        |
| `PG_PORT`        | `5432`             | Postgres port.                                                        |
| `PG_DATABASE`    | `origin`           | Database name (the one docker-compose and genos-api use). Before MIP-1638 the default was the legacy `chat_app`: a host that relied on it must now set `PG_DATABASE=chat_app`. Railway, the GCP Terraform and docker-compose all set it explicitly. |
| `PG_USER`        | `postgres`         | Database user.                                                        |
| `PG_PASSWORD`    | _required_         | Database password. The server exits without it.                       |
| `PG_SSLMODE`     | `require`          | Postgres TLS, as libpq names it: `require` (encrypted, certificate unchecked), `verify-ca`, `verify-full`, or `disable`. `disable` is allowed only to loopback or a compose service name; `prefer` / `allow` are refused because they fall back to plaintext. |
| `PG_SSLROOTCERT` | _system CAs_       | Path to a PEM CA bundle for `verify-ca` / `verify-full`.              |
| `ACCESS_RECHECK_MS` | `60000`         | How often open connections are re-checked with Django. Bounds how long a revoked user keeps a document. |
| `COLLAB_MAX_UPDATE_BYTES` | `5242880` (5 MiB) | Largest single message a client may send; a bigger one closes that connection (close code 1009) and is logged. `0` = off. |
| `COLLAB_MAX_DOCUMENT_BYTES` | `5242880` (5 MiB) | Stored size of one document. At the cap, messages that write to it are refused and logged (the connection that sent it is closed with code 1009); reading it still works. `0` = off. |
| `COLLAB_CONNECTS_PER_MINUTE` | `120` | Connection attempts per client address per minute; over it the address is refused for `COLLAB_CONNECT_BAN_SECONDS`. `0` = off. |
| `COLLAB_CONNECT_BAN_SECONDS` | `120` | How long an address that went over stays refused. |
| `COLLAB_TRUSTED_PROXY_HOPS` | `1` | Proxies in front of this server (Railway's edge is one). The client address is the `X-Forwarded-For` entry that many places from the right, so a client cannot choose it. `0` = use the socket's own address. |
| `TRUST_CLOUDFLARE_IP` | off | `1` when every connection comes through our Cloudflare zone. The client address is then `CF-Connecting-IP`, believed only when the last `X-Forwarded-For` entry is inside a published Cloudflare range ([`cloudflare.js`](cloudflare.js)). Check the range list with `node scripts/check-cloudflare-ranges.mjs`. |

**A database login of its own (MIP-3828).** The server needs its two tables and a few columns that
tell whether a document's note or task still exists. `ownLogin.js` makes the login `genos_collab` with
exactly those rights (the list is `READS` in that file), so this service can read no accounts, chats,
files or keys. Run it once as the tables' owner, and again whenever `READS` changes; it can be repeated:

```
PG_HOST=... PG_USER=<owner> PG_PASSWORD=... OWN_LOGIN_PASSWORD=<at least 24 characters> node ownLogin.js
```

Then set `PG_USER=genos_collab` and that password on this service; the orphan sweep takes both from it.
The way back is the old `PG_USER` and `PG_PASSWORD`. A query that names a new column of genos-api's
tables is refused until `READS` has it and the script has run: do that before the release. Start the
server once as the owner on an empty database, because the login may not create tables.

The image sets `NODE_OPTIONS=--max-old-space-size=384` for a 500 MB container. Change the heap size
together with the service's memory limit.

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
export PG_HOST=localhost PG_DATABASE=origin PG_USER=postgres PG_PASSWORD=postgres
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

The [`Dockerfile`](Dockerfile) is `node:24-trixie-slim` and exposes port `8891`.

## Deployment (Railway)

Configured on the Railway service (declared in genos-platform `.railway/railway.ts`):

- **Builder:** the [`Dockerfile`](Dockerfile), base image pinned by digest.
  Railway uses it although `.railway/railway.ts` names Nixpacks (MIP-2635)
- **Install scripts:** off for every npm command in this repo (`.npmrc`,
  `ignore-scripts=true`), including any `npm ci` a builder adds itself (MIP-2269).
  `installScripts.test.js` fails if a locked package starts to declare one.
- **Start:** `node server.js`
- **Health check:** `/` (120s timeout). It answers only once Postgres is
  reachable, so a deploy that can't connect keeps the previous one serving.
- **Restart policy:** `ON_FAILURE`
- **Instances:** one. Two people on different instances do not see each other's
  typing, as nothing passes it between them. A save keeps what another process
  saved (`documentStore.js`), so a deploy's hand-over loses nothing.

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
[`threadsWrite.test.js`](threadsWrite.test.js) checks reply and resolve against what BlockNote's own `YjsThreadStore` writes, with a connected provider as the open editor, and [`threadsDelete.test.js`](threadsDelete.test.js) does the same for deleting a comment;
[`server.test.js`](server.test.js) boots the real entry point to check its
refusals and that it asks Postgres for TLS),
and a Docker build that imports each module from the image, since the
`Dockerfile` copies source files by name.

A separate report-only job runs [Semgrep](https://semgrep.dev/) (free rule packs
`p/javascript` and `p/nodejs`, test files left out): findings are printed in the
job log and do not fail it. To silence a reviewed finding, put
`// nosemgrep: <rule id>` above the line with the reason.

## Orphan sweep (`yjs_documents` rows outliving their note or task)

Deleting a note or task in genos-api never reaches this table, so the Yjs
document of a deleted note or task stays here (MIP-728 / MIP-812). genos-api
cannot remove it (this service writes the table), and nothing tells collab
about a delete (the api→collab calls are `replace-blocks`, `read-threads`, `create-thread`, `reply-thread` and `resolve-thread`, none about a delete), so the cleanup
is a sweep you run on demand, not an on-delete hook.

```
npm run sweep:orphans                       # DRY RUN: counts only, deletes nothing
npm run sweep:orphans -- --delete           # actually delete (read "Before --delete")
```

**Scheduled run (MIP-1823).** A Railway cron service, `collab-orphan-sweep`, runs
`node cron-sweep-orphans.js` once a day. It is the same sweep with the defaults above
(30 grace days, `--max-delete` 100, soft-deleted tasks report-only) and no flags. It is a
**dry run** unless the service variable `COLLAB_SWEEP_DELETE` is `1` or `true`. Any other
value is a dry run too, with a warning. The run logs the report's counts and exits 0 (done),
2 (a guard aborted, nothing deleted) or 1 (other error), so a failed run is red in Railway.
It cannot write a `CronHeartbeat` row (collab has no write access to genos-api's database), so it
reports each run to genos-api instead (MIP-1858): `started`, then `succeeded` or `failed` with the
exception's type only, `POST {DJANGO_BASE_URL}/health/cron/collab-orphan-sweep/`, bearer
`EXTERNAL_CRON_HEARTBEAT_TOKEN`. genos-api records it like a `--heartbeat` cron, so a run that stops
raises the missed-run alert. The report is best effort: a heartbeat that does not arrive is a warning
in the log and never changes the exit code. Each report is tried 3 times (15 s each, pauses of 3 s and 8 s)
and the warning names the error code (for example `ENETUNREACH`), never the URL or token. Both services need the same `EXTERNAL_CRON_HEARTBEAT_TOKEN`,
and the cron needs `DJANGO_BASE_URL` (the API base, as the server uses it). Without them the log says
which one is unset.
The service definition lives in genos-api `.railway/railway.ts` (the `crons` partial) and the
operator steps in genos-docs `operations/COLLAB_ORPHAN_SWEEP.md`.

Flags: `--grace-days N` (default 30), `--max-delete N` (default 100; a run that
would delete more aborts whole), `--include-soft-deleted-tasks` (see below).
Exit code 0 on success, 2 when a guard aborted the run, 1 on any other error.

A run that deletes also removes the rows of `yjs_comment_authors` that are older than the grace period and
whose document has no row in `yjs_documents`, and prints how many. When they belong to more than
`--max-delete` documents, or no document is stored at all, it leaves them and says so. `documents/forget` removes a document's rows at once.

**What counts as an orphan.** Only these are ever deleted:

| Document | Parent table (genos-api, read-only) | Deleted when |
| --- | --- | --- |
| `my-note:<id>` | `origin_personalnotemaster` | row is gone |
| `task-note:<id>` | `origin_tasknotemaster` | row is gone |
| `chat-note:<id>` | `origin_chatnotemaster` | row is gone |
| `task-body:<id>` | `origin_taskmaster` | row is gone |
| `task-body:<id>` | `origin_taskmaster` + `origin_taskactivity` | only with `--include-soft-deleted-tasks`: `is_deleted` is true and the latest `deleted` activity is older than the grace |

"Row is gone" also requires the document itself to have been idle for the grace
period. Notes are hard-deleted with no deletion time, so a document going quiet
is the only clock there is. Nothing else is ever deleted: a live parent keeps
its document; a task that is soft-deleted stays (a soft-deleted task can be
restored and its comment threads live only in the document) unless the flag is
given, and then only past the grace with a recorded delete time; a name that is
not exactly `<my-note|task-note|chat-note|task-body>:<positive integer, no
leading zero>` is reported and kept; an id above the highest id the parent
table holds is reported and kept (it points at the wrong database or a restored
copy, not at a deleted row).

**Connections.** `PG_*` (as `server.js`) reaches `yjs_documents`. The parent
tables are read over `API_PG_HOST/PORT/DATABASE/USER/PASSWORD/SSLMODE/SSLROOTCERT`,
each falling back to the matching `PG_*` (right when both live in one database,
as in docker-compose). The parent connection, and the document connection of a
dry run, are forced read-only by Postgres. Only `SELECT` on the four parent
tables and `origin_taskactivity`, plus `DELETE` on `yjs_documents`, is needed.
The sweep never reads the `data` column and never prints a document name: the
report is counts per family and verdict, the id range of what would be deleted,
and a count of unparseable names. No unparseable name is printed, not even a
masked shape: its letters can be content too (MIP-1859).

**Guards that abort the run** (nothing deleted): a parent table that does not
exist or is empty; a lookup error; more candidates than `--max-delete`. The
candidates are computed twice and only those both passes agree on are deleted,
and the `DELETE` itself carries `updated_at < cutoff`, so a document saved
during the run survives.

**Before `--delete`:** run the dry run and read it; check `PG_*` / `API_PG_*`
point at the database genos-api actually uses (the "examined" count and the
per-family `live` counts should look like your real notes and tasks); take a
backup or confirm point-in-time recovery, since a deleted document (comment
threads included) cannot be rebuilt; and set `--max-delete` to a little above
the dry run's "would delete".
