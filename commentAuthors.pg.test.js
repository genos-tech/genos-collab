// commentAuthors.js against a real Postgres (MIP-3644). CI has none, so this is skipped unless
// SWEEP_TEST_PG_ADMIN_URL points at a server where the test may create (and drop) a THROWAWAY
// database, as orphanSweep.pg.test.js does.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import * as Y from "yjs";

import { TABLE, commentAuthors, wordsHash } from "./commentAuthors.js";
import { TRANSACTION_ORIGIN } from "./threadsWrite.js";

const ADMIN_URL = process.env.SWEEP_TEST_PG_ADMIN_URL;
const skip = ADMIN_URL ? false : "set SWEEP_TEST_PG_ADMIN_URL to run against a throwaway Postgres database";

test("the table is made, the first sender is kept, and confirm and forget work", { skip }, async () => {
    const name = `authors_test_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
        const errors = [];
        const authors = commentAuthors({ pool, logger: { error: (m) => errors.push(m) } });
        await authors.ensureTable();
        await authors.ensureTable();

        const doc = new Y.Doc();
        doc.name = "task-body:7";
        authors.watch(doc);
        const write = (userId, words) =>
            doc.transact(() => {
                const list = new Y.Array();
                list.push([new Y.Map(Object.entries({ id: "c1", userId, body: words }))]);
                doc.getMap("threads").set("t1", new Y.Map(Object.entries({ id: "t1", comments: list })));
            }, TRANSACTION_ORIGIN);
        const answer = async (userId, words) => {
            const [thread] = await authors.confirm(doc.name, [{ id: "t1", comments: [{ id: "c1", userId, body: words }] }]);
            return thread.comments[0].confirmed === true;
        };

        write("ben", "first");
        assert.equal(await answer("ben", "first"), true);
        assert.equal(await answer("anna", "first"), false);
        assert.equal(await answer("ben", "unseen change"), false);
        write("anna", "first");
        assert.equal(await answer("ben", "first"), true, "the same words again change nothing");
        write("anna", "second");
        assert.equal(await answer("anna", "second"), false, "the first sender is kept");
        write("ben", "third");
        assert.equal(await answer("ben", "third"), false, "nothing after somebody else's change");
        const { rows } = await pool.query(`SELECT thread_id, sent_by, words_by, words_hash FROM ${TABLE}`);
        assert.deepEqual(rows, [{ thread_id: "t1", sent_by: "ben", words_by: "anna", words_hash: wordsHash("second") }]);

        await authors.forget(doc.name);
        assert.equal((await pool.query(`SELECT 1 FROM ${TABLE}`)).rowCount, 0);
        assert.deepEqual(errors, []);
    } finally {
        await pool.end();
        await admin.query(`DROP DATABASE IF EXISTS ${name}`);
        await admin.end();
    }
});
