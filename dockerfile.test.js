// The image has to carry every file the server loads (MIP-1064).
//
// The Dockerfile copies an explicit list of source files, not the folder. A new
// module that `server.js` imports but the list lacks builds into an image that
// crashes at startup with ERR_MODULE_NOT_FOUND, fails its health check, and is
// never promoted: tests and `npm ci` pass, and only the deploy shows it.
// `threadsRead.js` did exactly that.
//
// This follows every relative import from the entry points the image runs and
// checks each file is in the COPY list.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");

// `COPY a.js b.js ./` lines for source files (the package manifest line is not one).
const copied = new Set(
    dockerfile
        .split("\n")
        .filter((line) => /^COPY\s/.test(line) && line.includes(".js"))
        .flatMap((line) => line.trim().split(/\s+/).slice(1, -1)),
);

// Entry points: what the image starts, and what the README tells operators to run in it.
const ENTRY_POINTS = ["server.js", "sweep-orphans.js", "cron-sweep-orphans.js"];

const relativeImports = (file) => {
    const source = readFileSync(path.join(root, file), "utf8");
    const found = [];
    for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g)) {
        found.push(path.normalize(path.join(path.dirname(file), match[1])));
    }
    return found;
};

const reachable = () => {
    const seen = new Set();
    const queue = [...ENTRY_POINTS];
    while (queue.length) {
        const file = queue.pop();
        if (seen.has(file)) continue;
        seen.add(file);
        if (!existsSync(path.join(root, file))) continue;
        queue.push(...relativeImports(file));
    }
    return seen;
};

test("the Dockerfile copies every source file the server and its tools load", () => {
    const missing = [...reachable()].filter((file) => !copied.has(file)).sort();
    assert.deepEqual(missing, [], `not copied into the image: ${missing.join(", ")}`);
});

test("the check follows imports: it knows the files the server pulls in", () => {
    const files = reachable();
    for (const expected of ["server.js", "bodyReplace.js", "threadsRead.js", "access.js", "transport.js"]) {
        assert.ok(files.has(expected), `${expected} should be reachable from an entry point`);
    }
    assert.ok(copied.has("server.js"), "the COPY list was parsed");
});

test("every file in the COPY list exists", () => {
    for (const file of copied) assert.ok(existsSync(path.join(root, file)), `${file} is copied but does not exist`);
});

// Railway builds this service from this Dockerfile (MIP-2635), so the base image is what
// production runs on: it stays pinned by digest (MIP-2269).
test("every base image is pinned by digest", () => {
    const froms = dockerfile.split("\n").filter((line) => line.startsWith("FROM "));
    assert.ok(froms.length > 0);
    for (const line of froms) assert.match(line, /@sha256:[0-9a-f]{64}(\s|$)/);
});

test("the heap limit is set, below the service's 500 MB", () => {
    const match = dockerfile.match(/^ENV NODE_OPTIONS=--max-old-space-size=(\d+)$/m);
    assert.ok(match, "NODE_OPTIONS sets the heap size");
    assert.ok(Number(match[1]) > 260 && Number(match[1]) < 500);
});
