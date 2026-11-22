// The scheduled orphan sweep (MIP-1823): the delete switch, what a run calls,
// what it logs, and the exit code. No database: the sweep and the pools are stubs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { DELETE_SWITCH, SCHEDULED_OPTIONS, readDeleteSwitch, reportHeartbeat, runScheduledSweep } from "./cron-sweep-orphans.js";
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
    // A stack frame, not the word: "heartbeat " contains "at ".
    assert.ok(!/\n\s+at /.test(rec.text()), "no stack trace in the log");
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

// ---- the heartbeat (MIP-1858) --------------------------------------------
// The run reports started / succeeded / failed to genos-api, so a run that stops is missed and
// alerts. Best effort: nothing about the heartbeat may change the sweep's exit code.

const HB_ENV = { DJANGO_BASE_URL: "https://api.example.test/api/v2", EXTERNAL_CRON_HEARTBEAT_TOKEN: "tok-123" };
const HB_URL = "https://api.example.test/api/v2/health/cron/collab-orphan-sweep/";

// Records each heartbeat request; `status` is what it answers, `throws` makes the network fail.
function fakeFetch({ status = 200, throws = null } = {}) {
    const calls = [];
    const fetchFn = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        if (throws) throw throws;
        return { ok: status >= 200 && status < 300, status };
    };
    return { calls, fetchFn };
}

const noSleep = async () => {};
const okSweep = async () => ({ summary: summarize([]), deleted: 0 });

test("a run reports started, then succeeded, to the external-cron endpoint", async () => {
    const rec = recorder();
    const pools = fakePools();
    const http = fakeFetch();
    const code = await runScheduledSweep(HB_ENV, { log: rec.log, makePoolsFn: pools.makePoolsFn, sweepFn: okSweep, fetchFn: http.fetchFn });
    assert.equal(code, 0);
    assert.deepEqual(
        http.calls.map((c) => c.body),
        [{ phase: "started" }, { phase: "succeeded" }],
    );
    for (const c of http.calls) {
        assert.equal(c.url, HB_URL);
        assert.equal(c.init.method, "POST");
        assert.equal(c.init.headers.authorization, "Bearer tok-123");
        assert.equal(c.init.redirect, "error", "the token is never sent to somewhere a redirect points");
    }
});

test("a failed run reports failed with the error's type, never its message", async () => {
    const rec = recorder();
    const pools = fakePools();
    const http = fakeFetch();
    const code = await runScheduledSweep(HB_ENV, {
        log: rec.log,
        makePoolsFn: pools.makePoolsFn,
        sweepFn: async () => {
            throw new SweepAbort("would delete 300 documents of user 42");
        },
        fetchFn: http.fetchFn,
    });
    assert.equal(code, 2);
    assert.deepEqual(http.calls.at(-1).body, { phase: "failed", error: "SweepAbort" });
    assert.ok(!JSON.stringify(http.calls).includes("user 42"), "the failure message is not sent");
});

test("an unexpected error reports its type", async () => {
    const rec = recorder();
    const pools = fakePools();
    const http = fakeFetch();
    const code = await runScheduledSweep(HB_ENV, {
        log: rec.log,
        makePoolsFn: pools.makePoolsFn,
        sweepFn: async () => {
            throw new TypeError("boom");
        },
        fetchFn: http.fetchFn,
    });
    assert.equal(code, 1);
    assert.deepEqual(http.calls.at(-1).body, { phase: "failed", error: "TypeError" });
});

test("a heartbeat that cannot be sent is a warning: the sweep still passes", async () => {
    const rec = recorder();
    const pools = fakePools();
    const http = fakeFetch({ throws: new TypeError("fetch failed") });
    const code = await runScheduledSweep(HB_ENV, { log: rec.log, makePoolsFn: pools.makePoolsFn, sweepFn: okSweep, fetchFn: http.fetchFn, sleepFn: noSleep });
    assert.equal(code, 0);
    assert.ok(rec.lines.some(([level, m]) => level === "warn" && m.includes("heartbeat started not sent after 3 tries")));
    assert.ok(rec.lines.some(([level, m]) => level === "info" && m.includes("cron finished ok")));
});

test("a refused heartbeat (HTTP 404) is a warning, not a failure", async () => {
    const rec = recorder();
    const pools = fakePools();
    const http = fakeFetch({ status: 404 });
    const code = await runScheduledSweep(HB_ENV, { log: rec.log, makePoolsFn: pools.makePoolsFn, sweepFn: okSweep, fetchFn: http.fetchFn });
    assert.equal(code, 0);
    assert.ok(rec.lines.some(([level, m]) => level === "warn" && m.includes("HTTP 404")));
});

test("without the token nothing is sent, the run still passes, and the log says why", async () => {
    const rec = recorder();
    const pools = fakePools();
    const http = fakeFetch();
    const code = await runScheduledSweep(
        { DJANGO_BASE_URL: HB_ENV.DJANGO_BASE_URL },
        { log: rec.log, makePoolsFn: pools.makePoolsFn, sweepFn: okSweep, fetchFn: http.fetchFn },
    );
    assert.equal(code, 0);
    assert.equal(http.calls.length, 0);
    assert.ok(rec.lines.some(([level, m]) => level === "warn" && m.includes("EXTERNAL_CRON_HEARTBEAT_TOKEN is unset")));
});

test("the token and the URL never reach the log", async () => {
    const rec = recorder();
    const pools = fakePools();
    const http = fakeFetch({ throws: new Error(`connect failed to ${HB_URL}`) });
    await runScheduledSweep(HB_ENV, { log: rec.log, makePoolsFn: pools.makePoolsFn, sweepFn: okSweep, fetchFn: http.fetchFn });
    const text = rec.text();
    assert.ok(!text.includes("tok-123"));
    assert.ok(!text.includes("api.example.test"));
});

test("a heartbeat that times out is retried and arrives on a later try", async () => {
    const rec = recorder();
    let n = 0;
    const calls = [];
    const fetchFn = async (url, init) => {
        calls.push(init.body);
        if (++n < 3) throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
        return { ok: true, status: 200 };
    };
    const slept = [];
    const ok = await reportHeartbeat(HB_ENV, "started", { fetchFn, log: rec.log, sleepFn: async (ms) => slept.push(ms) });
    assert.equal(ok, true);
    assert.equal(calls.length, 3);
    assert.deepEqual(slept, [3000, 8000]);
    assert.ok(rec.lines.some(([, m]) => m.includes("try 1 of 3 failed: TimeoutError")));
});

test("the network error code is logged, the URL and token are not", async () => {
    const rec = recorder();
    const err = Object.assign(new TypeError("fetch failed"), { cause: { code: "ENETUNREACH" } });
    const ok = await reportHeartbeat(HB_ENV, "succeeded", { fetchFn: async () => { throw err; }, log: rec.log, sleepFn: noSleep });
    assert.equal(ok, false);
    const text = rec.lines.map(([, m]) => m).join("\n");
    assert.ok(text.includes("TypeError (ENETUNREACH)"));
    assert.ok(!text.includes("tok-123") && !text.includes("api.example.test"));
});

test("a 5xx is retried, a 404 is final", async () => {
    const rec = recorder();
    const five = fakeFetch({ status: 503 });
    assert.equal(await reportHeartbeat(HB_ENV, "started", { fetchFn: five.fetchFn, log: rec.log, sleepFn: noSleep }), false);
    assert.equal(five.calls.length, 3);
    const four = fakeFetch({ status: 404 });
    assert.equal(await reportHeartbeat(HB_ENV, "started", { fetchFn: four.fetchFn, log: rec.log, sleepFn: noSleep }), false);
    assert.equal(four.calls.length, 1);
});
