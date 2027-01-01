import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { METRIC_KEYS, evaluationReportSchema, verdictSchema } from '@harness-arena/protocol';
import type { Evaluator } from '../src/index.js';
import { createFakeJudge, decideVerdict, evaluateBattle, makeTestOutcome } from '../src/index.js';
import {
  assertionsResult,
  buildResult,
  fakeRunner,
  makeCtx,
  makeSpec,
  metricsWith,
  shellLineOf,
} from './helpers.js';

let workspace: string;

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'arena-evaluate-'));
  await fs.writeFile(path.join(workspace, 'CHANGELOG.md'), '# Changelog\n\n- fixed math\n', 'utf8');
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

const order: string[] = [];

function slowEvaluator(id: string, applies = true): Evaluator {
  return {
    id,
    kind: 'deterministic',
    applies: () => applies,
    async run() {
      order.push(`${id}:start`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(`${id}:end`);
      return [
        {
          evaluatorId: id,
          kind: 'deterministic' as const,
          side: 'a' as const,
          status: 'passed' as const,
          score: null,
          summary: `${id} ok`,
          durationMs: 1,
        },
      ];
    },
  };
}

describe('evaluateBattle', () => {
  it('runs applicable evaluators one at a time and records their results', async () => {
    order.length = 0;
    const { ctx, events } = makeCtx({});
    const report = await evaluateBattle(ctx, [slowEvaluator('first'), slowEvaluator('second')]);

    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
    expect(report.results.map((r) => r.evaluatorId)).toEqual(['first', 'second']);
    expect(evaluationReportSchema.parse(report).completedAt).toBe(report.completedAt);
    expect(events.map((e) => e.event.type)).toEqual([
      'evaluation.started',
      'evaluation.completed',
      'evaluation.started',
      'evaluation.completed',
    ]);
  });

  it('records evaluators that do not apply, with the reason', async () => {
    const { ctx } = makeCtx({});
    const report = await evaluateBattle(ctx);
    const byId = Object.fromEntries(report.unavailable.map((u) => [u.evaluatorId, u.reason]));
    expect(byId['repo-tests']).toContain('evaluation.tests');
    expect(byId['assertions']).toContain('evaluation.assertions');
    expect(byId['build-checks']).toContain('evaluation.build');
    expect(byId['judge']).toContain('disabled');
    expect(report.results.map((r) => r.evaluatorId)).toEqual(['diff-signals', 'diff-signals']);
  });

  it('turns a throwing evaluator into an error result instead of failing the battle', async () => {
    const broken: Evaluator = {
      id: 'broken',
      kind: 'deterministic',
      applies: () => true,
      run: async () => {
        throw new Error('boom');
      },
    };
    const { ctx, events } = makeCtx({});
    const report = await evaluateBattle(ctx, [broken, slowEvaluator('after')]);
    expect(report.results[0]).toMatchObject({ evaluatorId: 'broken', status: 'error', side: null });
    expect(report.results[0]?.summary).toContain('boom');
    expect(report.results[1]?.evaluatorId).toBe('after');
    expect(events.filter((e) => e.event.type === 'evaluation.completed')).toHaveLength(2);
  });

  it('records an evaluator whose applies() throws', async () => {
    const broken: Evaluator = {
      id: 'repo-tests',
      kind: 'deterministic',
      applies: () => {
        throw new Error('bad spec');
      },
      run: async () => [],
    };
    const { ctx } = makeCtx({});
    const report = await evaluateBattle(ctx, [broken]);
    expect(report.unavailable[0]).toMatchObject({ evaluatorId: 'repo-tests' });
    expect(report.unavailable[0]?.reason).toContain('bad spec');
    expect(report.results).toContainEqual(
      expect.objectContaining({ evaluatorId: 'repo-tests', side: null, status: 'error' }),
    );
  });

  it('marks configured evaluators returning no results as errors without inventing omitted evaluators', async () => {
    const spec = makeSpec({
      evaluation: {
        tests: { command: 'test' },
        build: ['build'],
        assertions: [{ type: 'max-files-changed', max: 5 }],
      },
    });
    const { ctx } = makeCtx({ spec });
    for (const id of ['repo-tests', 'build-checks', 'assertions']) {
      const evaluator: Evaluator = { id, kind: 'deterministic', applies: () => true, run: async () => [] };
      const report = await evaluateBattle(ctx, [evaluator]);
      expect(report.results).toEqual([
        expect.objectContaining({ evaluatorId: id, side: null, status: 'error' }),
      ]);
      expect(report.unavailable.map((entry) => entry.evaluatorId)).toEqual([id]);
    }
    expect((await evaluateBattle(ctx, [])).results).toEqual([]);
    for (const evaluator of [
      { id: 'assertions', kind: 'deterministic' as const, applies: () => false, run: async () => [] },
      {
        id: 'assertions',
        kind: 'deterministic' as const,
        applies: () => true,
        run: async () => [assertionsResult('a', 1, 1)],
      },
    ]) {
      const report = await evaluateBattle(ctx, [evaluator]);
      expect(report.results).toEqual([
        expect.objectContaining({ evaluatorId: 'assertions', status: 'error' }),
      ]);
    }
  });

  it('rejects equally truncated configured checks and retains independent correctness evidence', async () => {
    const spec = makeSpec({
      evaluation: {
        build: ['one', 'two'],
        assertions: [
          { type: 'max-files-changed', max: 5 },
          { type: 'max-files-changed', max: 10 },
        ],
      },
    });
    const metric = (value: number) => ({ value, status: 'observed' as const, source: 'cli' });
    const { ctx } = makeCtx({
      spec,
      a: { metrics: metricsWith({ duration_ms: metric(100) }) },
      b: { metrics: metricsWith({ duration_ms: metric(1000) }) },
    });
    for (const [id, pair] of [
      ['assertions', [assertionsResult('a', 1, 1), assertionsResult('b', 0, 1)]],
      ['build-checks', [buildResult('a', 1, 1), buildResult('b', 0, 1)]],
    ] as const) {
      const evaluator: Evaluator = {
        id,
        kind: 'deterministic',
        applies: () => true,
        run: async () => [...pair],
      };
      const report = await evaluateBattle(ctx, [evaluator]);
      expect(report.results).toEqual([
        expect.objectContaining({ evaluatorId: id, side: null, status: 'error' }),
      ]);
      expect(decideVerdict(report, ctx.sides).winner).toBe('inconclusive');
    }
    const truncated: Evaluator = {
      id: 'assertions',
      kind: 'deterministic',
      applies: () => true,
      run: async () => [assertionsResult('a', 1, 1), assertionsResult('b', 0, 1)],
    };
    const complete: Evaluator = {
      id: 'build-checks',
      kind: 'deterministic',
      applies: () => true,
      run: async () => [buildResult('a', 2, 2), buildResult('b', 1, 2)],
    };
    const report = await evaluateBattle(ctx, [truncated, complete]);
    expect(decideVerdict(report, ctx.sides)).toMatchObject({ winner: 'a', decisiveFactors: ['build'] });
  });

  it('does not present an unavailable assertion as a failed check in evidence', async () => {
    const spec = makeSpec({ evaluation: { assertions: [{ type: 'max-files-changed', max: 5 }] } });
    const { ctx } = makeCtx({ spec });
    const unavailable = assertionsResult('a', 0, 1);
    unavailable.status = 'error';
    unavailable.details = {
      passed: 0,
      failed: 0,
      total: 1,
      checks: [{ index: 0, label: 'check', passed: false, unavailable: true }],
    };
    const available = assertionsResult('b', 1, 1);
    available.details = {
      passed: 1,
      failed: 0,
      total: 1,
      checks: [{ index: 0, label: 'check', passed: true }],
    };
    const evaluator: Evaluator = {
      id: 'assertions',
      kind: 'deterministic',
      applies: () => true,
      run: async () => [unavailable, available],
    };
    const report = await evaluateBattle(ctx, [evaluator]);
    expect(report.evidence).toContainEqual(
      expect.objectContaining({ label: 'Assertion: check', a: null, b: 'passed', favors: 'none' }),
    );
  });

  it('allows efficiency for unconfigured skips but not for a configured empty factor', async () => {
    const spec = makeSpec({ evaluation: { assertions: [{ type: 'max-files-changed', max: 5 }] } });
    const metric = (value: number) => ({ value, status: 'observed' as const, source: 'cli' });
    const { ctx } = makeCtx({
      spec,
      a: { metrics: metricsWith({ duration_ms: metric(100) }) },
      b: { metrics: metricsWith({ duration_ms: metric(1000) }) },
    });
    expect(decideVerdict(await evaluateBattle(ctx), ctx.sides)).toMatchObject({
      winner: 'a',
      decisiveFactors: ['efficiency'],
    });
    const configured = makeSpec({
      evaluation: { tests: { command: 'test' }, assertions: [{ type: 'max-files-changed', max: 5 }] },
    });
    const { ctx: configuredCtx } = makeCtx({ spec: configured, a: ctx.sides.a, b: ctx.sides.b });
    const empty: Evaluator = {
      id: 'repo-tests',
      kind: 'deterministic',
      applies: () => true,
      run: async () => [],
    };
    const assertions: Evaluator = {
      id: 'assertions',
      kind: 'deterministic',
      applies: () => true,
      run: async () => [assertionsResult('a', 1, 1), assertionsResult('b', 1, 1)],
    };
    expect(
      decideVerdict(await evaluateBattle(configuredCtx, [empty, assertions]), configuredCtx.sides)
        .decisiveFactors,
    ).not.toContain('efficiency');
  });

  it('treats a deterministic evaluator that could only skip as unavailable evidence', async () => {
    const spec = makeSpec({ evaluation: { tests: { command: 'npm test' } } });
    const { ctx } = makeCtx({ spec, a: { status: 'failed' }, b: { status: 'timed_out' } });
    const report = await evaluateBattle(ctx);
    expect(report.unavailable.map((u) => u.evaluatorId)).toContain('repo-tests');
    expect(
      report.results.filter((r) => r.evaluatorId === 'repo-tests').every((r) => r.status === 'skipped'),
    ).toBe(true);
  });

  it('does not turn a timed-out or unstarted build check into a correctness failure', async () => {
    for (const unknown of [
      { exitCode: null, timedOut: true },
      { exitCode: null, spawnError: 'could not start' },
      { exitCode: 0, aborted: true },
      { exitCode: 0, timedOut: true },
    ]) {
      const spec = makeSpec({ evaluation: { build: ['npm run build'] } });
      const { ctx } = makeCtx({
        spec,
        runner: fakeRunner((_call, i) => (i === 0 ? { exitCode: 0 } : unknown)),
      });
      const report = await evaluateBattle(ctx);
      const builds = report.results.filter((r) => r.evaluatorId === 'build-checks');
      expect(builds).toHaveLength(2);
      expect(builds[0]).toMatchObject({ side: 'a', status: 'passed' });
      expect(builds[1]).toMatchObject({ side: 'b', status: 'error', score: null });
      expect(decideVerdict(report, ctx.sides).winner).toBe('inconclusive');
    }
  });

  it('compares every protocol metric and builds evidence', async () => {
    const { ctx } = makeCtx({});
    const report = await evaluateBattle(ctx, []);
    expect(report.comparisons).toHaveLength(METRIC_KEYS.length);
    expect(report.evidence).toEqual([]);
    expect(report.results).toEqual([]);
  });

  it('runs the real evaluators end to end and feeds a usable verdict', async () => {
    const spec = makeSpec({
      evaluation: {
        tests: { command: 'npm test', parser: 'auto', timeoutMs: 60_000 },
        build: ['npm run build'],
        assertions: [
          { type: 'file-exists', path: 'CHANGELOG.md', label: 'changelog written' },
          { type: 'max-files-changed', max: 5 },
        ],
        judge: { enabled: true },
      },
    });
    const judge = createFakeJudge('{"winner":"X","confidence":0.7,"rationale":"tidier"}');
    const runner = fakeRunner((call) => {
      const line = shellLineOf(call);
      if (line === 'npm run build') return { exitCode: 0 };
      return call.cwd.endsWith('side-b')
        ? { stdout: ['      Tests  1 failed | 3 passed (4)', ' FAIL  test/math.test.ts > adds'], exitCode: 1 }
        : { stdout: ['      Tests  4 passed (4)'], exitCode: 0 };
    });

    const { ctx, events } = makeCtx({
      spec,
      runner,
      judge,
      a: {
        workspace: path.join(workspace, 'side-a'),
        artifacts: {
          changedFiles: [{ path: 'src/math.ts', kind: 'modify', linesAdded: 2, linesRemoved: 1 }],
        },
        baseline: makeTestOutcome({
          passed: 3,
          failed: 1,
          total: 4,
          failingTests: ['test/math.test.ts > adds'],
        }),
      },
      b: {
        workspace: path.join(workspace, 'side-b'),
        artifacts: {
          changedFiles: [{ path: 'src/math.ts', kind: 'modify', linesAdded: 9, linesRemoved: 0 }],
        },
        baseline: makeTestOutcome({
          passed: 3,
          failed: 1,
          total: 4,
          failingTests: ['test/math.test.ts > adds'],
        }),
      },
    });

    const report = await evaluateBattle(ctx);
    expect(evaluationReportSchema.parse(report)).toBeTruthy();
    const ids = [...new Set(report.results.map((r) => r.evaluatorId))];
    expect(ids).toEqual(['repo-tests', 'build-checks', 'assertions', 'diff-signals', 'judge']);

    // The assertion about CHANGELOG.md fails for both sides: their workspaces do not exist on disk.
    const assertions = report.results.filter((r) => r.evaluatorId === 'assertions');
    expect(assertions.every((r) => r.status === 'failed')).toBe(true);

    const verdict = decideVerdict(report, {
      a: { status: ctx.sides.a.status, metrics: ctx.sides.a.metrics },
      b: { status: ctx.sides.b.status, metrics: ctx.sides.b.metrics },
    });
    expect(verdictSchema.parse(verdict)).toBeTruthy();
    expect(verdict).toMatchObject({ winner: 'a', decisiveFactors: ['tests'] });
    expect(verdict.judge).not.toBeNull();
    expect(events.some((e) => e.event.type === 'test.completed')).toBe(true);

    const prompt = judge.prompts[0] ?? '';
    expect(prompt).toContain('Candidate X');
    expect(/\bside [ab]\b/i.test(prompt)).toBe(false);
  });
});
