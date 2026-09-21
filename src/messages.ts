import type { WorkerEvent } from './types.js';

export function workerMessages(events: WorkerEvent[]): string[] {
  return events
    .filter((ev) => ev.stream === 'stdout' && !ev.synthetic && ev.kind !== 'noise' && ev.kind !== 'error')
    .map((ev) => ev.text)
    .filter((text): text is string => typeof text === 'string' && text.trim().length > 0);
}
