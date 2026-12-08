import type { TaskStatus } from "@/lib/xstate/task-machine";

export interface CalendarTask {
    id: string;
    title: string;
    status: TaskStatus;
    deadline: string;
    event_start_at?: string | null;
    event_end_at?: string | null;
    event_color?: string | null;
    google_event_end_at?: string | null;
    postponed_at: string | null;
    is_strict: boolean;
    start_at: string | null;
    google_sync_for_task: boolean;
    google_event_start_at: string | null;
    recurrence_rule_id: string | null;
    recurrence_original_start_at?: string | null;
    recurrence_exception?: boolean;
    daily_rule_timezone: string | null;
}

export interface CalendarBlock {
    id: string;
    color: string | null;
    task_id: string | null;
    recurrence_rule_id: string | null;
    occurrence_deadline: string | null;
    start_at: string;
    end_at: string;
}

export interface CalendarWeekData {
    tasks: CalendarTask[];
    blocks: CalendarBlock[];
    pickerTasks: CalendarTask[];
    showPastTasks: boolean;
}

export type BlockTarget = { kind: "task"; taskId: string };

export function getEventStartIso(task: {
    event_start_at?: string | null;
    google_sync_for_task?: boolean | null;
    is_strict?: boolean | null;
    start_at?: string | null;
    google_event_start_at?: string | null;
}): string | null {
    if (task.event_start_at) return task.event_start_at;
    return (task.is_strict ? task.start_at : (task.google_event_start_at ?? task.start_at)) ?? null;
}

export function isOpenTaskStatus(status: string): boolean {
    return status === "ACTIVE" || status === "POSTPONED";
}
