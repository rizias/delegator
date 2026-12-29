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

function toCompareRow(e: Envelope): RunCompareRow {
  const tokens = e.usage.tokens;
  const ver = e.verification;
  const row: RunCompareRow = {
    runId: e.runId,
    status: e.status,
    workerId: e.workerId,
    runtime: e.runtime,
    build: ver.build.status,
    test: ver.test.status,
    lint: ver.lint.status,
    filesTouched: e.changes.filesTouched.length,
    diffStat: e.changes.diffStat,
    applied: e.changes.applied,
    errorCount: e.errors.length,
  };
  if (e.model) row.model = e.model;
  if (e.usage.wallClockMs !== undefined) row.wallClockMs = e.usage.wallClockMs;
  if (tokens?.total !== undefined) row.tokensTotal = tokens.total;
  if (tokens?.reasoning !== undefined) row.tokensReasoning = tokens.reasoning;
  if (e.changes.patchSha256) row.patchSha256 = e.changes.patchSha256;
  return row;
}

export function buildComparison(envelopes: Envelope[]): ComparisonView {
  const rows: RunCompareRow[] = envelopes.map(toCompareRow);
  const completedRunIds = rows.filter((r) => r.status === 'completed').map((r) => r.runId);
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
