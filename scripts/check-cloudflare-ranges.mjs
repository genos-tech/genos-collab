// Compare the Cloudflare ranges here with Cloudflare's published list (MIP-3088).
//
//     node scripts/check-cloudflare-ranges.mjs
//
// Exit 0 when they match, 1 when they differ (update CLOUDFLARE_RANGES in
// cloudflare.js, and the copies in genos-sockets and genos-api), 2 when the list
// could not be fetched. Read-only: it fetches two public URLs and prints ranges.

import { CLOUDFLARE_RANGES } from "../cloudflare.js";

const URLS = ["https://www.cloudflare.com/ips-v4", "https://www.cloudflare.com/ips-v6"];

async function fetchLive() {
    const live = new Set();
    for (const url of URLS) {
        const response = await fetch(url, {
            headers: { "User-Agent": "curl/8" },
            signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`${url} answered ${response.status}`);
        for (const line of (await response.text()).split("\n")) if (line.trim()) live.add(line.trim());
    }
    return live;
}

try {
    const live = await fetchLive();
    const ours = new Set(CLOUDFLARE_RANGES);
    const added = [...live].filter((range) => !ours.has(range));
    const gone = [...ours].filter((range) => !live.has(range));
    if (!added.length && !gone.length) {
        console.log(`ok: ${ours.size} ranges match`);
    } else {
        console.log(`added by Cloudflare: ${added.join(", ") || "none"}`);
        console.log(`no longer published: ${gone.join(", ") || "none"}`);
        process.exitCode = 1;
    }
} catch (error) {
    console.log(`could not fetch the Cloudflare ranges: ${error.message}`);
    process.exitCode = 2;
}
