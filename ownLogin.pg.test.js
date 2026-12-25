// ownLogin.js against a real Postgres: everything the server does works with its own login, and
// nothing else is readable (MIP-3828). Skipped unless SWEEP_TEST_PG_ADMIN_URL is set, as
// orphanSweep.pg.test.js is; it makes a THROWAWAY database and role and drops both.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import pg from "pg";
import * as Y from "yjs";

import { commentAuthors } from "./commentAuthors.js";
import { INTERNAL_AUDIENCE, handleForgetDocument } from "./documentForget.js";
import { sweep } from "./orphanSweep.js";
import { giveOwnLogin } from "./ownLogin.js";
import { TRANSACTION_ORIGIN } from "./threadsWrite.js";

const ADMIN_URL = process.env.SWEEP_TEST_PG_ADMIN_URL;
const skip = ADMIN_URL ? false : "set SWEEP_TEST_PG_ADMIN_URL to run against a throwaway Postgres database";
const SECRET = "s".repeat(40);

const PARENTS = `
    CREATE TABLE yjs_documents (document_name VARCHAR(255) PRIMARY KEY, data BYTEA NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE origin_personalnotemaster (note_id BIGSERIAL PRIMARY KEY, content TEXT);
    CREATE TABLE origin_tasknotemaster (note_id BIGSERIAL PRIMARY KEY, content TEXT);
    CREATE TABLE origin_chatnotemaster (note_id BIGSERIAL PRIMARY KEY, content TEXT);
    CREATE TABLE origin_taskmaster (task_id BIGSERIAL PRIMARY KEY, is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
        title TEXT, content TEXT, reporter_id UUID, assignee_id UUID);
    CREATE TABLE origin_taskactivity (activity_id BIGSERIAL PRIMARY KEY, task_id BIGINT NOT NULL, actor_id UUID,
        action_type TEXT, old_value TEXT, ts_created_at TIMESTAMPTZ DEFAULT NOW());
    CREATE TABLE origin_customuser (id UUID PRIMARY KEY, email TEXT);
    INSERT INTO origin_personalnotemaster (content) SELECT 'words' FROM generate_series(1, 9);
    INSERT INTO origin_taskmaster (title, content) SELECT 'Name', 'words' FROM generate_series(1, 9);
    INSERT INTO origin_taskmaster (is_deleted, title) VALUES (TRUE, '(deleted)');
    INSERT INTO origin_taskactivity (task_id, action_type) VALUES (10, 'status');
    INSERT INTO origin_taskactivity (task_id, actor_id, action_type) VALUES (9, gen_random_uuid(), 'status');`;

/** `work({ owner, pool, role })`: `owner` as the database's owner, `pool` with the login of its own. */
const withLogin = async (work) => {
    const id = randomBytes(4).toString("hex");
    const [name, role] = [`login_test_${id}`, `login_test_role_${id}`];
    const password = randomBytes(24).toString("hex");
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    const owner = new pg.Client({ connectionString: url.toString() });
    await owner.connect();
    url.username = role;
    url.password = password;
    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
        await owner.query(PARENTS);
        await commentAuthors({ pool: owner, logger: console }).ensureTable();
        await giveOwnLogin(owner, password, role);
        await giveOwnLogin(owner, password, role);
        await work({ owner, pool, role, password });
    } finally {
        await pool.end();
        await owner.end();
        await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
        await admin.end();
    }
};

const forget = (pool, documentName) => {
    const token = jwt.sign({}, SECRET, { audience: INTERNAL_AUDIENCE, expiresIn: 60 });
    const listeners = {};
    const request = {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        on(event, fn) {
            listeners[event] = fn;
            if (event === "end") {
                queueMicrotask(() => {
                    listeners.data?.(Buffer.from(JSON.stringify({ documentName })));
                    fn();
                });
            }
            return this;
        },
        destroy() {},
    };
    const instance = { closeConnections() {}, documents: new Map() };
    const logger = { info() {}, warn() {}, error: (...m) => console.error(...m) };
    return handleForgetDocument({ request, instance, pool, secret: SECRET, logger });
};

test("the server's own work goes through with its own login", { skip }, () =>
    withLogin(async ({ pool }) => {
        // Store and load a document, as server.js does.
        for (const name of ["my-note:3", "my-note:99", "task-body:9", "task-body:10"]) {
            await pool.query(
                `INSERT INTO yjs_documents (document_name, data, updated_at) VALUES ($1, $2, NOW() - INTERVAL '90 days')
                 ON CONFLICT (document_name) DO UPDATE SET data = $2, updated_at = NOW()`,
                [name, Buffer.from("x")],
            );
        }
        assert.equal((await pool.query("SELECT data FROM yjs_documents WHERE document_name = 'my-note:3'")).rowCount, 1);

        // Who sent a comment.
        const errors = [];
        const authors = commentAuthors({ pool, logger: { info() {}, error: (m) => errors.push(m) }, retryDelaysMs: [10] });
        await authors.ensureTable();
        const doc = new Y.Doc();
        doc.name = "task-body:9";
        authors.watch(doc);
        doc.transact(() => {
            const thread = new Y.Map();
            const comments = new Y.Array();
            const comment = new Y.Map();
            comment.set("id", "c1");
            comment.set("userId", "u1");
            comment.set("body", "hello");
            comments.push([comment]);
            thread.set("id", "t1");
            thread.set("comments", comments);
            doc.getMap("threads").set("t1", thread);
        }, TRANSACTION_ORIGIN);
        const written = () => pool.query("SELECT 1 FROM yjs_comment_authors WHERE document_name = 'task-body:9'");
        for (let i = 0; i < 50 && (await written()).rowCount === 0; i++) await new Promise((r) => setTimeout(r, 20));
        assert.equal((await written()).rowCount, 1);
        await authors.forget("task-body:9");
        assert.equal((await written()).rowCount, 0);
        assert.deepEqual(errors, []);

        // Forget: a task that was emptied goes, a task and a note that live stay.
        assert.equal((await forget(pool, "task-body:10")).status, 200);
        assert.equal((await forget(pool, "task-body:9")).status, 409);
        assert.equal((await forget(pool, "my-note:3")).status, 409);
        assert.equal((await forget(pool, "chat-note:3")).status, 200);

        // The sweep, with everything it can ask for.
        const result = await sweep({
            yjsPool: pool,
            apiPool: pool,
            apply: true,
            includeSoftDeletedTasks: true,
            now: () => new Date(),
        });
        assert.equal(result.recordsError, undefined);
    }),
);

test("nothing else can be read or changed", { skip }, () =>
    withLogin(async ({ pool }) => {
        for (const sql of [
            "SELECT * FROM origin_customuser",
            "SELECT content FROM origin_personalnotemaster",
            "SELECT content FROM origin_taskmaster",
            "SELECT content IS NULL FROM origin_taskmaster",
            "SELECT * FROM origin_taskmaster",
            "SELECT old_value FROM origin_taskactivity",
            "UPDATE origin_taskmaster SET title = 'x'",
            "DELETE FROM origin_taskactivity",
            "TRUNCATE yjs_documents",
            "DROP TABLE yjs_documents",
            "CREATE TABLE mine (id INT)",
            "CREATE ROLE another",
            "COPY yjs_documents TO PROGRAM 'cat'",
            "SELECT pg_read_file('postgresql.conf')",
        ]) {
            await assert.rejects(pool.query(sql), /permission denied|must be owner/, sql);
        }
    }),
);

test("a right that is no longer in the file is taken away, and the password is replaced", { skip }, () =>
    withLogin(async ({ owner, pool, role }) => {
        const may = async () =>
            (
                await owner.query(
                    `SELECT has_table_privilege($1, 'origin_customuser', 'SELECT') AS people,
                            has_column_privilege($1, 'origin_taskmaster', 'content', 'SELECT') AS bodies,
                            has_column_privilege($1, 'origin_taskmaster', 'title', 'SELECT') AS titles`,
                    [role],
                )
            ).rows[0];
        await owner.query(`GRANT SELECT ON origin_customuser TO ${role}`);
        await owner.query(`GRANT SELECT (content) ON origin_taskmaster TO ${role}`);
        assert.deepEqual(await may(), { people: true, bodies: true, titles: true });
        await giveOwnLogin(owner, "n".repeat(32), role);
        assert.deepEqual(await may(), { people: false, bodies: false, titles: true });
        await assert.rejects(pool.query("SELECT 1"), /password authentication failed/);
    }),
);

test("a short password is refused before anything is done", async () => {
    await assert.rejects(giveOwnLogin({}, "short"), /at least 24/);
    await assert.rejects(giveOwnLogin({}, undefined), /at least 24/);
});
