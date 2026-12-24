/**
 * The loop loader: it parses a JSON loop file, compiles it, resolves each hook `"<file>#<export>"` relative to
 * the loop file, and computes the configuration hash a run records, so a run refuses to go on
 * under a changed loop file or hook module.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { compileLoop, hookParts, keysOf, setAt } from './compile-loop.ts';
import type { LoopConfig, LoopFile } from './config.ts';

/** Loads the loop file at `path`; throws on a loop the engine can't run, naming the place at fault. */
export async function loadLoop(path: string): Promise<LoopConfig> {
    let file: LoopFile;
    try {
        file = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
        throw new Error(`loop file ${path}: ${(e as Error).message}`, { cause: e });
    }
    const config = compileLoop(file);
    const dir = dirname(resolve(path));
    for (const [pointer, ref] of Object.entries(config.hooks)) {
        const place = `loop ${config.name}, ${keysOf(pointer).join('.')}`;
        const { module, export: name } = hookParts(ref);
        let mod: Record<string, unknown>;
        try {
            mod = await import(pathToFileURL(resolve(dir, module)).href);
        } catch (e) {
            throw new Error(`${place}: ${module} can't be imported: ${String((e as Error).message).split('\n')[0]}`, { cause: e });
        }
        if (!Object.hasOwn(mod, name)) throw new Error(`${place}: ${module} has no export ${name}`);
        if (typeof mod[name] !== 'function') throw new Error(`${place}: ${module}'s export ${name} is not a function`);
        setAt(config, pointer, mod[name]);
    }
    config.sha256 = configHash(path, Object.values(config.hooks).map((r) => resolve(dir, hookParts(r).module)));
    return config;
}

/**
 * The relative paths that `code` imports statically: `import './a.mts'`, `import { a } from './a.mts'`,
 * `import type { A } from './a.mts'`, `export * from './a.mts'`, or `export { a } from './a.mts'`. An `import` inside a
 * string, a template literal, a comment, or a regex literal, such as a stylesheet line, isn't one, and neither is a
 * path in an `export const` or a dynamic `import()`.
 */
function importsOf(code: string): string[] {
    const parts = scan(code);
    const paths: string[] = [];
    for (let i = 0; i < parts.length; i++) {
        const t = parts[i];
        if ((t !== 'import' && t !== 'export') || parts[i - 1] === '.') continue;
        // The clause before `from`: names, `type`, `as`, `*`, `,`, and a `{ … }` that only `from` can follow. `import './a.mts'` has none.
        let j = i + 1;
        if (t === 'export' || !isString(parts[j])) {
            while (j < parts.length && parts[j] !== 'from' && parts[j - 1] !== '}' && (NAME.test(parts[j][0]) || '*,{}'.includes(parts[j]))) j++;
            if (parts[j] !== 'from') continue;
            j++;
        }
        const path = isString(parts[j]) ? parts[j].slice(1) : '';
        if (/^\.{1,2}\//.test(path)) paths.push(path);
    }
    return paths;
}

/** A string part: its quote, then its text, which can't be confused with a name or a punctuator. */
const isString = (t: string | undefined): t is string => t !== undefined && (t[0] === '"' || t[0] === "'");
/** A character of a name or a number. */
const NAME = /[\p{ID_Continue}$\u200c\u200d]/u;
/** Names after which an expression starts, so a `/` after one starts a regex literal. */
const BEFORE_EXPRESSION = new Set(['await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of', 'return', 'throw', 'typeof', 'void', 'yield']);

/**
 * The parts of `code`, enough to find its imports: each name or number, each punctuator as one character, and
 * each string as its quote and text. Comments, template literals, and regex literals are skipped, a template's
 * `${…}` scanned as code.
 *
 * A `/` that starts no comment starts a regex literal unless it follows the end of an operand: a name other than a
 * keyword in BEFORE_EXPRESSION, a number, a string, a template literal, a regex literal, `)`, `]`, or `}`. After an
 * operand it is a division, so `a / b / c` divides twice. The rule needs no parser, and it errs in rare cases: a
 * regex literal right after the `)` of `if (…)`, `while (…)`, or `for (…)`, or after a block's `}`, reads as a
 * division; a division after a postfix `++` or `--`, or after TypeScript's non-null `!`, reads as a regex literal.
 * A string and a regex literal end at the end of their line, so such an error stays on its line, unless the text
 * read wrongly holds a backtick or a `/*`.
 */
function scan(code: string): string[] {
    const parts: string[] = [];
    // One entry per open `{`: true for a template's `${`, whose `}` resumes the template.
    const braces: boolean[] = [];
    let operand = false;
    let i = code.startsWith('#!') ? code.indexOf('\n') >>> 0 : 0;
    /** Skip a template literal's text from `i`, up to its closing backtick or the next `${`. */
    const template = () => {
        while (i < code.length && code[i] !== '`') {
            if (code[i] === '\\') i++;
            else if (code[i] === '$' && code[i + 1] === '{') {
                braces.push(true);
                i += 2;
                operand = false;
                return;
            }
            i++;
        }
        i++;
        parts.push('`');
        operand = true;
    };
    while (i < code.length) {
        const c = code[i];
        if (/\s/.test(c)) i++;
        else if (c === '/' && code[i + 1] === '/') i = code.indexOf('\n', i) >>> 0;
        else if (c === '/' && code[i + 1] === '*') i = (code.indexOf('*/', i + 2) >>> 0) + 2;
        else if (c === '"' || c === "'") {
            let j = i + 1;
            while (j < code.length && code[j] !== c && code[j] !== '\n') j += code[j] === '\\' ? 2 : 1;
            parts.push(c + code.slice(i + 1, j));
            i = j + 1;
            operand = true;
        } else if (c === '`') {
            i++;
            template();
        } else if (c === '/' && !operand) {
            let j = i + 1;
            let inClass = false;
            while (j < code.length && code[j] !== '\n' && (inClass || code[j] !== '/')) {
                if (code[j] === '\\') j++;
                else if (code[j] === '[') inClass = true;
                else if (code[j] === ']') inClass = false;
                j++;
            }
            j++;
            while (j < code.length && NAME.test(code[j])) j++;
            parts.push('/');
            i = j;
            operand = true;
        } else if (NAME.test(c)) {
            let j = i + 1;
            while (j < code.length && NAME.test(code[j])) j++;
            const name = code.slice(i, j);
            parts.push(name);
            i = j;
            operand = !BEFORE_EXPRESSION.has(name);
        } else {
            i++;
            if (c === '{') braces.push(false);
            if (c === '}' && braces.pop()) {
                template();
                continue;
            }
            parts.push(c);
            operand = c === ')' || c === ']' || c === '}';
        }
    }
    return parts;
}

/** `entry` and the files it imports with relative static imports, transitively. */
function configFiles(entry: string): string[] {
    const seen = new Set<string>();
    const visit = (file: string) => {
        if (seen.has(file)) return;
        seen.add(file);
        for (const path of importsOf(readFileSync(file, 'utf8'))) {
            const dep = resolve(dirname(file), path);
            if (statSync(dep, { throwIfNoEntry: false })?.isFile()) visit(dep);
        }
    };
    visit(resolve(entry));
    return [...seen];
}

/** One sha256 over the loop file and each hook module with its local imports, keyed by path relative to the loop file's folder. */
function configHash(path: string, modules: string[]): string {
    const base = dirname(resolve(path));
    const files = [...new Set([resolve(path), ...modules.flatMap(configFiles)])].sort();
    return createHash('sha256').update(files.map((f) => `${relative(base, f)}\0${readFileSync(f, 'utf8')}`).join('\0')).digest('hex');
}
