import { revalidateTag, unstable_cache } from 'next/cache';
import {
  getHarnessBySlug,
  getHarnessProfile,
  getPairHistory,
  listBenchmarks,
  type PairHistory,
} from '@harness-arena/database';
import { db } from './db';

/**
 * What the head-to-head page shows, kept between requests.
 *
 * Five rows of filters make thousands of links out of one matchup, and a crawler following them one
 * every minute or two kept the database awake around the clock. So the pair is stored once, whole, and
 * every filter is answered from that copy. `db()` is only called inside the stored function: opening
 * the handle runs the migrations, which would wake the database on every cold start.
 */
export interface HeadToHeadData {
  history: PairHistory;
  subjectSourceUrl: string | null;
  opponentSourceUrl: string | null;
  agents: string[];
  benchmarkSlugs: string[];
}

const TAG = 'head-to-head';

/** Every write in this app clears the copy at once; this only bounds changes made outside it. */
const MAX_AGE_SECONDS = 6 * 60 * 60;

async function load(slug: string, other: string): Promise<HeadToHeadData | null> {
  const dbh = await db();
  const history = await getPairHistory(dbh, slug, other);
  if (!history) return null;

  const [subject, opponent, profile, benchmarks] = await Promise.all([
    getHarnessBySlug(dbh, slug),
    getHarnessBySlug(dbh, other),
    getHarnessProfile(dbh, slug),
    listBenchmarks(dbh, { limit: 20 }),
  ]);
  return {
    history,
    subjectSourceUrl: subject?.sourceUrl ?? null,
    opponentSourceUrl: opponent?.sourceUrl ?? null,
    agents: [...new Set((profile?.ratings ?? []).map((rating) => rating.agentId))].sort(),
    benchmarkSlugs: benchmarks.map((pack) => pack.slug),
  };
}

export const getHeadToHeadData = unstable_cache(load, ['head-to-head-v1'], {
  tags: [TAG],
  revalidate: MAX_AGE_SECONDS,
});

/**
 * Drop every stored matchup. Call it after any write that can change one, and above all after a battle
 * stops being public: its title must not outlive that.
 */
export function clearHeadToHead(): void {
  revalidateTag(TAG, { expire: 0 });
}
