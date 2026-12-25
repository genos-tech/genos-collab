// Tests for the forget endpoint (MIP-1584): only a document whose parent row is gone is deleted,
// open editors are unloaded before the row goes, and every refusal leaves the row alone.

import { test } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { INTERNAL_AUDIENCE } from "./bodyReplace.js";
import { handleForgetDocument } from "./documentForget.js";

const SECRET = "test-collab-internal-secret";
const quiet = { info() {}, warn() {}, error() {} };
const token = (secret = SECRET) => jwt.sign({ aud: INTERNAL_AUDIENCE }, secret, { algorithm: "HS256", expiresIn: 60 });

const request = (body, { method = "POST", auth = `Bearer ${token()}` } = {}) => {
    const listeners = {};
    return {
        method,
        headers: { authorization: auth },
        on(event, fn) {
            listeners[event] = fn;
            if (event === "end") queueMicrotask(() => { listeners.data?.(Buffer.from(JSON.stringify(body))); fn(); });
            return this;
        },
        destroy() {},
    };
};

const fakes = ({ parentRows = [], history = { n: 1, system: true } } = {}) => {
    const calls = [];
    const stored = new Set(["my-note:5", "task-body:7"]);
    const open = { name: "my-note:5" };
    return {
        calls,
        stored,
        instance: {
            documents: new Map([["my-note:5", open]]),
            closeConnections: (n) => calls.push(["close", n]),
            unloadDocument: async (d) => calls.push(["unload", d.name]),
        },
        pool: {
            query: async (sql, params) => {
                if (sql.includes("origin_taskactivity")) return { rows: [history] };
                if (sql.startsWith("SELECT")) return { rows: parentRows };
                calls.push(["delete", params[0]]);
                const had = stored.delete(params[0]);
                return { rowCount: had ? 1 : 0 };
            },
        },
    };
};

const call = (f, body, opts = {}, secret = SECRET) =>
    handleForgetDocument({ request: request(body, opts), instance: f.instance, pool: f.pool, secret, logger: quiet });

test("deletes a document whose parent is gone, closing and unloading it first", async () => {
    const f = fakes();
    const r = await call(f, { documentName: "my-note:5" });
    assert.equal(r.status, 200);
    assert.deepEqual(f.calls.map((c) => c[0]), ["close", "unload", "delete"]);
    assert.equal(f.stored.has("my-note:5"), false);
});

test("a document whose parent still exists is refused and kept", async () => {
    const f = fakes({ parentRows: [{ "?column?": 1 }] });
    const r = await call(f, { documentName: "task-body:7" });
    assert.equal(r.status, 409);
    assert.equal(f.stored.has("task-body:7"), true);
    assert.equal(f.calls.length, 0);
});

const scrubbedTask = { is_deleted: true, title: "(deleted)", nobodys: true };

test("a task body whose row was scrubbed (force delete of the highest-numbered task) is deleted (MIP-1942)", async () => {
    const f = fakes({ parentRows: [scrubbedTask] });
    const r = await call(f, { documentName: "task-body:7" });
    assert.equal(r.status, 200);
    assert.equal(f.stored.has("task-body:7"), false);
});

test("a soft-deleted task that can still be restored keeps its body (409) (MIP-1942)", async () => {
    for (const row of [
        { ...scrubbedTask, title: "Real title" },
        { ...scrubbedTask, nobodys: false },
        { ...scrubbedTask, is_deleted: false },
    ]) {
        const f = fakes({ parentRows: [row] });
        assert.equal((await call(f, { documentName: "task-body:7" })).status, 409);
        assert.equal(f.stored.has("task-body:7"), true);
    }
});

test("a task titled (deleted) with a real history is not mistaken for a scrub", async () => {
    for (const history of [{ n: 3, system: true }, { n: 1, system: false }, { n: 0, system: false }]) {
        const f = fakes({ parentRows: [scrubbedTask], history });
        assert.equal((await call(f, { documentName: "task-body:7" })).status, 409);
        assert.equal(f.stored.has("task-body:7"), true);
    }
});

test("the scrub exception is for task bodies only: a note row is never 'scrubbed'", async () => {
    const f = fakes({ parentRows: [scrubbedTask] });
    assert.equal((await call(f, { documentName: "my-note:5" })).status, 409);
});

test("a name that is not a document name is a 400", async () => {
    const f = fakes();
    for (const name of ["x:1", "my-note:0", "my-note:1; drop", 5, undefined]) {
        assert.equal((await call(f, { documentName: name })).status, 400);
    }
    assert.equal(f.calls.length, 0);
});

test("no token, a wrong token and a wrong method are refused", async () => {
    const f = fakes();
    assert.equal((await call(f, { documentName: "my-note:5" }, { auth: "" })).status, 401);
    assert.equal((await call(f, { documentName: "my-note:5" }, { auth: `Bearer ${token("other")}` })).status, 401);
    assert.equal((await call(f, { documentName: "my-note:5" }, { method: "GET" })).status, 405);
    assert.equal(f.stored.size, 2);
});

test("with no secret configured the endpoint is off", async () => {
    const f = fakes();
    assert.equal((await call(f, { documentName: "my-note:5" }, {}, "")).status, 503);
});

test("a failed parent lookup is a 500 and deletes nothing", async () => {
    const f = fakes();
    f.pool.query = async () => {
        throw new Error("db down");
    };
    const r = await call(f, { documentName: "my-note:5" });
    assert.equal(r.status, 500);
    assert.equal(f.stored.size, 2);
});
