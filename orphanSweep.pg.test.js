// orphanSweep.js against a real Postgres (MIP-812). CI has none, so this is
// skipped unless SWEEP_TEST_PG_ADMIN_URL points at a server where the test may
// create (and drop) a THROWAWAY database, e.g. the local docker one:
//
//   SWEEP_TEST_PG_ADMIN_URL=postgres://postgres:postgres@localhost:15432/postgres npm test
//
// It creates `sweep_test_<random>`, builds the few parent tables the sweep
// reads (same names and columns as genos-api's), and drops the database
// afterwards. It never connects to any other database.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import { SweepAbort, poolConfig, sweep } from "./orphanSweep.js";

const ADMIN_URL = process.env.SWEEP_TEST_PG_ADMIN_URL;
const skip = ADMIN_URL ? false : "set SWEEP_TEST_PG_ADMIN_URL to run against a throwaway Postgres database";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date();
const ago = (days) => new Date(NOW.getTime() - days * DAY);

const dbName = `sweep_test_${randomBytes(4).toString("hex")}`;
let admin;
let env;
const pools = [];

const pool = (readOnly, prefix = "") => {
    const p = new pg.Pool(poolConfig(env, { prefix, readOnly }));
    pools.push(p);
    return p;
};

before(async () => {
    if (skip) return;
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    const u = new URL(ADMIN_URL);
    env = {
        PG_HOST: u.hostname,
        PG_PORT: u.port || "5432",
        PG_USER: decodeURIComponent(u.username),
        PG_PASSWORD: decodeURIComponent(u.password),
        PG_DATABASE: dbName,
        PG_SSLMODE: "disable",
    };
});

after(async () => {
    if (skip) return;
    await Promise.allSettled(pools.map((p) => p.end()));
    // Plain DROP, retried: ended pools can take a moment to disappear
    // server-side, and FORCE would kill them mid-close and raise late errors.
    for (let attempt = 0; ; attempt++) {
        try {
            await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
            break;
        } catch (err) {
            if (err.code !== "55006" || attempt >= 50) throw err;
            await new Promise((r) => setTimeout(r, 100));
        }
    }
    await admin.end();
});

async function reset({ withParents = true } = {}) {
    const c = new pg.Client({ ...poolConfig(env, { prefix: "", readOnly: false }), max: undefined });
    await c.connect();
    try {
        await c.query(`
            DROP TABLE IF EXISTS yjs_documents, origin_personalnotemaster, origin_tasknotemaster,
                origin_chatnotemaster, origin_taskmaster, origin_taskactivity;
            CREATE TABLE yjs_documents (
                document_name VARCHAR(255) PRIMARY KEY,
                data BYTEA NOT NULL,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            );`);
        if (withParents) {
            await c.query(`
                CREATE TABLE origin_personalnotemaster (note_id BIGSERIAL PRIMARY KEY);
                CREATE TABLE origin_tasknotemaster (note_id BIGSERIAL PRIMARY KEY);
                CREATE TABLE origin_chatnotemaster (note_id BIGSERIAL PRIMARY KEY);
                CREATE TABLE origin_taskmaster (task_id BIGSERIAL PRIMARY KEY, is_deleted BOOLEAN NOT NULL DEFAULT FALSE);
                CREATE TABLE origin_taskactivity (activity_id BIGSERIAL PRIMARY KEY, task_id BIGINT NOT NULL,
                    action_type VARCHAR(48) NOT NULL, ts_created_at TIMESTAMP WITH TIME ZONE NOT NULL);`);
        }
    } finally {
        await c.end();
    }
}

async function exec(sql, params) {
    const c = new pg.Client(poolConfig(env, { prefix: "", readOnly: false }));
    await c.connect();
    try {
        return await c.query(sql, params);
    } finally {
        await c.end();
    }
}

const doc = (name, daysIdle) =>
    exec("INSERT INTO yjs_documents (document_name, data, updated_at) VALUES ($1, $2, $3)", [
        name,
        Buffer.from(`content-of-${name}`),
        ago(daysIdle),
    ]);
const names = async () => (await exec("SELECT document_name FROM yjs_documents ORDER BY 1")).rows.map((r) => r.document_name);

// Parents: notes 1..3 exist (4+ were hard-deleted); tasks 1 live, 2 soft-deleted
// (DELETED activity 400 days ago), 3 soft-deleted 3 days ago, 4 soft-deleted with
// no activity; 5 was hard-deleted.
async function seedParents() {
    for (const t of ["origin_personalnotemaster", "origin_tasknotemaster", "origin_chatnotemaster"]) {
        await exec(`INSERT INTO ${t} (note_id) SELECT g FROM generate_series(1, 10) g`);
    }
    await exec("INSERT INTO origin_taskmaster (task_id, is_deleted) VALUES (1,false),(2,true),(3,true),(4,true),(10,false)");
    await exec("INSERT INTO origin_taskactivity (task_id, action_type, ts_created_at) VALUES (2,'deleted',$1),(3,'deleted',$2)", [
        ago(400),
        ago(3),
    ]);
    // Hard-delete note 8 and task rows beyond: ids 8/9 are gaps below the max id.
    await exec("DELETE FROM origin_personalnotemaster WHERE note_id IN (8, 9)");
    await exec("DELETE FROM origin_tasknotemaster WHERE note_id = 8");
}

const runSweep = (extra = {}) =>
    sweep({
        yjsPool: pool(!extra.apply),
        apiPool: pool(true, "API_"),
        ...extra,
    });

test("parent live / parent gone / within grace / unparseable / soft-deleted, against real SQL", { skip }, async () => {
    await reset();
    await seedParents();
    await doc("my-note:1", 900); // live
    await doc("my-note:8", 900); // parent hard-deleted, idle -> deletable
    await doc("my-note:9", 5); // parent hard-deleted, written within grace -> kept
    await doc("task-note:8", 900); // deletable
    await doc("chat-note:2", 900); // live
    await doc("task-body:1", 900); // live
    await doc("task-body:2", 900); // soft-deleted long ago -> report-only
    await doc("task-body:3", 900); // soft-deleted recently -> report-only
    await doc("task-body:4", 900); // soft-deleted, no time -> report-only
    await doc("task-body:7", 900); // hard-deleted task, below max id -> deletable
    await doc("task-body:11", 900); // above max id (10) -> unexplained, kept
    await doc("my-note:012", 900); // not canonical
    await doc("legacy-thing", 900); // unknown

    const before = await names();
    const dry = await runSweep();
    assert.equal(dry.deleted, 0);
    assert.equal(dry.summary.wouldDelete, 3);
    assert.deepEqual(await names(), before, "a dry run leaves every row");

    const applied = await runSweep({ apply: true });
    assert.equal(applied.deleted, 3);
    assert.deepEqual(
        (await names()).filter((n) => !before.includes(n)),
        [],
    );
    assert.deepEqual(
        before.filter((n) => !["my-note:8", "task-note:8", "task-body:7"].includes(n)),
        await names(),
        "only the three orphans were removed",
    );
});

test("soft-deleted tasks go only with the flag, only past the grace, only with a delete time", { skip }, async () => {
    await reset();
    await seedParents();
    for (const n of ["task-body:1", "task-body:2", "task-body:3", "task-body:4"]) await doc(n, 900);
    const res = await runSweep({ apply: true, includeSoftDeletedTasks: true });
    assert.equal(res.deleted, 1);
    assert.deepEqual(await names(), ["task-body:1", "task-body:3", "task-body:4"]);
});

test("the records of who sent comments go with a document that is gone, after the grace period", { skip }, async () => {
    await reset();
    await seedParents();
    await doc("my-note:1", 900); // live
    await doc("my-note:8", 900); // parent hard-deleted -> deletable
    await exec("CREATE TABLE yjs_comment_authors (document_name VARCHAR(255), first_seen TIMESTAMPTZ)");
    const record = (name, days) => exec("INSERT INTO yjs_comment_authors VALUES ($1, $2)", [name, ago(days)]);
    await record("my-note:1", 900);
    await record("my-note:8", 900);
    await record("my-note:9", 900); // its document went another way
    await record("my-note:10", 5); // not stored yet
    const left = async () => (await exec("SELECT document_name FROM yjs_comment_authors ORDER BY 1")).rows.map((r) => r.document_name);
    await runSweep();
    assert.equal((await left()).length, 4, "a dry run leaves every row");
    await runSweep({ apply: true });
    assert.deepEqual(await left(), ["my-note:1", "my-note:10"]);
    await record("my-note:20", 900);
    await record("my-note:21", 900);
    const capped = await runSweep({ apply: true, maxDelete: 1 });
    assert.match(capped.recordsError.message, /more than 1 documents/);
    await exec("DELETE FROM yjs_documents");
    const empty = await runSweep({ apply: true });
    assert.match(empty.recordsError.message, /no document is stored/);
    assert.equal((await left()).length, 4, "records stay when it is the documents that are missing");
    await exec("DROP TABLE yjs_comment_authors");
    await runSweep({ apply: true });
});

test("a restored task keeps its document even when an old DELETED activity exists", { skip }, async () => {
    await reset();
    await seedParents();
    await exec("UPDATE origin_taskmaster SET is_deleted = false WHERE task_id = 2");
    await doc("task-body:2", 900);
    const res = await runSweep({ apply: true, includeSoftDeletedTasks: true });
    assert.equal(res.deleted, 0);
    assert.deepEqual(await names(), ["task-body:2"]);
});

test("the command line says what a run did", { skip }, async () => {
    await reset();
    await seedParents();
    await doc("my-note:1", 900);
    await doc("my-note:8", 900);
    const cli = async (...args) => (await promisify(execFile)(process.execPath, ["sweep-orphans.js", ...args], { env: { ...process.env, ...env } })).stdout;
    const dry = await cli();
    assert.match(dry, /dry run: nothing was deleted/);
    assert.doesNotMatch(dry, /^deleted:/m);
    const applied = await cli("--delete");
    assert.match(applied, /^deleted: 1$/m);
    assert.doesNotMatch(applied, /dry run: nothing/);
    assert.deepEqual(await names(), ["my-note:1"]);
});

test("the cap aborts the whole delete", { skip }, async () => {
    await reset();
    await seedParents();
    await doc("my-note:8", 900);
    await doc("my-note:9", 900);
    await doc("task-note:8", 900);
    await assert.rejects(runSweep({ apply: true, maxDelete: 2 }), SweepAbort);
    assert.equal((await names()).length, 3);
});

test("empty or missing parent tables abort and delete nothing", { skip }, async () => {
    await reset(); // parents exist but are empty
    await doc("my-note:1", 900);
    await assert.rejects(runSweep({ apply: true }), /is empty/);
    assert.deepEqual(await names(), ["my-note:1"]);

    await reset({ withParents: false });
    await doc("my-note:1", 900);
    await assert.rejects(runSweep({ apply: true }), /does not exist/);
    assert.deepEqual(await names(), ["my-note:1"]);
});

test("the dry-run connection cannot write at all", { skip }, async () => {
    await reset();
    await doc("my-note:1", 900);
    const ro = pool(true);
    await assert.rejects(ro.query("DELETE FROM yjs_documents"), /read-only transaction/);
    assert.deepEqual(await names(), ["my-note:1"]);
});

test("a document written after planning survives the DELETE itself", { skip }, async () => {
    await reset();
    await seedParents();
    await doc("my-note:8", 900);
    await doc("my-note:9", 900);
    const real = pool(false);
    // An editor saves my-note:8 after both planning passes, just before the DELETE.
    const racing = {
        query: (...a) => real.query(...a),
        connect: async () => {
            const client = await real.connect();
            const query = client.query.bind(client);
            client.query = async (sql, ...rest) => {
                if (/^DELETE FROM yjs_documents/.test(sql)) {
                    await exec("UPDATE yjs_documents SET updated_at = NOW() WHERE document_name = 'my-note:8'");
                }
                return query(sql, ...rest);
            };
            return client;
        },
    };
    const res = await sweep({ yjsPool: racing, apiPool: pool(true, "API_"), apply: true });
    assert.equal(res.deleted, 1);
    assert.deepEqual(await names(), ["my-note:8"]);
});
