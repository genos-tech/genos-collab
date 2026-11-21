// The scheduled orphan sweep (MIP-1823): the delete switch, what a run calls,
// what it logs, and the exit code. No database: the sweep and the pools are stubs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DELETE_SWITCH, SCHEDULED_OPTIONS, readDeleteSwitch, runScheduledSweep } from "./cron-sweep-orphans.js";
import { SweepAbort, V, summarize } from "./orphanSweep.js";

// Records every log line by level, so a test can check what reached the log.
function recorder() {
    const lines = [];
    const log = {
        info: (msg) => lines.push(["info", msg]),
        warn: (msg) => lines.push(["warn", msg]),
        error: (msg) => lines.push(["error", msg]),
    };
    return { log, lines, text: () => lines.map(([, m]) => m).join("\n") };
}

// Pools that record end() and never touch a database.
function fakePools() {
    const ended = [];
    const pool = (name) => ({ end: async () => ended.push(name) });
    return {
        ended,
        makePoolsFn: (env, opts) => {
            fakePools.lastOpts = opts;
            return { yjsPool: pool("yjs"), apiPool: pool("api") };
        },
    };
}

const EMPTY_SUMMARY = summarize([]);

test("the switch is off unless it says 1 or true", () => {
    assert.deepEqual(readDeleteSwitch({}), { apply: false, unrecognised: false });
    assert.deepEqual(readDeleteSwitch({ [DELETE_SWITCH]: "" }), { apply: false, unrecognised: false });
    assert.deepEqual(readDeleteSwitch({ [DELETE_SWITCH]: "0" }), { apply: false, unrecognised: false });
    assert.deepEqual(readDeleteSwitch({ [DELETE_SWITCH]: "false" }), { apply: false, unrecognised: false });
    assert.deepEqual(readDeleteSwitch({ [DELETE_SWITCH]: "1" }), { apply: true, unrecognised: false });
    assert.deepEqual(readDeleteSwitch({ [DELETE_SWITCH]: " TRUE " }), { apply: true, unrecognised: false });
});

test("a value it does not recognise is a dry run, and is flagged", () => {
    for (const typo of ["yes", "on", "y", "2", "delete"]) {
        assert.deepEqual(readDeleteSwitch({ [DELETE_SWITCH]: typo }), { apply: false, unrecognised: true }, typo);
    }
});

test("unset runs a dry run: the sweep is called with apply false", async () => {
    const rec = recorder();
    const pools = fakePools();
    let call;
    const code = await runScheduledSweep(
        {},
        {
            log: rec.log,
            makePoolsFn: pools.makePoolsFn,
            sweepFn: async (args) => {
                call = args;
                return { summary: EMPTY_SUMMARY, deleted: 0 };
            },
        },
    );
    assert.equal(code, 0);
    assert.equal(call.apply, false);
    assert.equal(fakePools.lastOpts.apply, false, "pools are opened read-only for a dry run");
    assert.equal(call.graceDays, SCHEDULED_OPTIONS.graceDays);
    assert.equal(call.maxDelete, SCHEDULED_OPTIONS.maxDelete);
    assert.equal(call.includeSoftDeletedTasks, false);
    assert.match(rec.text(), /dry run: nothing was deleted/);
    assert.match(rec.text(), /cron finished ok \(mode=dry-run\)/);
    assert.deepEqual(pools.ended.sort(), ["api", "yjs"]);
});

test("COLLAB_SWEEP_DELETE=1 runs with apply true and reports the deleted count", async () => {
    const rec = recorder();
    const pools = fakePools();
    const code = await runScheduledSweep(
        { [DELETE_SWITCH]: "1" },
        {
            log: rec.log,
            makePoolsFn: pools.makePoolsFn,
            sweepFn: async ({ apply }) => ({ summary: EMPTY_SUMMARY, deleted: apply ? 3 : 0 }),
        },
    );
    assert.equal(code, 0);
    assert.equal(fakePools.lastOpts.apply, true);
    assert.match(rec.text(), /sweep:orphans deleted: 3/);
    assert.match(rec.text(), /cron finished ok \(mode=DELETE\)/);
});

test("an unrecognised switch value warns and still does a dry run", async () => {
    const rec = recorder();
    const pools = fakePools();
    let applied;
    await runScheduledSweep(
        { [DELETE_SWITCH]: "yes" },
        {
            log: rec.log,
            makePoolsFn: pools.makePoolsFn,
            sweepFn: async ({ apply }) => {
                applied = apply;
                return { summary: EMPTY_SUMMARY, deleted: 0 };
            },
        },
    );
    assert.equal(applied, false);
    assert.ok(rec.lines.some(([level, m]) => level === "warn" && m.includes(DELETE_SWITCH)));
});

test("the log carries the report's counts, never a parsed document name", async () => {
    // Parsed names are reported only as an id range. An unparseable name is
    // reported as a count, so neither its digits nor its letters reach the log.
    const rows = [
        { name: "task-body:4242", family: "task-body", id: "4242", verdict: V.ORPHAN_MISSING },
        { name: "legacy-doc:98765", family: null, id: null, verdict: V.UNPARSEABLE },
    ];
    const rec = recorder();
    const pools = fakePools();
    await runScheduledSweep(
        {},
        {
            log: rec.log,
            makePoolsFn: pools.makePoolsFn,
            sweepFn: async () => ({ summary: summarize(rows), deleted: 0 }),
        },
    );
    const text = rec.text();
    assert.ok(!text.includes("task-body:4242"), "a parsed name is not logged, only its id range");
    assert.ok(!text.includes("98765"), "digits of an unparseable name are not logged");
    assert.ok(!text.includes("legacy"), "an unparseable name's letters are not logged either (MIP-1859)");
    assert.match(text, /unparseable names \(kept, never deleted\): 1/);
    assert.match(text, /yjs_documents rows examined: 2/);
    assert.match(text, /would delete: 1/);
});

test("a guard abort exits 2, logs an error, and names nothing deleted", async () => {
    const rec = recorder();
    const pools = fakePools();
    const code = await runScheduledSweep(
        {},
        {
            log: rec.log,
            makePoolsFn: pools.makePoolsFn,
            sweepFn: async () => {
                throw new SweepAbort("101 documents are deletable, above --max-delete 100. Nothing was deleted.");
            },
        },
    );
    assert.equal(code, 2);
    assert.ok(rec.lines.some(([level]) => level === "error"));
    assert.match(rec.text(), /cron aborted \(mode=dry-run\)/);
    assert.deepEqual(pools.ended.sort(), ["api", "yjs"], "pools are closed after an abort");
});

test("any other error exits 1 with the error name and message only", async () => {
    const rec = recorder();
    const pools = fakePools();
    const code = await runScheduledSweep(
        {},
        {
            log: rec.log,
            makePoolsFn: pools.makePoolsFn,
            sweepFn: async () => {
                const err = new TypeError("connect ECONNREFUSED 10.0.0.5:5432");
                throw err;
            },
        },
    );
    assert.equal(code, 1);
    assert.match(rec.text(), /cron failed \(mode=dry-run\): TypeError: connect ECONNREFUSED/);
    assert.ok(!rec.text().includes("at "), "no stack trace in the log");
});

test("a missing PG_PASSWORD is a config abort: exit 2, pools never opened", async () => {
    const rec = recorder();
    const code = await runScheduledSweep(
        {},
        {
            log: rec.log,
            makePoolsFn: () => {
                throw new SweepAbort("PG_PASSWORD is unset");
            },
            sweepFn: async () => {
                throw new Error("must not be called");
            },
        },
    );
    assert.equal(code, 2);
    assert.match(rec.text(), /PG_PASSWORD is unset/);
});
