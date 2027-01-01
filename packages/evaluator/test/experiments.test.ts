import { describe, expect, it } from 'vitest';
import { battleRecordSchema, emptyMetrics } from '@harness-arena/protocol';
import type { BattleRecord, EvaluatorResult, Side } from '@harness-arena/protocol';
import { computeExperimentSummary, correctnessOf } from '../src/experiments.js';
import { classifyBattleEvidence } from '../src/experiment-evidence.js';
import { compareMetrics } from '../src/compare.js';
import { decideVerdict } from '../src/verdict.js';
import { assertionsResult, buildResult, makeReport, makeSpec, testsResult } from './helpers.js';

// Protocol-only fixture: no database, provider, subprocess, clock or network dependency.
function buildRecord(
  options: {
    winner?: 'a' | 'b' | 'tie';
    category?: string;
    tokensA?: number;
    tokensB?: number;
    breakdown?: Array<{ factor: string; result: 'a' | 'b' | 'tie' | 'n/a' }>;
  } = {},
): BattleRecord {
  const run = (side: Side) => ({
    id: `run_0000000000000000${side}`,
    side,
    label: side,
    status: 'completed',
    agent: { id: 'fake', version: null, model: null, capabilities: {} },
    harness: {
      name: 'vanilla',
      source: 'vanilla',
      kind: 'vanilla',
      commit: null,
      manifest: null,
      appliedFiles: [],
      executedCommands: [],
    },
    startedAt: null,
    completedAt: null,
    durationMs: null,
    exitCode: 0,
    metrics: {
      ...emptyMetrics(),
      tokens_total: {
        value: (side === 'a' ? options.tokensA : options.tokensB) ?? 100,
        status: 'observed',
        source: 'fixture',
      },
    },
    artifacts: {},
    error: null,
    eventCount: 0,
    invocation: null,
  });
  return battleRecordSchema.parse({
    id: 'btl_0000000000000000',
    protocolVersion: 1,
    arenaVersion: 'fixture',
    status: 'completed',
    spec: makeSpec({ category: options.category }),
    task: { title: 'Fixture', prompt: 'Fixture', source: { kind: 'prompt' } },
    repository: { source: 'empty', kind: 'empty', commit: null, ref: null, dirty: false },
    environment: {
      os: { platform: 'linux', release: 'fixture', arch: 'x64' },
      node: 'fixture',
      git: null,
      arenaVersion: 'fixture',
      ci: false,
      cpuCount: 0,
      memoryGb: 0,
      agents: {},
      recordedAt: '2026-01-01T00:00:00.000Z',
    },
    runs: { a: run('a'), b: run('b') },
    evaluation: null,
    verdict: {
      winner: options.winner ?? 'tie',
      confidence: 0.5,
      method: 'deterministic',
      reasons: [],
      decisiveFactors: [],
      caveats: [],
      judge: null,
      breakdown: (options.breakdown ?? []).map((row) => ({ ...row, detail: 'fixture' })),
    },
    verification: { kind: 'local', eligible: false, sandbox: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    completedAt: null,
    error: null,
  });
}

const pass = (side: Side, total = 4) =>
  testsResult(side, { passed: total, failed: 0, total, regressions: 0, exitCode: 0 }, 'passed');
const fail = (side: Side) =>
  testsResult(side, { passed: 2, failed: 2, total: 4, regressions: 0, exitCode: 1 }, 'failed');

function record(results: EvaluatorResult[], patch: Partial<BattleRecord> = {}): BattleRecord {
  const base = buildRecord({ winner: 'tie', category: 'debugging', tokensA: 100, tokensB: 200 });
  const evaluation = makeReport(results);
  return battleRecordSchema.parse({
    ...base,
    evaluation,
    verdict: decideVerdict(evaluation, base.runs),
    ...patch,
  });
}

function withDetails(result: EvaluatorResult, patch: Record<string, unknown>): EvaluatorResult {
  return { ...result, details: { ...(result.details as object), ...patch } };
}

function expectUnknown(battle: BattleRecord): void {
  expect(correctnessOf(battle, 'a')).toEqual({ ran: false, passed: false });
  expect(correctnessOf(battle, 'b')).toEqual({ ran: false, passed: false });
  for (const treatmentSide of ['a', 'b'] as const) {
    const summary = computeExperimentSummary([{ record: battle, treatmentSide }]);
    expect(summary.correctness.control).toMatchObject({ n: 0, successes: 0, rate: null });
    expect(summary.correctness.treatment).toMatchObject({ n: 0, successes: 0, rate: null });
    if (battle.verdict === null) {
      expect(summary.byCategory).toEqual([]);
      expect(summary.battles).toBe(0);
    } else {
      expect(summary.byCategory[0]?.correctness.control.n).toBe(0);
    }
    expect(summary.conclusions.join(' ')).not.toContain('equally correct');
    expect(summary.conclusions.join(' ')).not.toContain('without improving correctness');
  }
}

describe('experiment correctness evidence', () => {
  it('does not turn completion alone or an old completion tie into correctness', () => {
    expectUnknown(record([]));
    expectUnknown(
      record([], {
        evaluation: null,
        verdict: {
          ...buildRecord({ winner: 'tie' }).verdict!,
          breakdown: [{ factor: 'completion', result: 'tie', detail: 'both sides completed' }],
        },
      }),
    );
  });

  for (const side of ['a', 'b'] as const) {
    const other = side === 'a' ? 'b' : 'a';
    const unknowns: Array<[string, EvaluatorResult]> = [
      [
        'missing counts and exit',
        testsResult(side, { passed: null, failed: null, total: null, exitCode: null }, 'failed'),
      ],
      ['partial counts without exit', withDetails(fail(side), { exitCode: null })],
      ['timeout', withDetails(fail(side), { timedOut: true })],
      ['abort', withDetails(fail(side), { aborted: true })],
      ['spawn error', withDetails(fail(side), { spawnError: 'could not start' })],
      ['truncation', withDetails(pass(side), { truncated: true })],
      ['unavailable', withDetails(pass(side), { unavailable: true })],
      ['skipped', { ...pass(side), status: 'skipped' }],
      ['error', { ...pass(side), status: 'error' }],
    ];
    for (const [name, unavailable] of unknowns) {
      it(`excludes side ${side} ${name} from passing rates in either treatment order`, () => {
        expectUnknown(record([pass(other), unavailable]));
      });
    }

    it(`does not treat unequal coverage on side ${side} as comparable correctness`, () => {
      const battle = record([pass(side, 9), pass(other)]);
      expectUnknown(battle);
      expect(computeExperimentSummary([{ record: battle, treatmentSide: side }]).wins).toEqual({
        control: 0,
        treatment: 0,
        ties: 0,
        inconclusive: 1,
      });
    });

    it(`rejects side ${side}'s equal totals with skipped coverage`, () => {
      expectUnknown(record([withDetails(pass(side, 3), { total: 4, skipped: 1 }), pass(other)]));
    });

    it(`rejects missing, incomplete or incompatible side ${side} check receipts`, () => {
      for (const results of [
        [buildResult(other, 1, 1)],
        [buildResult(other, 1, 1), withDetails(buildResult(side, 1, 2), { checks: [] })],
        [
          buildResult(other, 1, 1),
          withDetails(buildResult(side, 1, 1), {
            checks: [{ kind: 'lint', command: 'different', ok: true, exitCode: 0 }],
          }),
        ],
        [
          assertionsResult(other, 1, 1),
          withDetails(assertionsResult(side, 1, 1), {
            checks: [{ index: 0, label: 'different', passed: true }],
          }),
        ],
      ])
        expectUnknown(record(results));
    });

    it(`preserves a completed failure as a decisive winner against side ${side}`, () => {
      const battle = record([pass(other), fail(side)]);
      expect(correctnessOf(battle, other)).toEqual({ ran: true, passed: true });
      expect(correctnessOf(battle, side)).toEqual({ ran: true, passed: false });
      expect(computeExperimentSummary([{ record: battle, treatmentSide: other }]).wins).toEqual({
        control: 0,
        treatment: 1,
        ties: 0,
        inconclusive: 0,
      });
    });
  }

  it('rejects factor-level errors alongside complete receipts', () => {
    const results = [pass('a'), pass('b')];
    expectUnknown(record([...results, { ...pass('a'), side: null, status: 'error' }]));
  });

  it('rejects configured checks without receipts even alongside passing tests', () => {
    const battle = record([pass('a'), pass('b')]);
    battle.spec.evaluation.build = ['check 0'];
    expectUnknown(battle);
  });

  it('rejects receipts that agree with each other but not the configured plan', () => {
    const battle = record([buildResult('a', 1, 1), buildResult('b', 1, 1)]);
    battle.spec.evaluation.build = ['different command'];
    expectUnknown(battle);
    const assertions = record([assertionsResult('a', 1, 1), assertionsResult('b', 1, 1)]);
    assertions.spec.evaluation.assertions = [
      { type: 'file-exists', path: 'one' },
      { type: 'file-exists', path: 'two' },
    ];
    expectUnknown(assertions);
  });

  it('keeps genuine passing ties and all-failing ties distinct', () => {
    const clean = record([pass('a'), pass('b')]);
    for (const side of ['a', 'b'] as const)
      expect(correctnessOf(clean, side)).toEqual({ ran: true, passed: true });
    for (const results of [
      [fail('a'), fail('b')],
      [assertionsResult('a', 1, 2), assertionsResult('b', 1, 2)],
      [buildResult('a', 0, 1), buildResult('b', 0, 1)],
    ]) {
      const battle = record(results);
      for (const side of ['a', 'b'] as const)
        expect(correctnessOf(battle, side)).toEqual({ ran: true, passed: false });
      const summary = computeExperimentSummary([{ record: battle, treatmentSide: 'a' }]);
      expect(summary.correctness.control).toMatchObject({ n: 1, successes: 0, rate: 0 });
      expect(summary.correctness.treatment).toMatchObject({ n: 1, successes: 0, rate: 0 });
      expect(summary.conclusions.join(' ')).toContain('both failing 1');
    }
  });

  it('does not resurrect an unsupported historical efficiency win', () => {
    const battle = record([pass('a'), withDetails(pass('b'), { timedOut: true })]);
    battle.verdict = { ...battle.verdict!, winner: 'a', decisiveFactors: ['efficiency'] };
    const summary = computeExperimentSummary([{ record: battle, treatmentSide: 'a' }]);
    expect(summary.wins).toEqual({ control: 0, treatment: 0, ties: 0, inconclusive: 1 });
  });

  it('uses paired evidence in mixed experiments and keeps completed descriptive metrics', () => {
    const clean = record([pass('a'), pass('b')]);
    const failed = record([fail('a'), fail('b')]);
    const unavailable = record([pass('a'), withDetails(pass('b'), { timedOut: true })]);
    const unequal = record([pass('a', 9), pass('b')]);
    const summary = computeExperimentSummary(
      [clean, failed, unavailable, unequal].map((battle) => ({
        record: battle,
        treatmentSide: 'a' as const,
      })),
    );
    expect(summary.wins).toEqual({ control: 0, treatment: 0, ties: 2, inconclusive: 2 });
    expect(summary.correctness.control).toMatchObject({ n: 2, successes: 1, rate: 0.5 });
    expect(summary.correctness.treatment).toMatchObject({ n: 2, successes: 1, rate: 0.5 });
    expect(summary.byCategory[0]?.correctness.control.n).toBe(2);
    expect(summary.comparable).toBe(4);
    expect(summary.tokens.n).toBe(4);
    expect(summary.conclusions.join(' ')).not.toContain('without improving correctness');
  });

  it('retains explicit legacy decisive test/build rows but never legacy ties', () => {
    for (const factor of ['tests', 'build'] as const) {
      const battle = buildRecord({ winner: 'a', breakdown: [{ factor, result: 'a' }] });
      expect(correctnessOf(battle, 'a')).toEqual({ ran: true, passed: true });
      expect(correctnessOf(battle, 'b')).toEqual({ ran: true, passed: false });
      battle.spec.evaluation.build = ['configured without receipts'];
      expectUnknown(battle);
    }
  });

  it('requires completed runs, completed battle and a conclusive verdict for a genuine tie', () => {
    for (const patch of [
      { verdict: null },
      { verdict: { ...record([pass('a'), pass('b')]).verdict!, winner: 'inconclusive' as const } },
      { status: 'running' as const },
    ])
      expectUnknown(record([pass('a'), pass('b')], patch));
    for (const side of ['a', 'b'] as const) {
      const battle = record([pass('a'), pass('b')]);
      battle.runs[side].status = 'timed_out';
      expectUnknown(battle);
    }
  });

  it('requires complete test counts, explicit matching skipped coverage and matching commands', () => {
    for (const [a, b] of [
      [withDetails(pass('a', 1), { total: 4 }), withDetails(pass('b', 1), { total: 4 })],
      [
        withDetails(pass('a', 3), { total: 4, skipped: 1 }),
        withDetails(pass('b', 3), { total: 4, skipped: 0 }),
      ],
      [withDetails(pass('a'), { command: 'test one' }), withDetails(pass('b'), { command: 'test two' })],
    ])
      expectUnknown(record([a!, b!]));
  });

  it('matches same-length assertion receipts to the configured labels and types', () => {
    const battle = record([assertionsResult('a', 1, 1), assertionsResult('b', 1, 1)]);
    battle.spec.evaluation.assertions = [{ type: 'file-exists', path: 'expected' }];
    expectUnknown(battle);
    for (const side of ['a', 'b'] as const) {
      const receipt = battle.evaluation!.results.find((result) => result.side === side)!;
      receipt.details = {
        passed: 1,
        failed: 0,
        total: 1,
        checks: [{ index: 0, type: 'file-missing', label: 'expected exists', passed: true }],
      };
    }
    expectUnknown(battle);
  });

  it('preserves a genuine efficiency win with equal complete passing evidence', () => {
    const battle = record([pass('a'), pass('b')]);
    battle.evaluation!.comparisons = compareMetrics(battle.runs.a.metrics, battle.runs.b.metrics);
    battle.verdict = decideVerdict(battle.evaluation!, battle.runs);
    expect(battle.verdict).toMatchObject({ winner: 'a', decisiveFactors: ['efficiency'] });
    expect(classifyBattleEvidence(battle).category).toBe('verified_win');
    for (const treatmentSide of ['a', 'b'] as const) {
      const summary = computeExperimentSummary([{ record: battle, treatmentSide }]);
      expect(summary.wins).toEqual({
        control: treatmentSide === 'b' ? 1 : 0,
        treatment: treatmentSide === 'a' ? 1 : 0,
        ties: 0,
        inconclusive: 0,
      });
      expect(summary.correctness.control.rate).toBe(1);
      expect(summary.correctness.treatment.rate).toBe(1);
    }
  });

  it('does not verify efficiency using a different correctness factor with the same winner', () => {
    const battle = record([pass('a'), fail('b')]);
    battle.verdict = { ...battle.verdict!, decisiveFactors: ['efficiency'] };
    expect(classifyBattleEvidence(battle).category).not.toBe('verified_win');
    expect(computeExperimentSummary([{ record: battle, treatmentSide: 'a' }]).wins.inconclusive).toBe(1);
  });

  it('does not reinterpret malformed raw test counts as an exit-code parser', () => {
    expectUnknown(
      record(
        (['a', 'b'] as const).map((side) =>
          withDetails(pass(side), {
            passed: '4',
            failed: '0',
            total: '4',
          }),
        ),
      ),
    );
  });

  it('rejects unsupported efficiency markers in old rows and incomplete runs', () => {
    const old = buildRecord({ winner: 'a', breakdown: [{ factor: 'efficiency', result: 'a' }] });
    const incomplete = record([pass('a'), pass('b')]);
    incomplete.runs.b.status = 'timed_out';
    incomplete.verdict = { ...incomplete.verdict!, winner: 'a', decisiveFactors: ['efficiency'] };
    for (const battle of [old, incomplete]) {
      expect(classifyBattleEvidence(battle).category).not.toBe('verified_win');
      expect(computeExperimentSummary([{ record: battle, treatmentSide: 'a' }]).wins).toEqual({
        control: 0,
        treatment: 0,
        ties: 0,
        inconclusive: 1,
      });
    }
  });
});
