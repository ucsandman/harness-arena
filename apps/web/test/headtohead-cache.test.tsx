import './setup-env';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { upsertBattleFromRecord } from '@harness-arena/database';
import { freshBattleId, makeUser, ratableRecord, testDb } from './helpers';

/**
 * A crawler walking the filter links of one matchup must not reach the database once per link, and a
 * battle that stops being public must leave the page at once. next/cache is replaced by a small store
 * that behaves like it: JSON in, JSON out, cleared by tag.
 */
const cache = vi.hoisted(() => ({ entries: new Map<string, string>(), loads: 0 }));

vi.mock('next/cache', () => ({
  unstable_cache:
    (fn: (...args: unknown[]) => Promise<unknown>, keyParts: string[]) =>
    async (...args: unknown[]) => {
      const key = JSON.stringify([keyParts, args]);
      const hit = cache.entries.get(key);
      if (hit !== undefined) return JSON.parse(hit);
      cache.loads += 1;
      const value = await fn(...args);
      cache.entries.set(key, JSON.stringify(value));
      return value;
    },
  revalidateTag: () => cache.entries.clear(),
  revalidatePath: () => undefined,
}));

const { default: HeadToHeadPage } = await import('../app/harnesses/[slug]/vs/[other]/page');
const { clearHeadToHead } = await import('../lib/head-to-head');
const { setBattleVisibility } = await import('@harness-arena/database');

const SUBJECT = 'ucsandman--agnostic-ai';
const OPPONENT = 'vanilla';
let battleId: string;
let ownerId: string;

async function render(searchParams: Record<string, string> = {}): Promise<string> {
  return renderToStaticMarkup(
    await HeadToHeadPage({
      params: Promise.resolve({ slug: SUBJECT, other: OPPONENT }),
      searchParams: Promise.resolve(searchParams),
    }),
  );
}

beforeAll(async () => {
  const dbh = await testDb();
  const user = await makeUser('h2h-cache-owner', 9802);
  ownerId = user.id;
  battleId = freshBattleId();
  const record = ratableRecord({ id: battleId, demo: false });
  await upsertBattleFromRecord(dbh, { record, ownerUserId: user.id, visibility: 'public' });
});

beforeEach(() => {
  cache.entries.clear();
  cache.loads = 0;
});

describe('head-to-head page cache', () => {
  it('answers every filter from one read of the database', async () => {
    const first = await render();
    expect(first).toContain(`/battles/${battleId}`);
    expect(await render()).toBe(first);

    for (const category of ['debugging', 'frontend', 'refactoring']) {
      for (const pool of ['community', 'verified']) await render({ category, pool, since: '2026-01-01' });
    }
    expect(await render({ pool: 'verified' })).toContain('have not met under the current filters');
    expect(cache.loads).toBe(1);
  });

  it('marks the filter links as not worth following', async () => {
    const html = await render();
    expect(html).toMatch(/<a[^>]*rel="nofollow"[^>]*category=debugging/);
  });

  it('drops a battle as soon as it is no longer public', async () => {
    const dbh = await testDb();
    expect(await render()).toContain(`/battles/${battleId}`);
    await setBattleVisibility(dbh, battleId, ownerId, 'private');
    clearHeadToHead();
    expect(await render()).not.toContain(`/battles/${battleId}`);
  });
});
