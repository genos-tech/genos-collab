import { readFileSync } from "node:fs";
import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import pg from "pg";
import { logger } from "./logger.js";
import { REPLACE_BLOCKS_PATH, handleReplaceBlocks } from "./bodyReplace.js";
import { POOL_LIMITS, commentAuthors } from "./commentAuthors.js";
import { READ_THREADS_PATH, handleReadThreads } from "./threadsRead.js";
import { REPLY_THREAD_PATH, RESOLVE_THREAD_PATH, handleReplyThread, handleResolveThread } from "./threadsWrite.js";
import { CREATE_THREAD_PATH, handleCreateThread } from "./threadsCreate.js";
import { DELETE_COMMENT_PATH, handleDeleteComment } from "./threadsDelete.js";
import { EDIT_BLOCK_PATH, READ_BLOCKS_PATH, handleEditBlock, handleReadBlocks } from "./blockEdit.js";
import { FORGET_DOCUMENT_PATH, handleForgetDocument } from "./documentForget.js";
import { accessHooks } from "./access.js";
import { normalizePem, parseBoolDefaultTrue } from "./tokenVerify.js";
import { limitsFromEnv, withFloodLimits } from "./floodLimits.js";
import { nosniffExtension } from "./securityHeaders.js";
import { isPrivateHost, pgSslConfig } from "./transport.js";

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
const JWT_SECRET = process.env.JWT_SECRET || "";
// MIP-2243: the api signs with a private key it alone holds; this server only gets the public
// key (PEM, `\n` escapes accepted). While the api still signs HS256 (the transition window) the
// shared secret verifies too; JWT_ACCEPT_HS256=false ends the window and refuses HS256.
const JWT_PUBLIC_KEY = normalizePem(process.env.JWT_PUBLIC_KEY || "");
// Verify-only keys while the api's key pair is rotated (MIP-2687).
const JWT_EXTRA_PUBLIC_KEYS = process.env.JWT_EXTRA_PUBLIC_KEYS || "";
const JWT_ACCEPT_HS256 = parseBoolDefaultTrue(process.env.JWT_ACCEPT_HS256);
if (!(JWT_PUBLIC_KEY || (JWT_SECRET && JWT_ACCEPT_HS256))) {
    logger.error(
        "FATAL: no way to verify client tokens. Set JWT_PUBLIC_KEY (the api's RS256 public key), " +
            "or JWT_SECRET (same value as the api/sockets JWT_SECRET_KEY) with JWT_ACCEPT_HS256 on."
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
// The access check forwards the user's own JWT (access.js), so plain http
// is allowed only to a private host: a compose service name, or Railway's
// `*.railway.internal` (MIP-621). Over the internet it has to be https.
{
    let url;
    try {
        url = new URL(DJANGO_BASE_URL);
    } catch {
        url = null;
    }
    if (!url || !["http:", "https:"].includes(url.protocol)) {
        logger.error("FATAL: DJANGO_BASE_URL must be an http(s) URL.");
        process.exit(1);
    }
    if (url.protocol === "http:" && !isPrivateHost(url.hostname)) {
        logger.error(
            `FATAL: DJANGO_BASE_URL is plaintext http:// to ${url.hostname}, which is ` +
                "not on a private network, and the access check sends user tokens " +
                "over it. Use https:// or the private domain."
        );
        process.exit(1);
    }
}

// Signs genos-api's body push to REPLACE_BLOCKS_PATH, and nothing else
// (MIP-621). It used to be JWT_SECRET, so this server's copy of the
// user-token key was also what let the api in. Same value as genos-api's
// COLLAB_INTERNAL_SECRET. Unset turns the endpoint off (503) rather than
// stopping the editor: the push is best-effort on the api side.
const COLLAB_INTERNAL_SECRET = process.env.COLLAB_INTERNAL_SECRET || "";
if (COLLAB_INTERNAL_SECRET && COLLAB_INTERNAL_SECRET === JWT_SECRET) {
    logger.error(
        "FATAL: COLLAB_INTERNAL_SECRET equals JWT_SECRET. Give the api's body push its own secret."
    );
    process.exit(1);
}
if (!COLLAB_INTERNAL_SECRET) {
    logger.warn(
        `COLLAB_INTERNAL_SECRET is unset, so ${REPLACE_BLOCKS_PATH} answers 503 ` +
            "and API body writes won't reach open editors."
    );
}

// Required for the same reason as JWT_SECRET (MIP-719): it used to fall
// back to "postgres", so a deploy that lost the variable would try the
// superuser's default password against the real database. The compose
// stack sets it.
const PG_PASSWORD = process.env.PG_PASSWORD;
if (!PG_PASSWORD) {
    logger.error("FATAL: PG_PASSWORD is unset. Set it to the Postgres password.");
    process.exit(1);
}

const PG_HOST = process.env.PG_HOST || "pg";

// TLS to Postgres (MIP-621), libpq-style. `require` (the default) encrypts
// without checking the certificate; `verify-full` checks it against
// PG_SSLROOTCERT (or the system CAs); `disable` is plaintext and only
// allowed to a loopback or compose-style host. See transport.js.
let ssl;
try {
    ssl = pgSslConfig({
        sslmode: process.env.PG_SSLMODE,
        host: PG_HOST,
        rootCert: process.env.PG_SSLROOTCERT
            ? readFileSync(process.env.PG_SSLROOTCERT, "utf8")
            : undefined,
    });
} catch (err) {
    logger.error(`FATAL: ${err.message}`);
    process.exit(1);
}

const database = {
    host: PG_HOST,
    port: parseInt(process.env.PG_PORT || "5432", 10),
    database: process.env.PG_DATABASE || "origin",
    user: process.env.PG_USER || "postgres",
    password: PG_PASSWORD,
    ssl,
};
const pool = new Pool(database);
const authorsPool = new Pool({ ...database, ...POOL_LIMITS });
// An idle connection that breaks is replaced at the next use.
authorsPool.on("error", (err) => logger.warn(`comment authors: database connection lost: ${err.message}`));

const authors = commentAuthors({ pool: authorsPool, logger });

async function ensureTable() {
    // Asked for first: a login with only the rights it needs (ownLogin.js) may not create tables,
    // and Postgres refuses CREATE TABLE IF NOT EXISTS then even when the table is there.
    const { rows } = await pool.query("SELECT to_regclass('yjs_documents') AS there");
    if (!rows[0]?.there) await pool.query(`
    CREATE TABLE IF NOT EXISTS yjs_documents (
      document_name VARCHAR(255) PRIMARY KEY,
      data BYTEA NOT NULL,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
  `);
    logger.info("yjs_documents table ready");
    // Not waited for: the editor runs without it (commentAuthors.js).
    authors.ensureTable();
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
    // IPv6 and IPv4 both. Railway's private network is IPv6-only on legacy
    // environments, and genos-api reaches this server there (MIP-621).
    address: "::",

    // Who may open which document, read-only or not, and the re-check that
    // keeps an open connection to what Django currently allows (access.js).
    //
    // Wrapped in the flood limits (floodLimits.js, MIP-2233): connection attempts
    // per address, the size of one message, and the stored size of one document.
    ...withFloodLimits(
        accessHooks({
            secret: JWT_SECRET,
            publicKey: JWT_PUBLIC_KEY,
            extraPublicKeys: JWT_EXTRA_PUBLIC_KEYS,
            acceptHs256: JWT_ACCEPT_HS256,
            djangoBaseUrl: DJANGO_BASE_URL,
            recheckMs: ACCESS_RECHECK_MS,
            logger,
            authors,
        }).hooks,
        { limits: limitsFromEnv(process.env, logger), logger },
    ),

    // genos-api's server-side body write (MIP-694, see bodyReplace.js).
    // Hocuspocus answers every plain HTTP request with "200 OK" unless a
    // hook rejects; rejecting with an EMPTY error is its documented way to
    // say "handled, send nothing else".
    async onRequest({ request, response, instance }) {
        const path = (request.url || "").split("?")[0];
        // Stored state only: reading or writing a thread must never create a document.
        const loadState = async (documentName) => {
            const result = await pool.query("SELECT data FROM yjs_documents WHERE document_name = $1", [
                documentName,
            ]);
            return result.rows.length > 0 ? new Uint8Array(result.rows[0].data) : null;
        };
        const handlers = {
            [REPLACE_BLOCKS_PATH]: handleReplaceBlocks,
            [READ_THREADS_PATH]: handleReadThreads,
            [REPLY_THREAD_PATH]: handleReplyThread,
            [RESOLVE_THREAD_PATH]: handleResolveThread,
            [CREATE_THREAD_PATH]: handleCreateThread,
            [DELETE_COMMENT_PATH]: handleDeleteComment,
            [READ_BLOCKS_PATH]: handleReadBlocks,
            [EDIT_BLOCK_PATH]: handleEditBlock,
        };
        // Needs the database, not just stored state (see documentForget.js).
        handlers[FORGET_DOCUMENT_PATH] = (args) => handleForgetDocument({ ...args, pool, authors });
        handlers[READ_THREADS_PATH] = (args) => handleReadThreads({ ...args, authors });
        const handler = Object.hasOwn(handlers, path) ? handlers[path] : null;
        if (!handler) return;
        const { status, body } = await handler({
            request,
            instance,
            loadState,
            secret: COLLAB_INTERNAL_SECRET,
            logger,
        });
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
        throw null;
    },

    extensions: [
        nosniffExtension,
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
    // The origin only: a URL with userinfo would put a password in the log.
    logger.info(`Django base URL for role checks: ${new URL(DJANGO_BASE_URL).origin}`);
    logger.info(`Postgres ${PG_HOST} TLS: ${ssl ? (ssl.rejectUnauthorized ? "verified" : "required, unverified") : "off"}`);
    await ensureTable();
    await server.listen();
    logger.info(`Hocuspocus server running on port ${PORT}`);
}

start().catch((err) => {
    logger.error("Failed to start:", err);
    process.exit(1);
});
