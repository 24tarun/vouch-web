export const DEFAULT_FUTURE_TASKS_HORIZON_DAYS = 10;
export const MIN_FUTURE_TASKS_HORIZON_DAYS = 2;
export const MAX_FUTURE_TASKS_HORIZON_DAYS = 365;

export interface FutureTaskVisibility {
  /** Master switch: when false, no future tasks are listed at all. */
  showFutureTasks: boolean;
  /** When set, future tasks due after this many days from today are hidden. */
  horizonDays: number | null;
}

export function readFutureTaskVisibility(profile: {
  show_future_tasks?: boolean | null;
  future_tasks_horizon_days?: number | null;
} | null | undefined): FutureTaskVisibility {
  return {
    showFutureTasks: profile?.show_future_tasks ?? true,
    horizonDays: profile?.future_tasks_horizon_days ?? null,
  };
}

export function clampHorizonDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_FUTURE_TASKS_HORIZON_DAYS;
  return Math.max(MIN_FUTURE_TASKS_HORIZON_DAYS, Math.min(MAX_FUTURE_TASKS_HORIZON_DAYS, Math.round(days)));
}

/**
 * Filters the dashboard's future bucket. A horizon of N days keeps tasks due
 * up to the end of the Nth day after today (local time).
 */
export function filterFutureTasks<T extends { deadline: string }>(
  tasks: T[],
  visibility: FutureTaskVisibility,
  now: Date = new Date(),
): T[] {
  if (!visibility.showFutureTasks) return [];
  if (visibility.horizonDays == null) return tasks;
  const cutoff = new Date(now);
  cutoff.setHours(0, 0, 0, 0);
  cutoff.setDate(cutoff.getDate() + visibility.horizonDays + 1);
  const cutoffMs = cutoff.getTime();
  return tasks.filter((task) => {
    const deadlineMs = Date.parse(task.deadline);
    return Number.isNaN(deadlineMs) || deadlineMs < cutoffMs;
  });
}
