import { defaultClock, type ClockPort, type TimerHandle } from './ports.js';
import type { BudgetSpec } from './types.js';

export interface CheckpointerOpts {
  clock?: ClockPort;
  deadline?: number;
  checkpointMs: number;
  stallMs: number;
  silenceKillMs: number;
  budget: BudgetSpec;
  getDiffHash: () => string;
  getLastEventTs: () => number;
  onKill: (reason: 'timeout' | 'no-progress', diagnosis: string) => void;
}

export class Checkpointer {
  private readonly opts: CheckpointerOpts;
  private readonly clock: ClockPort;
  private timer: TimerHandle | null = null;
  private deadline = 0;
  private prevHash: string | undefined;
  private noProgressCount = 0;
  private hashHistory: string[] = [];
  private oscillationCount = 0;
  private killed = false;

  constructor(opts: CheckpointerOpts) {
    this.opts = opts;
    this.clock = opts.clock ?? defaultClock;
  }

  private resetProgress(): void {
    this.prevHash = undefined;
    this.noProgressCount = 0;
    this.hashHistory = [];
    this.oscillationCount = 0;
  }

  start(): void {
    this.stop();
    this.resetProgress();
    this.killed = false;
    this.deadline = this.opts.deadline ?? this.clock.now() + this.opts.budget.wallClockMs;
    this.schedule();
  }

  private schedule(): void {
    const remaining = Math.max(0, this.deadline - this.clock.now());
    this.timer = this.clock.setTimeout(
      () => {
        this.tick();
        if (this.timer !== null && !this.killed) this.schedule();
      },
      Math.min(this.opts.checkpointMs, remaining),
    );
    this.timer.unref?.();
  }

  private tick(): void {
    const { budget, stallMs, silenceKillMs, getDiffHash, getLastEventTs, onKill } = this.opts;

    const now = this.clock.now();
    const elapsed = now - (this.deadline - budget.wallClockMs);

    if (now >= this.deadline) {
      this.fireKill(onKill, 'timeout', `wall-clock budget ${budget.wallClockMs}ms exceeded (elapsed ${elapsed}ms)`);
      return;
    }

    const silence = now - getLastEventTs();
    if (silence > silenceKillMs) {
      const silenceSec = Math.round(silence / 1000);
      const limitSec = Math.round(silenceKillMs / 1000);
      this.fireKill(onKill, 'no-progress', `worker produced no output for ${silenceSec}s (silence limit ${limitSec}s)`);
      return;
    }

    const hash = getDiffHash();
    if (hash.startsWith('err:')) {
      this.resetProgress();
      return;
    }
    const stale = silence > stallMs;
    if (hash === this.prevHash && stale) {
      this.noProgressCount++;
    } else {
      this.noProgressCount = 0;
    }

    if (hash !== this.prevHash && this.hashHistory.includes(hash)) {
      this.oscillationCount++;
    }
    this.hashHistory.push(hash);
    if (this.hashHistory.length > 8) this.hashHistory.shift();
    this.prevHash = hash;

    if (this.noProgressCount >= 2) {
      this.fireKill(
        onKill,
        'no-progress',
        `worktree diff unchanged for ${this.noProgressCount} consecutive checkpoints ` +
          `and no worker output for >${stallMs}ms`,
      );
      return;
    }
    if (this.oscillationCount >= 2) {
      this.fireKill(
        onKill,
        'no-progress',
        'worktree diff is oscillating between previously seen states (cycle detected) - ' +
          'the worker is undoing its own work',
      );
    }
  }

  stop(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private fireKill(onKill: CheckpointerOpts['onKill'], reason: 'timeout' | 'no-progress', diagnosis: string): void {
    if (this.killed) return;
    this.killed = true;
    this.stop();
    onKill(reason, diagnosis);
  }
}
