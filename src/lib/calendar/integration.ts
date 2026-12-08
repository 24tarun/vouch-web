import { calendarEventRange } from "./event-range";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { isOpenTaskStatus, type BlockTarget, type CalendarWeekData } from "@/lib/calendar/types";

export function integrationDb(): SupabaseClient {
    return createAdminClient() as unknown as SupabaseClient;
}

const iso = z.iso.datetime({ offset: true });

export const blockTimesSchema = z.object({ start_at: iso, end_at: iso });

export const createBlockSchema = blockTimesSchema.extend({ task_id: z.uuid() });
export function toBlockTarget(body: z.infer<typeof createBlockSchema>): BlockTarget {
    return { kind: "task", taskId: body.task_id };
}

export function serializeCalendar(data: CalendarWeekData, range: { from: string; to: string }, timezone: string | null) {
    const tasksById = new Map([...data.tasks, ...data.pickerTasks].map((task) => [task.id, task]));
    const fromMs = Date.parse(range.from);
    const toMs = Date.parse(range.to);
    const now = Date.now();

    return {
        schema_version: 1,
        range,
        timezone,
        events: data.tasks.flatMap((task) => {
            const event = calendarEventRange(task);
            if (!event || event.startMs >= toMs || event.endMs <= fromMs) return [];
            return [{ id: task.id, title: task.title, status: task.status, start_at: new Date(event.startMs).toISOString(), end_at: new Date(event.endMs).toISOString(), accountability_deadline: task.deadline }];
        }),
        deadlines: data.tasks
            .filter((task) => Date.parse(task.deadline) >= fromMs && Date.parse(task.deadline) < toMs)
            .map((task) => ({
                task_id: task.id,
                title: task.title,
                status: task.status,
                deadline: task.deadline,
                open: isOpenTaskStatus(task.status),
                is_event: true,
                repeating: Boolean(task.recurrence_rule_id),
            })),
        blocks: data.blocks.map((block) => {
            const task = block.task_id ? tasksById.get(block.task_id) : undefined;
            return {
                id: block.id,
                title: task?.title ?? null,
                status: task?.status ?? null,
                start_at: block.start_at,
                end_at: block.end_at,
                task_id: block.task_id,
                rule_id: block.recurrence_rule_id,
                occurrence_deadline: block.occurrence_deadline,
            };
        }),
        plannable: [
            ...data.pickerTasks
                .filter((task) => !task.is_strict && Date.parse(task.deadline) > now)
                .map((task) => ({ task_id: task.id, title: task.title, deadline: task.deadline })),

        ].sort((a, b) => Date.parse(a.deadline) - Date.parse(b.deadline)),
    };
}
