import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { SAMPLE_RECORD } from '../lib/sample-battle';
import { buildRecord } from '../../../packages/database/test/helpers';
import { makeReport, testsResult } from '../../../packages/evaluator/test/helpers';

const state = vi.hoisted(() => ({ record: null as unknown }));
vi.mock('@/lib/db', () => ({ db: async () => null }));
vi.mock('@harness-arena/database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBattleForViewer: async () => ({ battle: { visibility: 'public', record: state.record } }),
}));
vi.mock('next/og', () => ({
  ImageResponse: class {
    constructor(public element: ReactElement) {}
  },
}));

import BattleOpengraphImage from '../app/battles/[id]/opengraph-image';

async function card() {
  const response = await BattleOpengraphImage({ params: Promise.resolve({ id: 'test' }) });
  return renderToStaticMarkup((response as unknown as { element: ReactElement }).element);
}

describe('battle Open Graph card correctness', () => {
  it('shows passed and failed correctness instead of counting completion as a gate', async () => {
    const base = buildRecord({ winner: 'a' });
    state.record = {
      ...base,
      evaluation: makeReport([
        testsResult('a', { passed: 4, failed: 0, total: 4, regressions: 0, exitCode: 0 }, 'passed'),
        testsResult('b', { passed: 2, failed: 2, total: 4, regressions: 0, exitCode: 1 }, 'failed'),
      ]),
    };
    const html = await card();
    expect(html).toContain('Correctness');
    expect(html).toContain('Passed');
    expect(html).toContain('Failed');
    expect(html).not.toMatch(/\d+\/\d+ gates/);
  });

  it('shows n/a when the evaluation does not provide correctness evidence', async () => {
    state.record = { ...SAMPLE_RECORD, evaluation: null };
    const html = await card();
    expect(html.match(/>Correctness<\/div><div[^>]*>n\/a</g)).toHaveLength(2);
  });
});
