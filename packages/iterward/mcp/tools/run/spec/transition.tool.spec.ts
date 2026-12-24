import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { json, startedRun, text } from '../../../spec/fixtures.ts';
import { nextTool } from '../../dispatch/next.tool.ts';
import { resultTool } from '../../dispatch/result.tool.ts';
import { gateTool } from '../../gates/gate.tool.ts';
import { showTool } from '../../views/show.tool.ts';
import { transitionTool } from '../transition.tool.ts';

/**
 * A run of a fresh fixture loop parked at `blocked` from `build`, after the gate approved and froze its files: the
 * shared fixtures stop no run on human moves, so the tools drive it there. Returns the run and the blocked stop.
 */
async function blockedRun() {
    const run = startedRun();
    const write = (file: string, status = 'ok') => writeFileSync(join(dirname(run), file), `---\nid: ${file}\nstatus: ${status}\n---\n`);
    await nextTool.handler({ run });
    write('notes.md');
    assert.equal(json(await resultTool.handler({ run })).do, 'dispatch');
    write('plan.md');
    write('diff.md');
    assert.equal(json(await resultTool.handler({ run })).stop, 'gate');
    assert.equal(json(await gateTool.handler({ gate: 'gate', run, decision: 'approved', note: 'fine' })).status, 'build');
    await nextTool.handler({ run });
    write('build.1.report.md', 'blocked');
    const stop = json(await resultTool.handler({ run }));
    assert.equal(stop.stop, 'blocked');
    return { run, stop };
}

test('transition moves the run along a move the stop lists, and returns ok, the status, and blockedFrom', async () => {
    const { run, stop } = await blockedRun();
    assert.deepEqual(stop.moves[0], { call: 'transition', to: 'build', resumes: true });
    assert.deepEqual(json(await transitionTool.handler({ run, to: 'build', note: 'try again' })), { ok: true, status: 'build', blockedFrom: null });
    assert.equal(json(await showTool.handler({ run })).status, 'build');
});

test('transition refuses a state that is no human move, and a call without a note, and leaves the run file unchanged', async () => {
    const { run } = await blockedRun();
    const before = readFileSync(run, 'utf8');
    const refused = await transitionTool.handler({ run, to: 'verify-build', note: 'skip ahead' });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /^transition refused:/);
    assert.equal(readFileSync(run, 'utf8'), before, 'the refusal leaves the run unchanged');
    const malformed = await transitionTool.handler({ run, to: 'build' });
    assert.equal(malformed.isError, true);
    assert.equal(text(malformed), 'transition malformed call: note is required');
    assert.equal(readFileSync(run, 'utf8'), before, 'the malformed call leaves the run unchanged');
});

test('a move into a step that writes a frozen file drops the freeze and the decision of the gate that froze it', async () => {
    const { run, stop } = await blockedRun();
    const files = ['notes.md', 'plan.md', 'diff.md'].map((f) => join(dirname(run), f));
    assert.deepEqual(stop.moves[1], { call: 'transition', to: 'revision', drops: { gate: 'gate', files } });
    assert.deepEqual(json(await showTool.handler({ run })).freezes, { 'notes.md': 'gate', 'plan.md': 'gate', 'diff.md': 'gate' });
    assert.deepEqual(json(await transitionTool.handler({ run, to: 'revision', note: 'rework the plan' })), { ok: true, status: 'revision', blockedFrom: null });
    const shown = json(await showTool.handler({ run }));
    assert.deepEqual([shown.status, shown.freezes, shown.gates], ['revision', {}, {}]);
});
