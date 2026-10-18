import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import pg from "pg";
import { logger } from "./logger.js";
import { REPLACE_BLOCKS_PATH, handleReplaceBlocks } from "./bodyReplace.js";
import { accessHooks } from "./access.js";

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
// otherwise the role-check fetch in onAuthenticate fails with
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

// How often every open connection is re-checked against Django (access.js).
// It bounds how long a revoked user keeps a document: removed from the
// project or the note's share list, they are cut off within this window.
// Number(), not parseInt: parseInt("1m") is 1, a re-check every millisecond.
const ACCESS_RECHECK_MS = Number(process.env.ACCESS_RECHECK_MS || "60000");
if (!(Number.isInteger(ACCESS_RECHECK_MS) && ACCESS_RECHECK_MS > 0)) {
    logger.error("FATAL: ACCESS_RECHECK_MS must be a positive number of milliseconds.");
    process.exit(1);
}

const server = new Hocuspocus({
    port: PORT,
    address: "0.0.0.0",

    // Who may open which document, read-only or not, and the re-check that
    // keeps an open connection to what Django currently allows (access.js).
    ...accessHooks({
        secret: JWT_SECRET,
        djangoBaseUrl: DJANGO_BASE_URL,
        recheckMs: ACCESS_RECHECK_MS,
        logger,
    }).hooks,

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
