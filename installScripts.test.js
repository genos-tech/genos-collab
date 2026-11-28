// No dependency install scripts, on any install path (MIP-2269).
//
// Railway builds this service with Nixpacks: its own install phase is `npm ci`,
// and the build command it stores may or may not carry `--ignore-scripts`.
// `.npmrc` covers both. If a dependency ever starts to need its script, the
// second test fails here instead of in a deploy.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const read = (file) => readFileSync(path.join(root, file), "utf8");

test(".npmrc turns install scripts off", () => {
    assert.match(read(".npmrc"), /^ignore-scripts=true$/m);
});

test("no locked package declares an install script", () => {
    const lock = JSON.parse(read("package-lock.json"));
    const scripted = Object.entries(lock.packages)
        .filter(([, entry]) => entry.hasInstallScript)
        .map(([name]) => name);
    assert.deepEqual(scripted, [], `these would not run: ${scripted.join(", ")}`);
});
