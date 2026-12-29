import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import { processFiles } from './tests/process-allowlist.mjs';

const optimizer = { ssr: { enabled: true, include: ['yaml', 'zod', 'commander'] } };

const integrationTests = [
  'tests/api-oneshot.test.ts',
  'tests/cli-memory-integration.test.ts',
  'tests/cli-surface.test.ts',
  'tests/codex-runtime.test.ts',
  'tests/continue-cli.test.ts',
  'tests/continue-retention.test.ts',
  'tests/continue-usage.test.ts',
  'tests/continue.test.ts',
  'tests/council-fail-closed.test.ts',
  'tests/council-run.test.ts',
  'tests/delta-coalescing.test.ts',
  'tests/dirty-review.test.ts',
  'tests/disabled.test.ts',
  'tests/fallback.test.ts',
  'tests/frozen-judge-e2e.test.ts',
  'tests/isolation.test.ts',
  'tests/journal-resilience.test.ts',
  'tests/model-concurrency.test.ts',
  'tests/reap-worktrees.test.ts',
  'tests/retry.test.ts',
  'tests/run-commands-integration.test.ts',
  'tests/runner-lifecycle-integration.test.ts',
  'tests/runtime-factory.test.ts',
  'tests/session-capture.test.ts',
  'tests/skill-updater.test.ts',
  'tests/spawn-record.test.ts',
  'tests/trace-fidelity.test.ts',
  'tests/turn-done.test.ts',
  'tests/worktree-deps-integration.test.ts',
  'tests/worktree-gc-deps.test.ts',
  'tests/zero-code-runtime.test.ts',
];

const parallelProjects = process.env.DELEGATOR_REQUIRE_PERMISSION === '1';
const processors = availableParallelism();
const integrationWorkers = Math.ceil(processors * 0.5);
const unitWorkers = Math.max(1, processors - integrationWorkers);
const execArgv = process.execArgv.filter((arg) => arg === '--permission' || arg.startsWith('--allow-'));

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      enabled: false,
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.d.ts'],
      reporter: ['text', 'html', 'json-summary'],
      reportsDirectory: './coverage',
      clean: true,
      thresholds: {
        lines: 88,
        statements: 86,
        functions: 92,
        branches: 77,
      },
    },
    projects: [
      {
        test: {
          name: 'unit',
          maxWorkers: parallelProjects ? unitWorkers : undefined,
          pool: 'threads',
          execArgv,
          deps: { optimizer },
          isolate: true,
          env: { DELEGATOR_TEST_PROJECT: 'unit', DELEGATOR_FORBID_SUBPROCESS: '1' },
          include: ['tests/**/*.test.ts'],
          exclude: [...integrationTests, ...processFiles, '**/node_modules/**', '**/.git/**'],
          environment: 'node',
          setupFiles: ['./tests/setup.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          maxWorkers: parallelProjects ? integrationWorkers : undefined,
          pool: 'threads',
          execArgv,
          deps: { optimizer },
          isolate: true,
          env: { DELEGATOR_TEST_PROJECT: 'integration', DELEGATOR_FORBID_SUBPROCESS: '1' },
          include: integrationTests,
          environment: 'node',
          setupFiles: ['./tests/setup.ts'],
        },
      },
      {
        test: {
          name: 'process',
          pool: 'forks',
          include: processFiles,
          fileParallelism: false,
          testTimeout: 120_000,
          environment: 'node',
          setupFiles: ['./tests/setup.ts'],
        },
      },
    ],
  },
});
