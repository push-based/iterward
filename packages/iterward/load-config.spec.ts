/**
 * node --test load-config.spec.ts
 *
 * Proves which files the configuration hash covers: each hook module and the files it imports with a static
 * import or re-export of a relative path, transitively. A path in a string, a comment, or an `export const` is
 * no import, and a path that isn't a file is skipped. Each test extends the fixture loop's hook module and checks
 * whether a change in a file changes the hash.
 */

import assert from 'node:assert/strict';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadLoop } from './load-config.ts';

const FIXTURE = fileURLToPath(new URL('./spec/loop/', import.meta.url));

/** A copy of the fixture loop in a temporary folder, with `files` written and `hook` appended to its hook module. */
function loop(hook: string, files: Record<string, string> = {}): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), 'iterward-hash-'));
    cpSync(FIXTURE, dir, { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
    appendFileSync(join(dir, 'hooks.mts'), `${hook}\n`);
    return { dir, path: join(dir, 'fixture.loop.json') };
}

/** Whether a change in the loop folder's `file` changes the loop's hash. */
async function hashed({ dir, path }: { dir: string; path: string }, file: string): Promise<boolean> {
    const before = (await loadLoop(path)).sha256;
    appendFileSync(join(dir, file), '// changed\n');
    return (await loadLoop(path)).sha256 !== before;
}

/** A module that exports `name`. */
const mod = (name: string) => `export const ${name} = 1;\n`;

test('a side-effect import, an import from, and an export * from a relative path are followed', async () => {
    const env = loop(["import './a.mts';", "import { b } from './b.mts';", "export * from './c.mts';", 'export const used = b;'].join('\n'), {
        'a.mts': mod('a'),
        'b.mts': mod('b'),
        'c.mts': mod('c'),
    });
    for (const f of ['a.mts', 'b.mts', 'c.mts']) assert.ok(await hashed(env, f), `${f} is hashed`);
});

test('an import inside a string is no import, and neither is a path in an export const', async () => {
    const env = loop(["export const LINE = \"import './a.mts'\";", "export const SHEET = '@import \"./b.mts\";';", "export const PATH = './c.mts';"].join('\n'), {
        'a.mts': mod('a'),
        'b.mts': mod('b'),
        'c.mts': mod('c'),
    });
    for (const f of ['a.mts', 'b.mts', 'c.mts']) assert.equal(await hashed(env, f), false, `${f} is not hashed`);
});

test('an import inside a comment is ignored', async () => {
    const env = loop(["// import './a.mts';", "/* import './b.mts'; */", '/**', " * import { c } from './c.mts';", ' */'].join('\n'), {
        'a.mts': mod('a'),
        'b.mts': mod('b'),
        'c.mts': mod('c'),
    });
    for (const f of ['a.mts', 'b.mts', 'c.mts']) assert.equal(await hashed(env, f), false, `${f} is not hashed`);
});

test('imports are followed transitively, a cycle included', async () => {
    const env = loop("import { a } from './a.mts';\nexport const fromA = a;", {
        'a.mts': "import { b } from './b.mts';\nexport const a = b;\n",
        'b.mts': "import './a.mts';\nexport const b = 1;\n",
    });
    for (const f of ['a.mts', 'b.mts']) assert.ok(await hashed(env, f), `${f} is hashed`);
});

test('a path that isn\'t a file is skipped', async () => {
    const env = loop(["import type { Missing } from './missing.mts';", "import type { Folder } from './folder';", 'export type Both = Missing | Folder;'].join('\n'), {
        'a.mts': mod('a'),
    });
    mkdirSync(join(env.dir, 'folder'));
    assert.match((await loadLoop(env.path)).sha256, /^[0-9a-f]{64}$/);
    assert.equal(await hashed(env, 'a.mts'), false, 'a file no hook imports is not hashed');
});

test('an import after a regex literal that holds a quote is followed', async () => {
    const env = loop("const QUOTE = /\"/; const URL = \"http://x\"; import { q } from './q.mts';\nexport const used = [QUOTE, URL, q];", { 'q.mts': mod('q') });
    assert.ok(await hashed(env, 'q.mts'), 'q.mts is hashed');
});

test('an import after a regex literal that holds a backtick is followed', async () => {
    const env = loop(["const TICK = /`/;", 'const GLOB = `src/*`;', "import { t } from './t.mts';", '/** The end. */', 'export const used = [TICK, GLOB, t];'].join('\n'), { 't.mts': mod('t') });
    assert.ok(await hashed(env, 't.mts'), 't.mts is hashed');
});

test('a slash after an operand divides, so a line that divides twice hides no import', async () => {
    // Read as a regex literal, any of these slashes would run to the quoted slash after it and hide the import.
    const env = loop([
        'const n = 6;',
        "export const ratio = n / 2 / n + '/'; import { a } from './a.mts';",
        'export const half = n / 2, slash = "/"; import { b } from \'./b.mts\';',
        "export const mean = (n + 1) / 2 + '/'; import { c } from './c.mts';",
        'export const used = [a, b, c];',
    ].join('\n'), { 'a.mts': mod('a'), 'b.mts': mod('b'), 'c.mts': mod('c') });
    for (const f of ['a.mts', 'b.mts', 'c.mts']) assert.ok(await hashed(env, f), `${f} is hashed`);
});

test('a slash where an expression starts begins a regex literal, a slash in a character class included', async () => {
    // Read as a division, or ended at the slash in the class, each regex literal would open a template literal at its backtick.
    const env = loop([
        'const ticked = (s: string) => /[/`]/.test(s);',
        "import { a } from './a.mts';",
        'function quoted(s: string) {',
        '    return /`/.test(s);',
        '}',
        "import { b } from './b.mts';",
        'export const used = [ticked, quoted, a, b];',
    ].join('\n'), { 'a.mts': mod('a'), 'b.mts': mod('b') });
    for (const f of ['a.mts', 'b.mts']) assert.ok(await hashed(env, f), `${f} is hashed`);
});

test('a template literal is skipped, its ${} nesting included, and an import in it is no import', async () => {
    const env = loop(["export const SHEET = `", "import './s.mts';", "${{ tick: '`' }.tick}`;", "export const NESTED = `${`${'}'}`}`; import { n } from './n.mts';", 'export const used = n;'].join('\n'), {
        's.mts': mod('s'),
        'n.mts': mod('n'),
    });
    assert.equal(await hashed(env, 's.mts'), false, 's.mts is not hashed');
    assert.ok(await hashed(env, 'n.mts'), 'n.mts is hashed');
});
