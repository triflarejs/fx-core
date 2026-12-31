/**
 * Optional compile timing collection.
 *
 * Timings are diagnostic data. They never enter project JSON, archives,
 * manifests, or cache keys.
 */

export interface CompileTimingEvent {
  stage: string;
  durationMs: number;
  target?: string;
}

export type CompileTimingListener = (event: CompileTimingEvent) => void;

export interface CompileTimingTarget {
  name: string;
  stages: Record<string, number>;
  totalMs: number;
}

export interface CompileTimings {
  stages: Record<string, number>;
  targets: CompileTimingTarget[];
  totalMs: number;
}

export type CompileTimingOption = boolean | CompileTimingListener;

/** High-resolution clock available in Node and browsers. */
export function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export class TimingCollector {
  private stages = new Map<string, number>();
  private targets = new Map<string, { stages: Map<string, number>; totalMs: number }>();
  private listener: CompileTimingListener | null;

  constructor(listener: CompileTimingListener | null = null) {
    this.listener = listener;
  }

  add(stage: string, durationMs: number, target?: string): void {
    const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
    this.stages.set(stage, (this.stages.get(stage) ?? 0) + safeDuration);
    if (target) {
      let entry = this.targets.get(target);
      if (!entry) {
        entry = { stages: new Map(), totalMs: 0 };
        this.targets.set(target, entry);
      }
      entry.stages.set(stage, (entry.stages.get(stage) ?? 0) + safeDuration);
      entry.totalMs += safeDuration;
    }
    if (this.listener) {
      try {
        this.listener({
          stage,
          durationMs: roundMs(safeDuration),
          ...(target ? { target } : {}),
        });
      } catch {
        // Diagnostics must never break a compile.
      }
    }
  }

  time<T>(stage: string, run: () => T, target?: string): T {
    const start = nowMs();
    try {
      return run();
    } finally {
      this.add(stage, nowMs() - start, target);
    }
  }

  report(): CompileTimings {
    const stages: Record<string, number> = {};
    for (const [stage, duration] of this.stages) stages[stage] = roundMs(duration);
    const targets: CompileTimingTarget[] = [...this.targets.entries()].map(([name, entry]) => {
      const targetStages: Record<string, number> = {};
      for (const [stage, duration] of entry.stages) targetStages[stage] = roundMs(duration);
      return { name, stages: targetStages, totalMs: roundMs(entry.totalMs) };
    });
    let totalMs = 0;
    for (const value of this.stages.values()) totalMs += value;
    return { stages, targets, totalMs: roundMs(totalMs) };
  }
}

/** Build a collector only when timing was requested. */
export function createTimingCollector(option: CompileTimingOption | undefined): TimingCollector | null {
  if (!option) return null;
  if (typeof option === 'function') return new TimingCollector(option);
  return option === true ? new TimingCollector() : null;
}
