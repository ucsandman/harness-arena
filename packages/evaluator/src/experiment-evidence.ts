import type { BattleRecord, Side } from '@harness-arena/protocol';
import { assertionsViewFor, buildChecksViewFor, testsViewFor } from './details.js';
import { decideVerdict } from './verdict.js';
import { describeAssertion } from './evaluators/assertions.js';

export function hasEfficiencyWin(record: BattleRecord): boolean {
  const verdict = record.verdict;
  return Boolean(
    verdict &&
    (verdict.decisiveFactors.includes('efficiency') ||
      verdict.breakdown.some(
        (row) => row.factor === 'efficiency' && (row.result === 'a' || row.result === 'b'),
      ) ||
      verdict.efficiency?.winner === 'a' ||
      verdict.efficiency?.winner === 'b'),
  );
}

type BattleEvidenceCategory =
  'verified_win' | 'genuine_tie' | 'both_failing' | 'unequal_coverage' | 'inconclusive';

type Correctness = { ran: boolean; passed: boolean };
interface BattleEvidenceClassification {
  category: BattleEvidenceCategory;
  correctness: Record<Side, Correctness>;
}

type Gate = { state: 'known' | 'unknown' | 'unequal'; a: boolean; b: boolean };
const unknownGate: Gate = { state: 'unknown', a: false, b: false };
const isCount = (value: number | null): value is number =>
  value !== null && Number.isInteger(value) && value >= 0;

/**
 * Classify receipts, not the word "tie" in a stored verdict. The protocol's tie includes equal
 * failures and absent/incompatible evidence; neither establishes that both sides passed.
 * Completion can verify a winner, but never supplies a correctness pass by itself.
 */
export function classifyBattleEvidence(record: BattleRecord): BattleEvidenceClassification {
  const unknown = (): BattleEvidenceClassification => ({
    category: 'inconclusive',
    correctness: { a: { ran: false, passed: false }, b: { ran: false, passed: false } },
  });
  const classification = unknown();
  if (record.status !== 'completed' || !record.verdict || record.verdict.winner === 'inconclusive')
    return classification;
  const completed = { a: record.runs.a.status === 'completed', b: record.runs.b.status === 'completed' };
  if (!completed.a || !completed.b) {
    if (
      !hasEfficiencyWin(record) &&
      completed.a !== completed.b &&
      record.verdict?.winner === (completed.a ? 'a' : 'b')
    ) {
      classification.category = 'verified_win';
    }
    return classification;
  }

  const plan = record.spec.evaluation;
  const buildPlan = (['build', 'lint', 'typecheck'] as const).flatMap((kind) =>
    (plan[kind] ?? []).map((command) => ({ kind, command })),
  );
  const configured = Boolean(plan.tests || plan.assertions.length || buildPlan.length);
  const report = record.evaluation;
  if (!report) {
    // Limited historical compatibility: old exports omitted receipts and plans. Preserve only an
    // unambiguous, explicit tests/build side result. Ignore tie/n/a rows, which prove no passes.
    // A legacy row is not independently verified and cannot supply a new "verified win" claim.
    const verdict = record.verdict;
    if (
      !configured &&
      verdict &&
      (verdict.winner === 'a' || verdict.winner === 'b') &&
      !hasEfficiencyWin(record)
    ) {
      const sides = new Set(
        verdict.breakdown
          .filter(
            (row) =>
              (row.factor === 'tests' || row.factor === 'build') &&
              (row.result === 'a' || row.result === 'b'),
          )
          .map((row) => row.result),
      );
      if (sides.size === 1) {
        for (const side of ['a', 'b'] as const)
          classification.correctness[side] = { ran: true, passed: sides.has(side) };
      }
    }
    return classification;
  }

  const gates = new Map<string, Gate>();
  for (const [id, factor, requested] of [
    ['repo-tests', 'tests', Boolean(plan.tests)],
    ['assertions', 'assertions', plan.assertions.length > 0],
    ['build-checks', 'build', buildPlan.length > 0],
  ] as const) {
    const results = report.results.filter((result) => result.evaluatorId === id);
    if (!requested && results.length === 0) continue;
    gates.set(factor, unknownGate);
    if (
      report.unavailable.some((entry) => entry.evaluatorId === id) ||
      results.length !== 2 ||
      results.some(
        (result) =>
          result.kind !== 'deterministic' || (result.status !== 'passed' && result.status !== 'failed'),
      ) ||
      results.filter((result) => result.side === 'a').length !== 1 ||
      results.filter((result) => result.side === 'b').length !== 1
    )
      continue;

    if (factor === 'tests') {
      const a = testsViewFor(results, 'a');
      const b = testsViewFor(results, 'b');
      if (!a || !b || a.unavailable || b.unavailable || a.exitCode === null || b.exitCode === null) continue;
      const receipts = results.map(
        (result) =>
          result.details as
            | {
                command?: unknown;
                skipped?: number | null;
                passed?: number | null;
                failed?: number | null;
                total?: number | null;
              }
            | undefined,
      );
      const commandMatches =
        receipts[0]?.command === receipts[1]?.command &&
        receipts.every((details) => !plan.tests || details?.command === plan.tests.command);
      if (!commandMatches) continue;
      const counts = results.map((result, index) => {
        const view = result.side === 'a' ? a : b;
        const skipped = receipts[index]?.skipped ?? 0;
        return (
          isCount(view.passed) &&
          isCount(view.failed) &&
          isCount(view.total) &&
          isCount(skipped) &&
          view.passed + view.failed + skipped === view.total &&
          (view.status === 'failed' || view.total > 0)
        );
      });
      const noCounts = receipts.every((details) =>
        (['passed', 'failed', 'total'] as const).every(
          (key) => details?.[key] === null || details?.[key] === undefined,
        ),
      );
      if (
        (!counts.every(Boolean) && !noCounts) ||
        [a, b].some(
          (view) =>
            (view.status === 'passed') !==
            (view.exitCode === 0 && (view.failed === null || view.failed === 0)),
        )
      )
        continue;
      const passed = (view: typeof a) =>
        view.status === 'passed' && (view.regressions === null || view.regressions === 0);
      // A completed failure remains decisive even with unequal counts. Two passing suites with
      // unequal totals or skipped coverage have not established comparable correctness.
      const unequal =
        a.status === 'passed' &&
        b.status === 'passed' &&
        !noCounts &&
        (a.total !== b.total || a.passed !== b.passed || a.passed === 0 || b.passed === 0);
      gates.set(factor, { state: unequal ? 'unequal' : 'known', a: passed(a), b: passed(b) });
    } else if (factor === 'assertions') {
      const a = assertionsViewFor(results, 'a');
      const b = assertionsViewFor(results, 'b');
      if (
        !a?.complete ||
        !b?.complete ||
        a.total === 0 ||
        a.total !== b.total ||
        (requested &&
          (a.total !== plan.assertions.length ||
            !results.every((result) => {
              const raw = result.details as { checks?: Array<{ type?: unknown }> } | undefined;
              const view = result.side === 'a' ? a : b;
              return view.checks.every((check) => {
                const assertion = plan.assertions[check.index];
                const type = raw?.checks?.[check.index]?.type;
                return (
                  assertion &&
                  check.label === describeAssertion(assertion) &&
                  (type === undefined || type === assertion.type)
                );
              });
            }))) ||
        !a.checks.every((check) =>
          b.checks.some((other) => other.index === check.index && other.label === check.label),
        )
      )
        continue;
      gates.set(factor, { state: 'known', a: a.failed === 0, b: b.failed === 0 });
    } else {
      const a = buildChecksViewFor(results, 'a');
      const b = buildChecksViewFor(results, 'b');
      if (
        !a?.complete ||
        !b?.complete ||
        a.total === 0 ||
        a.total !== b.total ||
        !a.checks.every(
          (check, index) =>
            check.kind === b.checks[index]?.kind && check.command === b.checks[index]?.command,
        ) ||
        (requested &&
          (a.total !== buildPlan.length ||
            !a.checks.every(
              (check, index) =>
                check.kind === buildPlan[index]?.kind && check.command === buildPlan[index]?.command,
            )))
      )
        continue;
      gates.set(factor, { state: 'known', a: a.ok === a.total, b: b.ok === b.total });
    }
  }

  const values = [...gates.values()];
  const known = values.length > 0 && values.every((gate) => gate.state === 'known');
  if (known) {
    for (const side of ['a', 'b'] as const)
      classification.correctness[side] = {
        ran: true,
        passed: values.every((gate) => gate[side]),
      };
  }
  const recomputed = decideVerdict(report, record.runs, { efficiency: plan.efficiency });
  const verified =
    (recomputed.winner === 'a' || recomputed.winner === 'b') &&
    (!hasEfficiencyWin(record) || recomputed.decisiveFactors.includes('efficiency')) &&
    recomputed.winner === record.verdict?.winner &&
    recomputed.decisiveFactors.every((factor) =>
      factor === 'efficiency'
        ? known && classification.correctness.a.passed && classification.correctness.b.passed
        : gates.get(factor === 'regressions' ? 'tests' : factor)?.state === 'known',
    );
  if (verified) classification.category = 'verified_win';
  else if (values.some((gate) => gate.state === 'unequal')) classification.category = 'unequal_coverage';
  else if (known && classification.correctness.a.passed && classification.correctness.b.passed)
    classification.category = 'genuine_tie';
  else if (known && !classification.correctness.a.passed && !classification.correctness.b.passed)
    classification.category = 'both_failing';
  return classification;
}
