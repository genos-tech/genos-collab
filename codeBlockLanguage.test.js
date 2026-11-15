// Tests for the code-block language normaliser (MIP-1604): the editors throw on a
// language id they have no highlighter for, so a body written through this server
// must only carry ids they know. Mirrors genos-frontend `codeBlockLanguage.test.ts`
// and genos-api `TestCodeBlockLanguage`.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { yDocToBlocks } from "@blocknote/core/yjs";
import {
    EXTRA_CODE_LANGUAGE_ALIASES,
    PICKER_CODE_LANGUAGE_ALIASES,
    SUPPORTED_CODE_LANGUAGE_IDS,
    normalizeCodeBlockLanguages,
    resolveCodeLanguage,
} from "./codeBlockLanguage.js";
import { applyBlocksToDoc, getSchemaHolder } from "./bodyReplace.js";

const text = (t) => ({ type: "text", text: t, styles: {} });
const code = (language, source = "code", extra = {}) => ({
    type: "codeBlock",
    props: { language },
    content: [text(source)],
    children: [],
    ...extra,
});

test("aliases resolve to the editors' ids", () => {
    const cases = {
        ts: "typescript",
        js: "javascript",
        bash: "shellscript",
        sh: "shellscript",
        yml: "yaml",
        py: "python",
        "c++": "cpp",
        "c#": "csharp",
        TS: "typescript",
        Python: "python",
        node: "javascript",
        console: "shellscript",
        svg: "xml",
        golang: "text",
    };
    for (const [raw, expected] of Object.entries(cases)) assert.equal(resolveCodeLanguage(raw), expected, raw);
});

test("a supported id passes through", () => {
    for (const id of SUPPORTED_CODE_LANGUAGE_IDS) assert.equal(resolveCodeLanguage(id), id);
});

test("an unknown language, no language and odd input are plain text", () => {
    for (const raw of ["go", "dockerfile", "toml", "math", "not-a-language", "", "   ", "{r}", null, undefined, 42, {}]) {
        assert.equal(resolveCodeLanguage(raw), "text", String(raw));
    }
});

test("only the first word counts, and a leading dot or language- prefix is dropped", () => {
    for (const raw of ["  ts  ", ".ts", "language-ts", 'ts title="a.ts"', "js{1,3}", "js {1,3}"]) {
        assert.ok(["typescript", "javascript"].includes(resolveCodeLanguage(raw)), raw);
    }
    assert.equal(resolveCodeLanguage("ts title=x"), "typescript");
});

test("every alias target is a supported id (the list stays in step with the frontend)", () => {
    const ids = new Set(SUPPORTED_CODE_LANGUAGE_IDS);
    for (const map of [PICKER_CODE_LANGUAGE_ALIASES, EXTRA_CODE_LANGUAGE_ALIASES]) {
        for (const [alias, target] of Object.entries(map)) {
            assert.ok(ids.has(target), `${alias} -> ${target} is not a supported id`);
            assert.equal(alias, alias.toLowerCase());
        }
    }
    assert.ok(ids.has("typescript") && ids.has("text") && !ids.has("ts"));
});

test("normalizeCodeBlockLanguages rewrites code blocks at any depth and leaves the code alone", () => {
    const source = "def f(x):\n    return x  # 日本語 `tick`\n\n  indented";
    const blocks = [
        { type: "paragraph", props: {}, content: [text("ts")], children: [] },
        code("ts", source),
        {
            type: "bulletListItem",
            props: {},
            content: [text("item")],
            children: [code("go", "x := 1"), code("yml", "a: 1")],
        },
    ];
    const out = normalizeCodeBlockLanguages(blocks);
    assert.equal(out[1].props.language, "typescript");
    assert.deepEqual(out[1].content, [text(source)]);
    assert.deepEqual(
        out[2].children.map((c) => [c.props.language, c.content[0].text]),
        [
            ["text", "x := 1"],
            ["yaml", "a: 1"],
        ]
    );
    assert.deepEqual(out[0], blocks[0]);
    // the input is not mutated
    assert.equal(blocks[1].props.language, "ts");
});

test("a body that is already fine comes back as the same reference", () => {
    const blocks = [code("typescript"), { type: "paragraph", content: [text("x")], children: [code("text")] }];
    assert.equal(normalizeCodeBlockLanguages(blocks), blocks);
    assert.equal(normalizeCodeBlockLanguages(undefined), undefined);
    const noLanguage = [{ type: "codeBlock", props: {}, content: [], children: [] }];
    assert.equal(normalizeCodeBlockLanguages(noLanguage), noLanguage);
});

test("applyBlocksToDoc stores editor ids, not the language the caller sent", () => {
    const doc = new Y.Doc();
    applyBlocksToDoc(doc, [code("ts", "let a = 1"), code("go", "func main() {}"), code("python", "print(1)")]);
    const stored = JSON.parse(JSON.stringify(yDocToBlocks(getSchemaHolder(), doc, "document-store")));
    assert.deepEqual(
        stored.map((b) => [b.props.language, b.content[0].text]),
        [
            ["typescript", "let a = 1"],
            ["text", "func main() {}"],
            ["python", "print(1)"],
        ]
    );
});
