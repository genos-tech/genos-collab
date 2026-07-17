import { Hocuspocus } from "@hocuspocus/server";
import { Database } from "@hocuspocus/extension-database";
import pg from "pg";
import jwt from "jsonwebtoken";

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
    console.error(
        "[collab] FATAL: JWT_SECRET is unset — client tokens cannot be " +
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

const pool = new Pool({
    host: process.env.PG_HOST || "pg",
    port: parseInt(process.env.PG_PORT || "5432", 10),
    database: process.env.PG_DATABASE || "chat_app",
    user: process.env.PG_USER || "postgres",
    password: process.env.PG_PASSWORD || "postgres",
});

async function ensureTable() {
    await pool.query(`
    CREATE TABLE IF NOT EXISTS yjs_documents (
      document_name VARCHAR(255) PRIMARY KEY,
      data BYTEA NOT NULL,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
  `);
    console.log("[collab] yjs_documents table ready");
}

// Map a Hocuspocus `documentName` to (noteType, noteId). Returns null if
// the document isn't a note — `task-body:` and unknown patterns fall
// through to the legacy allow-all path. Note-type ids match the Django
// constants in `views/utils/note_role.py` (1=Personal, 2=Task, 3=Chat).
function parseNoteDocumentName(documentName) {
    if (!documentName || typeof documentName !== "string") return null;
    const colon = documentName.indexOf(":");
    if (colon === -1) return null;
    const prefix = documentName.slice(0, colon);
    const idStr = documentName.slice(colon + 1);
    const noteId = Number(idStr);
    if (!Number.isFinite(noteId) || noteId <= 0) return null;
    switch (prefix) {
        case "my-note":
            return { noteType: 1, noteId };
        case "task-note":
            return { noteType: 2, noteId };
        case "chat-note":
            return { noteType: 3, noteId };
        default:
            return null;
    }
}

const server = new Hocuspocus({
    port: PORT,
    address: "0.0.0.0",

    async onAuthenticate({ token }) {
        if (!token) {
            throw new Error("Authentication required");
        }

        try {
            const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
            // Stash the raw token in the connection context so `onLoadDocument`
            // can forward it to Django without re-verifying.
            return {
                userId: decoded.user_id,
                token,
            };
        } catch {
            throw new Error("Invalid or expired token");
        }
    },

    async onLoadDocument({ documentName, context }) {
        // Only note documents go through the role gate. `task-body:` and
        // any other prefix fall through unchanged (no behaviour change vs
        // pre-1.5). Gating those is a separate follow-up.
        const parsed = parseNoteDocumentName(documentName);
        if (!parsed) return;

        const token = context && context.token;
        if (!token) {
            console.warn("[collab] onLoadDocument denied: no token in context");
            throw new Error("Authentication required");
        }

        let res;
        try {
            res = await fetch(`${DJANGO_BASE_URL}/note/role/check/`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                    note_type: parsed.noteType,
                    note_id: parsed.noteId,
                }),
            });
        } catch (err) {
            // Fail-closed on transport errors. A Django outage shouldn't be
            // a free-for-all read of every document.
            console.error("[collab] note role check fetch failed:", err);
            throw new Error("Permission check failed");
        }

        if (res.status === 200) return; // allowed
        if (res.status === 403 || res.status === 404) {
            console.warn(
                `[collab] onLoadDocument denied user=${context.userId} doc=${documentName} status=${res.status}`,
            );
            throw new Error("Access denied");
        }
        console.error(
            `[collab] note role check returned unexpected status=${res.status} for doc=${documentName}`,
        );
        throw new Error("Permission check failed");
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
    console.log(`[collab] Django base URL for role checks: ${DJANGO_BASE_URL}`);
    await ensureTable();
    await server.listen();
    console.log(`[collab] Hocuspocus server running on port ${PORT}`);
}

start().catch((err) => {
    console.error("[collab] Failed to start:", err);
    process.exit(1);
});
