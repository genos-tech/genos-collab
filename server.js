import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import pg from "pg";
import jwt from "jsonwebtoken";
import { logger } from "./logger.js";
import { REPLACE_BLOCKS_PATH, handleReplaceBlocks } from "./bodyReplace.js";

const { Pool } = pg;

const PORT = parseInt(process.env.PORT || process.env.COLLAB_PORT || "8891", 10);

// This secret VERIFIES every connecting client's JWT (see onAuthenticate).
// It used to fall back to a public dev value — which, had the env var
// ever been dropped in production, would have let anyone forge a token
// for any user and edit any note they can name. Required unconditionally
// now (no NODE_ENV sniffing — the GCP Dockerfile doesn't set it): the
// docker-compose dev stack already provides JWT_SECRET, so the only
// setup that breaks is a bare `node server.js` with no env, and that
// breaks loudly at boot instead of silently accepting forged tokens.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    logger.error(
        "FATAL: JWT_SECRET is unset — client tokens cannot be " +
            "verified. Set JWT_SECRET to the same value as the api/sockets " +
            "JWT_SECRET_KEY."
    );
    process.exit(1);
}
// Django is reached by the `python` service name inside the docker-compose
// network, which only resolves there. Every non-compose deploy (Railway,
// etc.) MUST set DJANGO_BASE_URL (e.g. https://<backend-django-host>/api/v2);
// otherwise the role-check fetch in onLoadDocument fails with
// `ENOTFOUND python` and, since that check is fail-closed, every note
// document load is rejected.
const DJANGO_BASE_URL = process.env.DJANGO_BASE_URL || "http://python:8890/api/v2";

// Required for the same reason as JWT_SECRET (MIP-719): it used to fall
// back to "postgres", so a deploy that lost the variable would try the
// superuser's default password against the real database. The compose
// stack sets it.
const PG_PASSWORD = process.env.PG_PASSWORD;
if (!PG_PASSWORD) {
    logger.error("FATAL: PG_PASSWORD is unset. Set it to the Postgres password.");
    process.exit(1);
}

const pool = new Pool({
    host: process.env.PG_HOST || "pg",
    port: parseInt(process.env.PG_PORT || "5432", 10),
    database: process.env.PG_DATABASE || "chat_app",
    user: process.env.PG_USER || "postgres",
    password: PG_PASSWORD,
});

async function ensureTable() {
    await pool.query(`
    CREATE TABLE IF NOT EXISTS yjs_documents (
      document_name VARCHAR(255) PRIMARY KEY,
      data BYTEA NOT NULL,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
  `);
    logger.info("yjs_documents table ready");
}

// Ask Django whether `userId` may open `documentName`. Throws on deny —
// every call site is a hook where throwing is the refusal.
//
// Django owns the document-name grammar (`views/note/collab_access_views.py`).
// This file used to parse the `my-note:` / `task-note:` / `chat-note:`
// prefixes itself and map them to Django's numeric note-type constants by
// hand — a duplicated grammar across two repos, whose default for an
// unrecognised prefix was ALLOW. `task-body:` fell into that default, so
// any valid token could read and write any task's body.
async function assertMayOpen(documentName, context) {
    const token = context && context.token;
    if (!token) {
        logger.warn("denied: no token in context");
        throw new Error("Authentication required");
    }

    let res;
    try {
        res = await fetch(`${DJANGO_BASE_URL}/collab/access/check/`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ document_name: documentName }),
        });
    } catch (err) {
        // Fail-closed on transport errors. A Django outage must not become
        // a free-for-all read of every document.
        logger.error("access check fetch failed:", err);
        throw new Error("Permission check failed");
    }

    if (res.status === 200) return;
    if (res.status === 400 || res.status === 403 || res.status === 404) {
        logger.warn(
            `denied user=${context.userId} doc=${documentName} status=${res.status}`,
        );
        throw new Error("Access denied");
    }
    logger.error(
        `access check returned unexpected status=${res.status} for doc=${documentName}`,
    );
    throw new Error("Permission check failed");
}

const server = new Hocuspocus({
    port: PORT,
    address: "0.0.0.0",

    // Runs PER DOCUMENT, not per socket: Hocuspocus keys its hook payloads
    // by `documentName` and re-runs this for each one a connection opens
    // (`ClientConnection.ts` — the Authentication message carries the
    // document name, and `setUpNewConnection` is deferred until this
    // resolves).
    //
    // That is exactly why the authorization check belongs HERE and not in
    // `onLoadDocument`. `onLoadDocument` only fires on a COLD load:
    // `Hocuspocus.createDocument` returns an already-cached document
    // before `loadDocument` — where the hook lives — is ever reached. So
    // the Django role check was skipped for any note somebody already had
    // open, which is precisely the interesting case for a shared note. A
    // second user could join a colleague's open document with no check at
    // all, read and write.
    async onAuthenticate({ token, documentName }) {
        if (!token) {
            throw new Error("Authentication required");
        }

        let decoded;
        try {
            decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
        } catch {
            throw new Error("Invalid or expired token");
        }

        // A valid signature only says WHO you are. Django says what you
        // may open.
        const context = { userId: decoded.user_id, token };
        await assertMayOpen(documentName, context);
        return context;
    },

    // genos-api's server-side body write (MIP-694, see bodyReplace.js).
    // Hocuspocus answers every plain HTTP request with "200 OK" unless a
    // hook rejects; rejecting with an EMPTY error is its documented way to
    // say "handled, send nothing else".
    async onRequest({ request, response, instance }) {
        const path = (request.url || "").split("?")[0];
        if (path !== REPLACE_BLOCKS_PATH) return;
        const { status, body } = await handleReplaceBlocks({
            request,
            instance,
            secret: JWT_SECRET,
            logger,
        });
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
        throw null;
    },

    extensions: [
        new Database({
            async fetch({ documentName }) {
                const result = await pool.query(
                    "SELECT data FROM yjs_documents WHERE document_name = $1",
                    [documentName],
                );
                if (result.rows.length > 0) {
                    return new Uint8Array(result.rows[0].data);
                }
                return null;
            },

            async store({ documentName, state }) {
                await pool.query(
                    `INSERT INTO yjs_documents (document_name, data, updated_at)
           VALUES ($1, $2, NOW())
           ON CONFLICT (document_name)
           DO UPDATE SET data = $2, updated_at = NOW()`,
                    [documentName, Buffer.from(state)],
                );
            },
        }),
    ],
});

async function start() {
    logger.info(`Django base URL for role checks: ${DJANGO_BASE_URL}`);
    await ensureTable();
    await server.listen();
    logger.info(`Hocuspocus server running on port ${PORT}`);
}

start().catch((err) => {
    logger.error("Failed to start:", err);
    process.exit(1);
});
