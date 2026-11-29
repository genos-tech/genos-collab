import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { makeTokenVerifier, normalizePem, parseBoolDefaultTrue, parsePublicKeys } from "./tokenVerify.js";

const SECRET = "shared-secret-for-tests";
const rsa = () =>
    crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
const { publicKey: PUB, privateKey: PRIV } = rsa();
const { publicKey: OTHER_PUB, privateKey: OTHER_PRIV } = rsa();
const { privateKey: THIRD_PRIV } = rsa();

const hs = (claims = { user_id: "u1" }) => jwt.sign(claims, SECRET, { algorithm: "HS256" });
const rs = (claims = { user_id: "u1" }, key = PRIV) => jwt.sign(claims, key, { algorithm: "RS256" });

test("default: HS256 only, exactly as before", () => {
    const verify = makeTokenVerifier({ secret: SECRET });
    assert.equal(verify(hs()).user_id, "u1");
    assert.throws(() => verify(rs()), /not accepted/);
});

test("dual-accept window: both HS256 and RS256 verify", () => {
    const verify = makeTokenVerifier({ secret: SECRET, publicKey: PUB });
    assert.equal(verify(hs()).user_id, "u1");
    assert.equal(verify(rs()).user_id, "u1");
});

test("after the window a forged HS256 token is refused, RS256 still works", () => {
    const verify = makeTokenVerifier({ secret: SECRET, publicKey: PUB, acceptHs256: false });
    assert.throws(() => verify(hs()), /not accepted/);
    assert.equal(verify(rs()).user_id, "u1");
});

test("a verifier with only the public key has no secret to forge with", () => {
    const verify = makeTokenVerifier({ publicKey: PUB });
    assert.throws(() => verify(hs()), /not accepted/);
    assert.equal(verify(rs()).user_id, "u1");
});

test("RS256 signed by another key is refused", () => {
    const verify = makeTokenVerifier({ secret: SECRET, publicKey: PUB });
    assert.throws(() => verify(rs({ user_id: "u1" }, OTHER_PRIV)), /invalid signature/);
});

test("the public key used as an HMAC secret is refused (algorithm confusion)", () => {
    const forged = jwt.sign({ user_id: "u1" }, PUB, { algorithm: "HS256" });
    for (const acceptHs256 of [true, false]) {
        const verify = makeTokenVerifier({ secret: SECRET, publicKey: PUB, acceptHs256 });
        assert.throws(() => verify(forged), /invalid signature|not accepted/);
    }
});

test("alg none, HS512 and garbage are refused", () => {
    const verify = makeTokenVerifier({ secret: SECRET, publicKey: PUB });
    const none = jwt.sign({ user_id: "u1" }, "", { algorithm: "none" });
    assert.throws(() => verify(none));
    assert.throws(() => verify(jwt.sign({ user_id: "u1" }, SECRET, { algorithm: "HS512" })));
    assert.throws(() => verify("not.a.jwt"));
    assert.throws(() => verify(""));
});

test("expired RS256 is refused", () => {
    const verify = makeTokenVerifier({ publicKey: PUB });
    assert.throws(() => verify(rs({ user_id: "u1", exp: 1 })), /expired/);
});

test("nothing configured is an error, not an open door", () => {
    assert.throws(() => makeTokenVerifier({}));
    assert.throws(() => makeTokenVerifier({ secret: SECRET, acceptHs256: false }));
});

test("PEM with literal backslash-n and the boolean parser", () => {
    const oneLine = PUB.trim().replace(/\n/g, "\\n");
    assert.equal(makeTokenVerifier({ publicKey: oneLine })(rs()).user_id, "u1");
    assert.equal(normalizePem(undefined), "");
    assert.equal(parseBoolDefaultTrue(undefined), true);
    assert.equal(parseBoolDefaultTrue("false"), false);
    assert.equal(parseBoolDefaultTrue("OFF"), false);
    assert.equal(parseBoolDefaultTrue("true"), true);
});

test("a key rotation disconnects nobody: the extra public key verifies too (MIP-2687)", () => {
    for (const keys of [
        { publicKey: PUB, extraPublicKeys: OTHER_PUB },
        { publicKey: OTHER_PUB, extraPublicKeys: PUB },
    ]) {
        const verify = makeTokenVerifier({ ...keys, acceptHs256: false });
        assert.equal(verify(rs()).user_id, "u1");
        assert.equal(verify(rs({ user_id: "u2" }, OTHER_PRIV)).user_id, "u2");
        assert.throws(() => verify(rs({ user_id: "u1" }, THIRD_PRIV)), /invalid signature/);
        assert.throws(() => verify(hs()), /not accepted/);
        assert.throws(() => verify(rs({ user_id: "u1", exp: 1 })), /expired/);
        for (const pem of [PUB, OTHER_PUB]) {
            assert.throws(() => verify(jwt.sign({ user_id: "u1" }, pem, { algorithm: "HS256" })), /not accepted/);
        }
    }
});

test("JWT_EXTRA_PUBLIC_KEYS holds public keys and nothing else", () => {
    assert.deepEqual(parsePublicKeys(""), []);
    assert.equal(parsePublicKeys(PUB + OTHER_PUB).length, 2);
    assert.equal(parsePublicKeys((PUB + OTHER_PUB).replace(/\n/g, "\\n")).length, 2);
    for (const bad of [PRIV, "nonsense", PUB + "tail", PUB + PRIV]) {
        assert.throws(() => parsePublicKeys(bad), /public keys only/);
    }
    const { publicKey: EC_PUB } = crypto.generateKeyPairSync("ec", {
        namedCurve: "P-256",
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    assert.throws(() => parsePublicKeys(EC_PUB), /RSA keys only/);
    assert.throws(() => parsePublicKeys("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----"));
});
