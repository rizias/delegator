import type { Envelope } from './types.js';

export interface RunCompareRow {
  runId: string;
  status: string;
  workerId: string;
  model?: string;
  runtime: string;
  build: string;
  test: string;
  lint: string;
  filesTouched: number;
  diffStat: string;
  wallClockMs?: number;
  tokensTotal?: number;
  tokensReasoning?: number;
  applied: boolean;
  patchSha256?: string;
  errorCount: number;
}

export interface ComparisonView {
  rows: RunCompareRow[];
  completedRunIds: string[];
  identicalPatchGroups: string[][];
  fastestRunId?: string;
  fewestTokensRunId?: string;
}

export function buildComparison(envelopes: Envelope[]): ComparisonView {
  const rows: RunCompareRow[] = envelopes.map((e) => ({
    runId: e.runId,
    status: e.status,
    workerId: e.workerId,
    ...(e.model ? { model: e.model } : {}),
    runtime: e.runtime,
    build: e.verification?.build?.status ?? 'skipped',
    test: e.verification?.test?.status ?? 'skipped',
    lint: e.verification?.lint?.status ?? 'skipped',
    filesTouched: e.changes.filesTouched.length,
    diffStat: e.changes.diffStat,
    ...(e.usage?.wallClockMs !== undefined ? { wallClockMs: e.usage.wallClockMs } : {}),
    ...(e.usage?.tokens?.total !== undefined ? { tokensTotal: e.usage.tokens.total } : {}),
    ...(e.usage?.tokens?.reasoning !== undefined ? { tokensReasoning: e.usage.tokens.reasoning } : {}),
    applied: e.changes.applied,
    ...(e.changes.patchSha256 ? { patchSha256: e.changes.patchSha256 } : {}),
    errorCount: e.errors.length,
  }));

  const completedRunIds = rows.filter((r) => r.status === 'completed').map((r) => r.runId);

  // Missing hashes cannot establish identical patches and must not be grouped as converged work.
  const byHash = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.patchSha256) continue;
    const g = byHash.get(r.patchSha256) ?? [];
    g.push(r.runId);
    byHash.set(r.patchSha256, g);
  }
  const identicalPatchGroups = [...byHash.values()].filter((g) => g.length > 1);

  const withTime = rows.filter((r) => r.wallClockMs !== undefined);
  const fastestRunId = withTime.length
    ? withTime.reduce((a, b) => (a.wallClockMs! <= b.wallClockMs! ? a : b)).runId
    : undefined;
  const withTokens = rows.filter((r) => r.tokensTotal !== undefined);
  const fewestTokensRunId = withTokens.length
    ? withTokens.reduce((a, b) => (a.tokensTotal! <= b.tokensTotal! ? a : b)).runId
    : undefined;

  return {
    rows,
    completedRunIds,
    identicalPatchGroups,
    ...(fastestRunId ? { fastestRunId } : {}),
    ...(fewestTokensRunId ? { fewestTokensRunId } : {}),
  };
}
