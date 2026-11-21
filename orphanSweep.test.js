// orphanSweep.js (MIP-812): which yjs_documents rows are orphans, and the
// guards that stop the sweep deleting anything else. The SQL itself is
// exercised against a real Postgres in orphanSweep.pg.test.js.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
    SweepAbort,
    V,
    classifyDocument,
    formatReport,
    parseArgs,
    parseDocumentName,
    poolConfig,
    summarize,
    sweep,
} from "./orphanSweep.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-01T00:00:00Z");
const ago = (days) => new Date(NOW.getTime() - days * DAY);
const OPTS = { now: NOW, graceDays: 30, includeSoftDeletedTasks: false };

// ---- parsing --------------------------------------------------------------

test("the four known families parse to a family and a canonical id", () => {
    assert.deepEqual(parseDocumentName("my-note:12"), { family: "my-note", id: "12" });
    assert.deepEqual(parseDocumentName("task-note:1"), { family: "task-note", id: "1" });
    assert.deepEqual(parseDocumentName("chat-note:999"), { family: "chat-note", id: "999" });
    assert.deepEqual(parseDocumentName("task-body:7"), { family: "task-body", id: "7" });
});

test("anything else does not parse, including what genos-api's int() would accept", () => {
    for (const name of [
        "",
        "my-note",
        "my-note:",
        "my-note:0",
        "my-note:012",
        "my-note: 12",
        "my-note:+12",
        "my-note:1_2",
        "my-note:-3",
        "my-note:12 ",
        "my-note:12\n",
        "my-note:1.5",
        "my-note:١٢",
        "my-note:1234567890123456789",
        "MY-NOTE:12",
        "project-note:12",
        "my-note:12:13",
        "xmy-note:12",
        null,
        undefined,
        12,
    ]) {
        assert.equal(parseDocumentName(name), null, JSON.stringify(name));
    }
});

// ---- classification -------------------------------------------------------

const stateOf = ({ present = [], maxId = 1000n, deletedAt = [] } = {}) => ({
    "my-note": {
        present: new Map(present.map(([id, isDeleted]) => [id, { isDeleted: !!isDeleted }])),
        maxId,
        deletedAt: new Map(deletedAt),
    },
    "task-body": {
        present: new Map(present.map(([id, isDeleted]) => [id, { isDeleted: !!isDeleted }])),
        maxId,
        deletedAt: new Map(deletedAt),
    },
});

test("parent exists: the document is kept however old it is", () => {
    const state = stateOf({ present: [["5", false]] });
    assert.equal(classifyDocument({ name: "my-note:5", updatedAt: ago(900) }, state, OPTS), V.LIVE);
    assert.equal(classifyDocument({ name: "task-body:5", updatedAt: ago(900) }, state, OPTS), V.LIVE);
});

test("parent gone and the document idle past the grace: deletable", () => {
    assert.equal(classifyDocument({ name: "my-note:5", updatedAt: ago(31) }, stateOf(), OPTS), V.ORPHAN_MISSING);
});

test("parent gone but the document was written within the grace: kept", () => {
    assert.equal(classifyDocument({ name: "my-note:5", updatedAt: ago(29) }, stateOf(), OPTS), V.RECENT);
});

test("a missing or unreadable updated_at is treated as recent", () => {
    for (const updatedAt of [null, undefined, "2020-01-01", new Date("nope")]) {
        assert.equal(classifyDocument({ name: "my-note:5", updatedAt }, stateOf(), OPTS), V.RECENT);
    }
});

test("an unparseable name is never deletable, however old", () => {
    for (const name of ["scratch", "my-note:abc", "my-note:012", "other:5"]) {
        assert.equal(classifyDocument({ name, updatedAt: ago(900) }, stateOf(), OPTS), V.UNPARSEABLE);
    }
});

test("an id above anything the parent table has ever held is kept (wrong database?)", () => {
    const state = stateOf({ maxId: 100n });
    assert.equal(classifyDocument({ name: "my-note:101", updatedAt: ago(900) }, state, OPTS), V.UNEXPLAINED_ID);
    assert.equal(classifyDocument({ name: "my-note:100", updatedAt: ago(900) }, state, OPTS), V.ORPHAN_MISSING);
});

test("soft-deleted task: report-only unless the flag is set", () => {
    const state = stateOf({ present: [["5", true]], deletedAt: [["5", ago(400)]] });
    assert.equal(classifyDocument({ name: "task-body:5", updatedAt: ago(900) }, state, OPTS), V.SOFT_REPORT_ONLY);
});

test("soft-deleted task with the flag: needs a delete time past grace AND an idle document", () => {
    const opts = { ...OPTS, includeSoftDeletedTasks: true };
    const doc = (days) => ({ name: "task-body:5", updatedAt: ago(days) });
    // old delete time, idle document -> deletable
    assert.equal(
        classifyDocument(doc(900), stateOf({ present: [["5", true]], deletedAt: [["5", ago(400)]] }), opts),
        V.ORPHAN_SOFT_DELETED,
    );
    // deleted recently -> within the restore window
    assert.equal(
        classifyDocument(doc(900), stateOf({ present: [["5", true]], deletedAt: [["5", ago(3)]] }), opts),
        V.SOFT_IN_GRACE,
    );
    // no DELETED activity (purged, or a bulk update that writes none) -> no clock, keep
    assert.equal(classifyDocument(doc(900), stateOf({ present: [["5", true]] }), opts), V.SOFT_NO_TIMESTAMP);
    // deleted long ago but the document was edited since -> keep
    assert.equal(
        classifyDocument(doc(2), stateOf({ present: [["5", true]], deletedAt: [["5", ago(400)]] }), opts),
        V.RECENT,
    );
});

test("a restored (live) task is kept even with a stale DELETED activity", () => {
    const opts = { ...OPTS, includeSoftDeletedTasks: true };
    const state = stateOf({ present: [["5", false]], deletedAt: [["5", ago(400)]] });
    assert.equal(classifyDocument({ name: "task-body:5", updatedAt: ago(900) }, state, opts), V.LIVE);
});

// ---- a fake Postgres for the sweep() flow ---------------------------------

function fakeDb({ docs, tables, deleteOnlyIfMatches = true }) {
    const log = { sql: [], deletes: [], began: 0 };
    const answer = (sql, params = []) => {
        log.sql.push(sql);
        if (/to_regclass/.test(sql)) {
            const name = params[0];
            return { rows: [{ t: name === "yjs_documents" || name in tables ? name : null }] };
        }
        if (/FROM yjs_documents ORDER BY/.test(sql)) {
            return { rows: docs.map(([document_name, updated_at]) => ({ document_name, updated_at })) };
        }
        const table = /FROM (origin_\w+)/.exec(sql)?.[1];
        if (/LIMIT 1/.test(sql)) {
            const ids = Object.keys(tables[table].rows).map(BigInt);
            return { rows: ids.length ? [{ id: String(ids.reduce((a, b) => (a > b ? a : b))) }] : [] };
        }
        if (table === "origin_taskactivity") {
            return { rows: Object.entries(tables[table].deletedAt || {}).map(([id, deleted_at]) => ({ id, deleted_at })) };
        }
        if (table) {
            const rows = params[0].filter((id) => id in tables[table].rows).map((id) => ({ id, is_deleted: tables[table].rows[id] }));
            return { rows };
        }
        if (/^DELETE FROM yjs_documents/.test(sql)) {
            log.deletes.push(params);
            return { rowCount: params[0].length };
        }
        return { rows: [], rowCount: 0 };
    };
    const pool = {
        query: async (sql, params) => answer(sql, params),
        connect: async () => ({ query: async (sql, params) => answer(sql, params), release() {} }),
    };
    return { pool, log };
}

const PARENTS = {
    origin_personalnotemaster: { rows: { 1: false, 50: false } },
    origin_tasknotemaster: { rows: { 1: false } },
    origin_chatnotemaster: { rows: { 1: false } },
    origin_taskmaster: { rows: { 1: false, 2: true, 50: false }, deletedAt: { 2: ago(400) } },
    origin_taskactivity: { rows: {}, deletedAt: { 2: ago(400) } },
};
const DOCS = [
    ["my-note:1", ago(400)], // live
    ["my-note:7", ago(400)], // orphan
    ["my-note:8", ago(2)], // orphan but written recently
    ["task-body:2", ago(400)], // soft-deleted task
    ["task-body:9", ago(400)], // orphan
    ["scratch-doc", ago(400)], // unparseable
    ["my-note:012", ago(400)], // unparseable (not canonical)
];

test("dry run reports the orphans and issues no DELETE", async () => {
    const { pool, log } = fakeDb({ docs: DOCS, tables: PARENTS });
    const { summary, deleted } = await sweep({ yjsPool: pool, apiPool: pool, now: () => NOW });
    assert.equal(deleted, 0);
    assert.equal(summary.wouldDelete, 2);
    assert.equal(log.deletes.length, 0);
    assert.equal(log.sql.some((s) => /\bDELETE\b|\bUPDATE\b|\bINSERT\b/i.test(s)), false);
});

test("no query ever selects the document content", async () => {
    const { pool, log } = fakeDb({ docs: DOCS, tables: PARENTS });
    await sweep({ yjsPool: pool, apiPool: pool, apply: true, now: () => NOW });
    for (const sql of log.sql) assert.equal(/\bdata\b/i.test(sql), false, sql);
});

test("--delete removes exactly the orphans, nothing live, soft-deleted or unparseable", async () => {
    const { pool, log } = fakeDb({ docs: DOCS, tables: PARENTS });
    const { deleted } = await sweep({ yjsPool: pool, apiPool: pool, apply: true, now: () => NOW });
    assert.equal(deleted, 2);
    assert.deepEqual(log.deletes[0][0].sort(), ["my-note:7", "task-body:9"]);
    assert.ok(log.deletes[0][1] instanceof Date, "the DELETE carries the idle cutoff");
});

test("--delete with the soft-delete flag adds the long-deleted task, not the live ones", async () => {
    const { pool, log } = fakeDb({ docs: DOCS, tables: PARENTS });
    await sweep({ yjsPool: pool, apiPool: pool, apply: true, includeSoftDeletedTasks: true, now: () => NOW });
    assert.deepEqual(log.deletes[0][0].sort(), ["my-note:7", "task-body:2", "task-body:9"]);
});

test("over --max-delete the whole run aborts and nothing is deleted", async () => {
    const { pool, log } = fakeDb({ docs: DOCS, tables: PARENTS });
    await assert.rejects(
        sweep({ yjsPool: pool, apiPool: pool, apply: true, maxDelete: 1, now: () => NOW }),
        SweepAbort,
    );
    assert.equal(log.deletes.length, 0);
});

test("an empty parent table aborts, even for a dry run", async () => {
    const tables = { ...PARENTS, origin_personalnotemaster: { rows: {} } };
    const { pool, log } = fakeDb({ docs: DOCS, tables });
    await assert.rejects(sweep({ yjsPool: pool, apiPool: pool, apply: true, now: () => NOW }), /is empty/);
    assert.equal(log.deletes.length, 0);
});

test("a missing parent table aborts rather than reading as 'all orphans'", async () => {
    const { origin_taskmaster, ...tables } = PARENTS;
    const { pool, log } = fakeDb({ docs: DOCS, tables });
    await assert.rejects(sweep({ yjsPool: pool, apiPool: pool, apply: true, now: () => NOW }), /does not exist/);
    assert.equal(log.deletes.length, 0);
});

test("a failing parent lookup is an error, never 'parent missing'", async () => {
    const { pool } = fakeDb({ docs: DOCS, tables: PARENTS });
    const broken = {
        query: async (sql, params) => {
            if (/ANY\(\$1::bigint\[\]\)/.test(sql)) throw new Error("connection reset");
            return pool.query(sql, params);
        },
    };
    const { pool: yjs, log } = fakeDb({ docs: DOCS, tables: PARENTS });
    await assert.rejects(sweep({ yjsPool: yjs, apiPool: broken, apply: true, now: () => NOW }), /connection reset/);
    assert.equal(log.deletes.length, 0);
});

test("a parent that reappears between the two passes is not deleted", async () => {
    const docs = [["my-note:7", ago(400)], ["my-note:8", ago(400)]];
    const tables = JSON.parse(JSON.stringify({ ...PARENTS, origin_taskactivity: { rows: {} } }));
    const { pool: yjs, log } = fakeDb({ docs, tables });
    const { pool: api } = fakeDb({ docs, tables });
    // Restore note 7 as soon as the first pass has finished reading parents.
    let lookups = 0;
    const flaky = {
        query: async (sql, params) => {
            if (/ANY\(\$1::bigint\[\]\)/.test(sql) && ++lookups === 2) tables.origin_personalnotemaster.rows[7] = false;
            return api.query(sql, params);
        },
    };
    await sweep({ yjsPool: yjs, apiPool: flaky, apply: true, now: () => NOW });
    assert.deepEqual(log.deletes[0][0], ["my-note:8"]);
});

// ---- reporting ------------------------------------------------------------

test("the report holds counts only, never a document name or any part of one (MIP-1859)", async () => {
    const docs = [...DOCS, ["weird\u0000name-99999", ago(400)], ["scratch-doc", ago(400)]];
    const { pool } = fakeDb({ docs, tables: PARENTS });
    const { summary } = await sweep({ yjsPool: pool, apiPool: pool, now: () => NOW });
    const text = formatReport(summary, { apply: false, graceDays: 30, includeSoftDeletedTasks: false, maxDelete: 100 });
    assert.match(text, /dry-run \(nothing is deleted\)/);
    assert.match(text, /would delete: 2/);
    assert.match(text, /unparseable names \(kept, never deleted\): 4/);
    assert.doesNotMatch(text, /my-note:7\b|task-body:9\b|99999/);
    // The unparseable names' letters must not be printed either: not as a shape, not in any form.
    assert.doesNotMatch(text, /scratch|weird/);
    assert.doesNotMatch(text, /"/, "no quoted shapes");
});

test("summarize keeps only the number of unparseable names", () => {
    const s = summarize([
        { name: "scratch-doc", family: null, id: null, verdict: V.UNPARSEABLE },
        { name: "my-note:012", family: null, id: null, verdict: V.UNPARSEABLE },
        { name: "my-note:1", family: "my-note", id: "1", verdict: V.LIVE },
    ]);
    assert.equal(s.unparseable, 2);
    assert.equal(JSON.stringify(s).includes("scratch"), false, "no part of an unparseable name is kept");
});

test("summarize counts verdicts per family", () => {
    const s = summarize([
        { name: "my-note:1", family: "my-note", id: "1", verdict: V.LIVE },
        { name: "my-note:2", family: "my-note", id: "2", verdict: V.ORPHAN_MISSING },
        { name: "my-note:9", family: "my-note", id: "9", verdict: V.ORPHAN_MISSING },
        { name: "zzz", family: null, id: null, verdict: V.UNPARSEABLE },
    ]);
    assert.equal(s.wouldDelete, 2);
    assert.equal(s.byFamily["my-note"].total, 3);
    assert.deepEqual(
        [s.byFamily["my-note"].deletable.minId, s.byFamily["my-note"].deletable.maxId],
        [2n, 9n],
    );
});

// ---- options and connections ---------------------------------------------

test("defaults: dry run, 30 days, cap 100, soft-deleted tasks report-only", () => {
    assert.deepEqual(parseArgs([]), {
        apply: false,
        graceDays: 30,
        maxDelete: 100,
        includeSoftDeletedTasks: false,
        help: false,
    });
});

test("only an explicit --delete turns deletion on", () => {
    assert.equal(parseArgs(["--delete"]).apply, true);
    assert.equal(parseArgs(["--grace-days", "60", "--max-delete", "5"]).apply, false);
});

test("bad arguments are refused", () => {
    for (const argv of [["--dryrun"], ["--grace-days"], ["--grace-days", "x"], ["--max-delete", "-1"], ["delete"]]) {
        assert.throws(() => parseArgs(argv), SweepAbort, argv.join(" "));
    }
});

test("sweep refuses a grace under one day", async () => {
    await assert.rejects(sweep({ yjsPool: {}, apiPool: {}, graceDays: 0 }), SweepAbort);
});

test("a dry run's document-store connection and every parent lookup are read-only", () => {
    const env = { PG_PASSWORD: "x", PG_HOST: "localhost", PG_SSLMODE: "disable" };
    assert.match(poolConfig(env, { prefix: "", readOnly: true }).options, /default_transaction_read_only=on/);
    assert.match(poolConfig(env, { prefix: "API_", readOnly: true }).options, /default_transaction_read_only=on/);
    assert.doesNotMatch(poolConfig(env, { prefix: "", readOnly: false }).options, /read_only/);
});

test("API_PG_* override PG_*, which they otherwise fall back to", () => {
    const env = { PG_PASSWORD: "a", PG_HOST: "localhost", PG_SSLMODE: "disable", API_PG_DATABASE: "origin", API_PG_USER: "ro" };
    const c = poolConfig(env, { prefix: "API_", readOnly: true });
    assert.equal(c.database, "origin");
    assert.equal(c.user, "ro");
    assert.equal(c.password, "a");
    assert.equal(c.host, "localhost");
});

test("the database defaults to `origin`, the name docker-compose and genos-api use", () => {
    const env = { PG_PASSWORD: "a", PG_HOST: "localhost", PG_SSLMODE: "disable" };
    assert.equal(poolConfig(env, { prefix: "", readOnly: true }).database, "origin");
    assert.equal(poolConfig(env, { prefix: "API_", readOnly: true }).database, "origin");
    // An explicit value always wins over the default.
    assert.equal(poolConfig({ ...env, PG_DATABASE: "chat_app" }, { prefix: "API_", readOnly: true }).database, "chat_app");
});

test("a missing password is refused", () => {
    assert.throws(() => poolConfig({ PG_HOST: "localhost", PG_SSLMODE: "disable" }, { prefix: "", readOnly: true }), SweepAbort);
});
