// The visitor's address when Cloudflare is in front (MIP-3088): the same rules as
// genos-sockets' `utils/cloudflare.py` and genos-api's `real_client_ip.py`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Hocuspocus } from "@hocuspocus/server";
import { isCloudflareAddress, visitorAddress } from "./cloudflare.js";
import { clientIp, limitsFromEnv, withFloodLimits, DEFAULTS } from "./floodLimits.js";

const CF_EDGE = "172.69.10.20"; // inside 172.64.0.0/13
const CF_EDGE_V6 = "2606:4700:10::1";
const NOT_CF = "198.51.100.7";
const VISITOR = "203.0.113.9";
const ON = { TRUST_CLOUDFLARE_IP: "1" };

const request = (forwarded, cf, remote = "10.0.0.1") => {
    const headers = {};
    if (forwarded !== undefined) headers["x-forwarded-for"] = forwarded;
    if (cf !== undefined) headers["cf-connecting-ip"] = cf;
    return { headers, socket: { remoteAddress: remote } };
};

const CASES = [
    // forwarded, cf-connecting-ip, address when trusted, address when not
    [CF_EDGE, VISITOR, VISITOR, CF_EDGE],
    [`1.2.3.4, ${CF_EDGE}`, VISITOR, VISITOR, CF_EDGE],
    [CF_EDGE_V6, "2001:db8::5", "2001:db8::5", CF_EDGE_V6],
    // Not through Cloudflare: the header is ignored.
    [NOT_CF, "9.9.9.9", NOT_CF, NOT_CF],
    // Only the entry the proxy wrote (the last) counts.
    [`${CF_EDGE}, ${NOT_CF}`, "9.9.9.9", NOT_CF, NOT_CF],
    // No header, or a value that is not one plain address.
    [NOT_CF, undefined, NOT_CF, NOT_CF],
    [CF_EDGE, undefined, CF_EDGE, CF_EDGE],
    [CF_EDGE, "not-an-ip", CF_EDGE, CF_EDGE],
    [CF_EDGE, `${VISITOR}, 1.1.1.1`, CF_EDGE, CF_EDGE],
];

test("behind our Cloudflare zone, the client address is the visitor's", () => {
    for (const [forwarded, cf, trusted] of CASES) {
        assert.equal(clientIp(request(forwarded, cf), 1, true), trusted, `${forwarded} / ${cf}`);
    }
});

test("unless asked for, the header changes nothing", () => {
    for (const [forwarded, cf, , plain] of CASES) {
        assert.equal(clientIp(request(forwarded, cf), 1, limitsFromEnv({}).trustCloudflare), plain, `${forwarded} / ${cf}`);
        assert.equal(clientIp(request(forwarded, cf), 1), plain, `${forwarded} / ${cf}`);
    }
});

test("the header is ignored with no forwarded-for, or no trusted proxy", () => {
    assert.equal(clientIp(request(undefined, VISITOR, CF_EDGE), 1, true), CF_EDGE);
    assert.equal(clientIp(request(CF_EDGE, VISITOR), 0, true), "10.0.0.1");
});

test("TRUST_CLOUDFLARE_IP is off by default and reads the same words as sockets", () => {
    assert.equal(DEFAULTS.trustCloudflare, false);
    for (const value of ["1", "true", "YES", " on "]) {
        assert.equal(limitsFromEnv({ TRUST_CLOUDFLARE_IP: value }).trustCloudflare, true, value);
    }
    for (const value of ["", "0", "false", "off", "2"]) {
        assert.equal(limitsFromEnv({ TRUST_CLOUDFLARE_IP: value }).trustCloudflare, false, value);
    }
});

test("range boundaries", () => {
    assert.ok(isCloudflareAddress("104.16.0.1"));
    assert.ok(isCloudflareAddress("104.23.255.254"));
    assert.ok(!isCloudflareAddress("104.15.255.255"));
    assert.ok(isCloudflareAddress("::ffff:172.64.0.1"));
    assert.ok(isCloudflareAddress(CF_EDGE_V6));
    for (const junk of ["", undefined, "cloudflare", `${CF_EDGE}:443`]) assert.ok(!isCloudflareAddress(junk));
    assert.equal(visitorAddress(CF_EDGE, ` ${VISITOR} `), VISITOR);
    assert.equal(visitorAddress(NOT_CF, VISITOR), null);
});

// One connection attempt a minute per address: who shares a limit shows who is counted.
async function refusals(env, visitors) {
    const hooks = withFloodLimits(
        {},
        { limits: limitsFromEnv({ ...env, COLLAB_CONNECTS_PER_MINUTE: "1" }), logger: { warn() {} } },
    );
    const server = new Hocuspocus({ quiet: true, ...hooks });
    const refused = [];
    for (const visitor of visitors) {
        const payload = { request: request(CF_EDGE, visitor), documentName: "d" };
        refused.push(
            await server.configuration.onConnect(payload).then(
                () => false,
                () => true,
            ),
        );
    }
    return refused;
}

test("the connect limit counts each visitor behind one edge, only when trusted", async () => {
    const visitors = ["203.0.113.1", "203.0.113.2", "203.0.113.1"];
    assert.deepEqual(await refusals(ON, visitors), [false, false, true]);
    assert.deepEqual(await refusals({}, visitors), [false, true, true]);
});
