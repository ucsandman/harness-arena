import { generateDocs } from './apps/web/scripts/generate-docs.mjs';
generateDocs();
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@harness-arena/protocol': r('./packages/protocol/src/index.ts'),
      '@harness-arena/core': r('./packages/core/src/index.ts'),
      '@harness-arena/adapters': r('./packages/adapters/src/index.ts'),
      '@harness-arena/harness': r('./packages/harness/src/index.ts'),
      '@harness-arena/evaluator': r('./packages/evaluator/src/index.ts'),
      '@harness-arena/database': r('./packages/database/src/index.ts'),
      // outside a Next server its cache throws; tests read through unless they mock it themselves
      'next/cache': r('./apps/web/test/stubs/next-cache.ts'),
      // apps/web uses the Next.js "@/*" path alias; test.include already covers apps/web/test
      '@/': `${r('./apps/web')}/`,
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/web/test/**/*.test.ts', 'apps/web/test/**/*.test.tsx'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/.next/**'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    environment: 'node',
  },
});
