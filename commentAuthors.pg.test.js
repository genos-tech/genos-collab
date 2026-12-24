// commentAuthors.js against a real Postgres (MIP-3644). CI has none, so this is skipped unless
// SWEEP_TEST_PG_ADMIN_URL points at a server where the test may create (and drop) a THROWAWAY
// database, as orphanSweep.pg.test.js does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import * as Y from "yjs";

import { TABLE, commentAuthors } from "./commentAuthors.js";
import { readThreads } from "./threadsRead.js";
import { TRANSACTION_ORIGIN } from "./threadsWrite.js";

const ADMIN_URL = process.env.SWEEP_TEST_PG_ADMIN_URL;
const skip = ADMIN_URL ? false : "set SWEEP_TEST_PG_ADMIN_URL to run against a throwaway Postgres database";

// `work(pool, authors, errors)` in a database of its own.
const inDatabase = async (work) => {
    const name = `authors_test_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
        const errors = [];
        const logger = { info() {}, error: (m) => errors.push(m) };
        await work({ pool, errors, make: () => commentAuthors({ pool, logger, retryDelaysMs: [10] }) });
    } finally {
        await pool.end();
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
        await admin.end();
    }
};

test("the table is made, the first sender is kept, and confirm and forget work", { skip }, () =>
    inDatabase(async ({ pool, errors, make }) => {
        const authors = make();
        await authors.ensureTable();
        await authors.ensureTable();

        const doc = new Y.Doc();
        doc.name = "task-body:7";
        authors.watch(doc);
        // The first call makes comment c1, each later one gives it new words.
        const write = (userId, words, origin = TRANSACTION_ORIGIN) =>
            doc.transact(() => {
                const thread = doc.getMap("threads").get("t1");
                if (thread) {
                    const comment = thread.get("comments").get(0);
                    comment.set("userId", userId);
                    return comment.set("body", words);
                }
                const list = new Y.Array();
                list.push([new Y.Map(Object.entries({ id: "c1", userId, body: words }))]);
                doc.getMap("threads").set("t1", new Y.Map(Object.entries({ id: "t1", comments: list })));
            }, origin);
        const isConfirmed = async () => {
            const sources = new Map();
            const [thread] = await authors.confirm(doc.name, readThreads(doc, sources), sources);
            return thread.comments[0].confirmed === true;
        };

        write("ben", "first");
        assert.equal(await isConfirmed(), true);
        write("ben", "second");
        assert.equal(await isConfirmed(), true, "the writer's own change");
        write("anna", "third");
        assert.equal(await isConfirmed(), false, "the first sender is kept");
        write("ben", "fourth");
        assert.equal(await isConfirmed(), false, "nothing after somebody else's change");
        const row = async () => (await pool.query(`SELECT thread_id, sent_by, words_by FROM ${TABLE}`)).rows;
        assert.deepEqual(await row(), [{ thread_id: "t1", sent_by: "ben", words_by: "anna" }]);

        await authors.forget(doc.name);
        assert.equal((await pool.query(`SELECT 1 FROM ${TABLE}`)).rowCount, 0);
        assert.deepEqual(errors, []);

        // Loaded again with no record: nobody is credited, then or later.
        authors.watch(doc);
        write("ben", "fifth");
        assert.equal(await isConfirmed(), false);
        assert.deepEqual(await row(), [{ thread_id: "", sent_by: "", words_by: "" }]);
        await authors.forget(doc.name);

        doc.getMap("threads").delete("t1");
        write("ben", "sixth");
        assert.equal(await isConfirmed(), true);
        write("ben", "seventh", "unknown");
        write("ben", "eighth");
        assert.equal(await isConfirmed(), false, "nothing after a change nobody is credited with");
        assert.deepEqual(await row(), [{ thread_id: "t1", sent_by: "ben", words_by: "" }]);
        assert.deepEqual(errors, []);
    }),
);

test("servers that start together all have the table", { skip }, () =>
    inDatabase(async ({ pool, make }) => {
        const servers = Array.from({ length: 8 }, make);
        await Promise.all(servers.map((authors) => authors.ensureTable()));
        await Promise.all(
            servers.map((authors, i) => {
                const doc = new Y.Doc();
                doc.name = `my-note:${i + 1}`;
                doc.getMap("threads").set("t", new Y.Map([["comments", Y.Array.from([new Y.Map([["id", "c"]])])]]));
                authors.watch(doc);
                return authors.flush();
            }),
        );
        assert.equal((await pool.query(`SELECT 1 FROM ${TABLE}`)).rowCount, 8);
    }),
);
