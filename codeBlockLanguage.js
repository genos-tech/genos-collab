// The language of a code block, kept to ids the editors can render (MIP-1604).
//
// BlockNote's highlighted code block (the editors' `codeBlockOptions`) throws
// "Language X is not supported." from its node view when `props.language` is not one
// of its supported ids (`typescript`, not its alias `ts`), and the note body then never
// mounts. This server's own schema holder cannot throw (`createCodeBlockSpec({})` has no
// language list), so it would store whatever language it is given and hand a body the
// editors choke on to every client. `applyBlocksToDoc` therefore runs the incoming
// blocks through `normalizeCodeBlockLanguages` before they reach the Yjs doc.
//
// KEEP IN SYNC with genos-frontend `src/components/editors/codeBlockLanguage.ts`
// (`resolveCodeLanguage`, `EXTRA_CODE_LANGUAGE_ALIASES`, `normalizeCodeBlockLanguages`)
// and with genos-api `blocknote_md.py` (`resolve_code_language`). The data is copied,
// not shared: this repo does not depend on `@blocknote/code-block`.
// `codeBlockLanguage.test.js` fails if an alias points at an id that is not listed here.

export const PLAIN_TEXT_LANGUAGE = "text";

/** The ids the editors' language picker offers (`@blocknote/code-block` 0.57). */
export const SUPPORTED_CODE_LANGUAGE_IDS = Object.freeze([
    "text", "c", "cpp", "css", "glsl", "graphql", "haml", "html", "java", "javascript", "json",
    "jsonc", "jsonl", "jsx", "julia", "less", "markdown", "mdx", "php", "postcss", "pug",
    "python", "r", "regexp", "sass", "scss", "shellscript", "sql", "svelte", "typescript",
    "vue", "vue-html", "wasm", "wgsl", "xml", "yaml", "tsx", "haskell", "csharp", "latex",
    "lua", "mermaid", "ruby", "rust", "scala", "swift", "kotlin", "objective-c",
]);

/** Aliases the editors' language picker carries itself. */
export const PICKER_CODE_LANGUAGE_ALIASES = Object.freeze({
    txt: "text",
    plain: "text",
    "c++": "cpp",
    gql: "graphql",
    js: "javascript",
    jl: "julia",
    md: "markdown",
    jade: "pug",
    py: "python",
    regex: "regexp",
    bash: "shellscript",
    sh: "shellscript",
    shell: "shellscript",
    zsh: "shellscript",
    ts: "typescript",
    yml: "yaml",
    typescriptreact: "tsx",
    hs: "haskell",
    "c#": "csharp",
    cs: "csharp",
    mmd: "mermaid",
    rb: "ruby",
    rs: "rust",
    kt: "kotlin",
    kts: "kotlin",
    objc: "objective-c",
});

/**
 * Names the picker does not carry, each pointing at a supported id. A language with no
 * highlighter in the editors (go, dockerfile, toml, ...) is deliberately NOT here: it
 * resolves to plain text.
 */
export const EXTRA_CODE_LANGUAGE_ALIASES = Object.freeze({
    // JavaScript / TypeScript family
    node: "javascript",
    nodejs: "javascript",
    mjs: "javascript",
    cjs: "javascript",
    javascriptreact: "jsx",
    mts: "typescript",
    cts: "typescript",
    // Shell
    console: "shellscript",
    "shell-session": "shellscript",
    shellsession: "shellscript",
    terminal: "shellscript",
    ksh: "shellscript",
    fish: "shellscript",
    // Data / markup
    htm: "html",
    xhtml: "html",
    svg: "xml",
    xsd: "xml",
    xsl: "xml",
    plist: "xml",
    json5: "jsonc",
    ndjson: "jsonl",
    yamlfrontmatter: "yaml",
    mdown: "markdown",
    // Others
    python3: "python",
    py3: "python",
    pyw: "python",
    cc: "cpp",
    cxx: "cpp",
    hpp: "cpp",
    h: "c",
    "c-sharp": "csharp",
    golang: "text",
    tex: "latex",
    postgresql: "sql",
    postgres: "sql",
    mysql: "sql",
    sqlite: "sql",
    plsql: "sql",
    // Output, not code
    plaintext: "text",
    none: "text",
    nohighlight: "text",
    output: "text",
    log: "text",
    diff: "text",
});

const supported = new Set(SUPPORTED_CODE_LANGUAGE_IDS);
const aliasToId = new Map([...Object.entries(EXTRA_CODE_LANGUAGE_ALIASES), ...Object.entries(PICKER_CODE_LANGUAGE_ALIASES)]);

/**
 * A language id the editors can render, for whatever name a block carries. An id passes
 * through, an alias (any case) maps to its id, anything else (including an empty name or
 * a non-string) is plain text. Only the first word counts, so `ts title="a.ts"` or
 * `js {1,3}` still resolve. Never throws.
 */
export const resolveCodeLanguage = (raw) => {
    if (typeof raw !== "string") return PLAIN_TEXT_LANGUAGE;
    const name = raw
        .trim()
        .split(/[\s{]/, 1)[0]
        .toLowerCase()
        .replace(/^\./, "")
        .replace(/^language-/, "");
    if (!name) return PLAIN_TEXT_LANGUAGE;
    if (supported.has(name)) return name;
    return aliasToId.get(name) ?? PLAIN_TEXT_LANGUAGE;
};

/**
 * `blocks` with every code block (at any depth) set to a language the editors can render.
 * The code itself is not touched, and a body that is already fine is returned as it was
 * (same reference), so a caller can tell whether anything changed.
 */
export const normalizeCodeBlockLanguages = (blocks) => {
    if (!Array.isArray(blocks)) return blocks;
    let changed = false;
    const out = blocks.map((block) => {
        if (!block || typeof block !== "object") return block;
        let next = block;
        // A block with no `language` prop gets the schema default, which is valid.
        if (block.type === "codeBlock" && block.props && "language" in block.props) {
            const language = resolveCodeLanguage(block.props.language);
            if (language !== block.props.language) next = { ...next, props: { ...block.props, language } };
        }
        if (Array.isArray(block.children) && block.children.length > 0) {
            const children = normalizeCodeBlockLanguages(block.children);
            if (children !== block.children) next = { ...next, children };
        }
        if (next !== block) changed = true;
        return next;
    });
    return changed ? out : blocks;
};
