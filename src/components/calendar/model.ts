import { calendarEventRange } from "@/lib/calendar/event-range";
import { addLocalDays, startOfLocalDay } from "@/lib/calendar/grid";
import { getPinLockReason } from "@/lib/calendar/pins";
import {
    isOpenTaskStatus,
    type CalendarBlock,
    type CalendarTask,
    type CalendarWeekData,
} from "@/lib/calendar/types";
import type { TaskStatus } from "@/lib/xstate/task-machine";

export interface CalendarItem {
    key: string;
    title: string;
    status: TaskStatus;
    deadlineMs: number;
    deadlineIso: string;
    isRecurring: boolean;
    isEvent: boolean;
    isStrict: boolean;
    spanStartMs: number | null;
    eventEndMs: number;
    open: boolean;
    lockReason: string | null;
    canHaveBlocks: boolean;
    task: CalendarTask;
}

export function blockItemKey(block: CalendarBlock): string {
    return block.task_id ?? "";
}

export function taskToItem(task: CalendarTask, now: Date): CalendarItem {
    const open = isOpenTaskStatus(task.status);
    const range = calendarEventRange(task);
    return {
        key: task.id,
        title: task.title,
        status: task.status,
        deadlineMs: Date.parse(task.deadline),
        deadlineIso: task.deadline,
        isRecurring: Boolean(task.recurrence_rule_id),
        isEvent: true,
        isStrict: task.is_strict,
        spanStartMs: range?.startMs ?? null,
        eventEndMs: range?.endMs ?? Date.parse(task.deadline),
        open,
        lockReason: getPinLockReason(task, now),
        canHaveBlocks: open && !task.is_strict && Date.parse(task.deadline) > now.getTime(),
        task,
    };
}

export interface WeekModel {
    itemsByKey: Map<string, CalendarItem>;
    weekItems: CalendarItem[];
    blocks: CalendarBlock[];
    plannable: CalendarItem[];
}

export function buildWeekModel(data: CalendarWeekData, weekStart: Date, now: Date, rangeEnd?: Date): WeekModel {
    const weekStartMs = weekStart.getTime();
    const weekEndMs = (rangeEnd ?? addLocalDays(weekStart, 7)).getTime();
    const itemsByKey = new Map<string, CalendarItem>();
    const hidden = new Set<string>();

    for (const task of [...data.pickerTasks, ...data.tasks]) {
        if (task.status === "DELETED") { hidden.add(task.id); continue; }
        const item = taskToItem(task, now);
        if (!data.showPastTasks && !item.open) {
            hidden.add(item.key);
            continue;
        }
        itemsByKey.set(item.key, item);
    }

    const weekItems = [...itemsByKey.values()].filter(
        (item) => item.spanStartMs !== null && item.spanStartMs < weekEndMs && item.eventEndMs > weekStartMs
    );
    const blocks = data.blocks.filter((block) => {
        const key = blockItemKey(block);
        return !hidden.has(key) && itemsByKey.has(key);
    });
    // Legacy scheduled intervals keep their IDs and colors. Unscheduled records
    // use their canonical event range and the same calendar interaction surface.
    const scheduledKeys = new Set(blocks.map(blockItemKey));
    for (const item of weekItems) {
        if (scheduledKeys.has(item.key) || item.spanStartMs === null) continue;
        blocks.push({
            id: `event:${item.key}`,
            color: item.task?.event_color ?? null,
            task_id: item.task?.id ?? null,
            recurrence_rule_id: null,
            occurrence_deadline: null,
            start_at: new Date(item.spanStartMs).toISOString(),
            end_at: new Date(item.eventEndMs).toISOString(),
        });
    }
    const plannable = [...itemsByKey.values()]
        .filter((item) => item.canHaveBlocks && item.deadlineMs > now.getTime())
        .sort((a, b) => a.deadlineMs - b.deadlineMs || a.title.localeCompare(b.title));

    return { itemsByKey, weekItems, blocks, plannable };
}

export interface DaySegment {
    dayIndex: number;
    startMinutes: number;
    endMinutes: number;
}

export function splitIntoDaySegments(startMs: number, endMs: number, weekStart: Date): DaySegment[] {
    const segments: DaySegment[] = [];
    for (let dayIndex = 0; dayIndex < 7; dayIndex++) {
        const dayStart = addLocalDays(startOfLocalDay(weekStart), dayIndex);
        const dayEnd = addLocalDays(dayStart, 1);
        const segStart = Math.max(startMs, dayStart.getTime());
        const segEnd = Math.min(endMs, dayEnd.getTime());
        if (segEnd <= segStart) continue;
        const startDate = new Date(segStart);
        const startMinutes = startDate.getHours() * 60 + startDate.getMinutes();
        const endMinutes = segEnd >= dayEnd.getTime()
            ? 24 * 60
            : new Date(segEnd).getHours() * 60 + new Date(segEnd).getMinutes();
        segments.push({ dayIndex, startMinutes, endMinutes: Math.max(endMinutes, startMinutes + 1) });
    }
    return segments;
}
