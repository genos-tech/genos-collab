// documentStore.js against a real Postgres (MIP-698), skipped like the other
// *.pg.test.js files unless SWEEP_TEST_PG_ADMIN_URL points at a server where
// the test may create (and drop) a THROWAWAY database.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import * as Y from "yjs";

import { documentStore } from "./documentStore.js";

const ADMIN_URL = process.env.SWEEP_TEST_PG_ADMIN_URL;
const skip = ADMIN_URL ? false : "set SWEEP_TEST_PG_ADMIN_URL to run against a throwaway Postgres database";

const inDatabase = async (work) => {
    const name = `store_test_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    const pool = new pg.Pool({ connectionString: url.toString() });
    try {
        await pool.query(
            `CREATE TABLE yjs_documents (document_name VARCHAR(255) PRIMARY KEY, data BYTEA NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())`,
        );
        await work(pool);
    } finally {
        await pool.end();
        await admin.query(`DROP DATABASE ${name}`);
        await admin.end();
    }
};

// One server process: its store, and the document it holds in memory.
const instance = async (pool, documentName = "task-1") => {
    const store = documentStore({ pool });
    const document = new Y.Doc();
    const stored = await store.fetch({ documentName });
    if (stored) Y.applyUpdate(document, stored);
    const save = () => store.store({ documentName, state: Y.encodeStateAsUpdate(document), document });
    return { document, save, text: document.getText("t") };
};

const storedText = async (pool, documentName = "task-1") => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, await documentStore({ pool }).fetch({ documentName }));
    return doc.getText("t").toString();
};

test("two processes that save in turn keep both edits, a new document included", { skip }, () =>
    inDatabase(async (pool) => {
        const a = await instance(pool);
        const b = await instance(pool);
        a.text.insert(0, "from a. ");
        await a.save();
        b.text.insert(0, "from b. ");
        await b.save();
        assert.match(await storedText(pool), /from a\. /);
        assert.match(await storedText(pool), /from b\. /);
        // The one that merged shows the other's words to its own people.
        assert.match(b.text.toString(), /from a\. /);
        await a.save();
        assert.match(await storedText(pool), /from b\. /);
    }),
);

test("text deleted by either process stays deleted", { skip }, () =>
    inDatabase(async (pool) => {
        const seed = await instance(pool);
        seed.text.insert(0, "keep secret");
        await seed.save();
        const a = await instance(pool);
        const b = await instance(pool);
        a.text.delete(4, 7);
        await a.save();
        b.text.insert(0, "> ");
        await b.save();
        assert.equal(await storedText(pool), "> keep");
    }),
);

test("one process alone overwrites, so a deleted text leaves the row", { skip }, () =>
    inDatabase(async (pool) => {
        const a = await instance(pool);
        a.text.insert(0, "hello secret-words");
        await a.save();
        a.text.delete(5, a.text.length - 5);
        await a.save();
        const { rows } = await pool.query("SELECT data FROM yjs_documents");
        assert.equal(rows[0].data.includes("secret-words"), false);
    }),
);
