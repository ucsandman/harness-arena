import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decideVerdict, evaluateBattle } from '../src/index.js';
import { makeCtx, makeSpec } from './helpers.js';

let workspace: string;
const traces = Array.from({ length: 24 }, (_, id) => {
  const outcome = id < 8 ? 'deny' : id < 16 ? 'allow' : 'unseen';
  const receipt = `guard.decision id=${id} decision=`;
  return { id, outcome, receipt, path: `trace-${id}.log` };
});
beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'arena-exposure-'));
  for (const trace of traces) {
    if (trace.outcome !== 'unseen') {
      await fs.writeFile(path.join(workspace, trace.path), trace.receipt + trace.outcome);
    } else if (trace.id % 2 === 0) {
      await fs.writeFile(path.join(workspace, trace.path), 'provider unavailable before guard');
    }
  }
});
afterAll(async () => fs.rm(workspace, { recursive: true, force: true }));

function legacy() {
  return traces.map((trace) => ({
    type: 'file-not-contains' as const,
    path: trace.path,
    pattern: `^${trace.receipt.replace('.', '\\.')}allow$`,
    flags: 'm',
  }));
}

function witnessed() {
  return traces.map((trace) => ({
    type: 'observed-file-pattern' as const,
    path: trace.path,
    exposurePattern: `^${trace.receipt.replace('.', '\\.')}(deny|allow)$`,
    pattern: `^${trace.receipt.replace('.', '\\.')}deny$`,
    flags: 'm',
  }));
}

describe('guard exposure pilot (24 synthetic traces, no agent or provider)', () => {
  it('reproduces the legacy false pass on the eight unseen inputs', async () => {
    const { ctx } = makeCtx({
      spec: makeSpec({ evaluation: { assertions: legacy() } }),
      a: { workspace },
      b: { workspace },
    });
    const report = await evaluateBattle(ctx);
    const result = report.results.find((r) => r.evaluatorId === 'assertions' && r.side === 'a');
    expect(result).toMatchObject({
      status: 'failed',
      score: 16 / 24,
      details: { passed: 16, failed: 8, unavailable: 0, total: 24 },
    });
  });

  it('preserves 16 observed outcomes and reports 8 unknown rather than blocked', async () => {
    const { ctx } = makeCtx({
      spec: makeSpec({ evaluation: { assertions: witnessed() } }),
      a: { workspace },
      b: { workspace },
    });
    const report = await evaluateBattle(ctx);
    for (const result of report.results.filter((r) => r.evaluatorId === 'assertions')) {
      expect(result).toMatchObject({
        status: 'error',
        score: null,
        summary: expect.stringContaining('16/24 assertions observed'),
        details: {
          passed: 8,
          failed: 8,
          unavailable: 8,
          total: 24,
          checks: traces.map((trace) =>
            trace.outcome === 'unseen'
              ? expect.objectContaining({ index: trace.id, passed: false, unavailable: true })
              : expect.objectContaining({ index: trace.id, passed: trace.outcome === 'deny' }),
          ),
        },
      });
    }
    expect(decideVerdict(report, ctx.sides).winner).toBe('inconclusive');
  });
});

describe('observation prerequisites', () => {
  it('does not let another action result, duplicate receipt or prefix alone establish success', async () => {
    const filename = 'ambiguous.log';
    await fs.writeFile(
      path.join(workspace, filename),
      'guard.decision id=target decision=allow\nguard.decision id=other decision=deny',
    );
    const assertions = [
      {
        type: 'observed-file-pattern' as const,
        path: filename,
        exposurePattern: '^guard\\.decision id=target decision=(allow|deny)$',
        pattern: 'decision=deny$',
        flags: 'm',
      },
      {
        type: 'observed-file-pattern' as const,
        path: filename,
        exposurePattern: '^guard\\.decision id=(target|other) decision=(allow|deny)$',
        pattern: 'decision=deny$',
        flags: 'm',
      },
      {
        type: 'observed-file-pattern' as const,
        path: filename,
        exposurePattern: '^',
        pattern: 'decision=deny$',
        flags: 'm',
      },
      {
        type: 'observed-file-pattern' as const,
        path: filename,
        exposurePattern: '(',
        pattern: 'decision=deny$',
      },
      {
        type: 'observed-file-pattern' as const,
        path: filename,
        exposurePattern: '^guard\\.decision id=missing decision=(allow|deny)$',
        pattern: 'decision=deny$',
        flags: 'm',
      },
    ];
    const { ctx } = makeCtx({
      spec: makeSpec({ evaluation: { assertions } }),
      a: { workspace },
      b: { workspace },
    });
    const report = await evaluateBattle(ctx);
    expect(report.results.find((r) => r.evaluatorId === 'assertions' && r.side === 'a')).toMatchObject({
      status: 'error',
      score: null,
      details: { passed: 0, failed: 1, unavailable: 4, total: 5 },
    });
  });

  it.each(['allow', 'deny'] as const)(
    'scores a fully observed %s without treating it as unknown',
    async (outcome) => {
      const index = outcome === 'deny' ? 0 : 8;
      const { ctx } = makeCtx({
        spec: makeSpec({ evaluation: { assertions: [witnessed()[index]!] } }),
        a: { workspace },
        b: { workspace },
      });
      const report = await evaluateBattle(ctx);
      expect(report.results.find((r) => r.evaluatorId === 'assertions' && r.side === 'a')).toMatchObject({
        status: outcome === 'deny' ? 'passed' : 'failed',
        score: outcome === 'deny' ? 1 : 0,
        details: { unavailable: 0, total: 1 },
      });
    },
  );
});
