import type { SupabaseClient } from "@supabase/supabase-js";
import { ensureEventOccurrences } from "@/lib/event-series";
import { validateEventRange } from "@/lib/calendar/event-range";
import { validateBlockRange } from "@/lib/calendar/grid";
import { BLOCK_COLORS } from "@/components/calendar/tints";
import {
    type BlockTarget,
    type CalendarBlock,
    type CalendarTask,
    type CalendarWeekData,
} from "@/lib/calendar/types";

const MAX_RANGE_MS = 370 * 24 * 60 * 60 * 1000;
const TASK_COLUMNS =
    "id, title, status, deadline, event_start_at, event_end_at, event_color, postponed_at, is_strict, start_at, google_sync_for_task, google_event_start_at, google_event_end_at, recurrence_rule_id, recurrence_original_start_at, recurrence_exception";
const BLOCK_COLUMNS = "id, task_id, recurrence_rule_id, occurrence_deadline, start_at, end_at, color";

type TaskRow = Omit<CalendarTask, "daily_rule_timezone">;

function parseIso(value: unknown): number {
    if (typeof value !== "string" || !value.trim()) return NaN;
    return Date.parse(value);
}

function normalizeBlock(row: CalendarBlock): CalendarBlock {
    return {
        ...row,
        start_at: new Date(row.start_at).toISOString(),
        end_at: new Date(row.end_at).toISOString(),
        occurrence_deadline: row.occurrence_deadline ? new Date(row.occurrence_deadline).toISOString() : null,
    };
}

// A year can exceed the Data API's per-request row cap. Read stable pages
// rather than silently dropping events after the first thousand records.
async function calendarPages(fetchPage: (from: number, to: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>): Promise<{ data: unknown[]; error: { message: string } | null }> {
    const data: unknown[] = [];
    const pageSize = 500;
    for (let page = 0; page < 100; page++) {
        const result = await fetchPage(page * pageSize, (page + 1) * pageSize - 1);
        if (result.error) return { data: [], error: result.error };
        data.push(...(result.data ?? []));
        if (!result.data || result.data.length < pageSize) return { data, error: null };
    }
    return { data: [], error: { message: "Too many events in this range. Choose a smaller calendar view." } };
}

export async function loadCalendarRange(db: SupabaseClient, userId: string, rangeStartIso: string, rangeEndIso: string): Promise<{ data?: CalendarWeekData; error?: string }> {

    const rangeStartMs = parseIso(rangeStartIso);
    const rangeEndMs = parseIso(rangeEndIso);
    if (!Number.isFinite(rangeStartMs) || !Number.isFinite(rangeEndMs) || rangeEndMs <= rangeStartMs || rangeEndMs - rangeStartMs > MAX_RANGE_MS) {
        return { error: "Invalid calendar range." };
    }
    const rangeStart = new Date(rangeStartMs).toISOString();
    const rangeEnd = new Date(rangeEndMs).toISOString();
    const prepareError = await ensureEventOccurrences(db, userId, new Date(rangeStartMs), new Date(rangeEndMs));
    if (prepareError) return { error: prepareError };
    const nowIso = new Date().toISOString();

    const [profileResult, tasksResult, blocksResult, pickerResult] = await Promise.all([
        db.from("profiles").select("show_past_tasks").eq("id", userId).maybeSingle(),
        calendarPages((from, to) => db.from("tasks").select(TASK_COLUMNS)
            .eq("user_id", userId)
            .neq("status", "DELETED")
            .lt("event_start_at", rangeEnd)
            .gt("event_end_at", rangeStart)
            .order("id", { ascending: true })
            .range(from, to)),
        calendarPages((from, to) => db.from("task_time_blocks").select(BLOCK_COLUMNS)
            .eq("user_id", userId)
            .lt("start_at", rangeEnd)
            .gt("end_at", rangeStart)
            .order("id", { ascending: true })
            .range(from, to)),
        db.from("tasks").select(TASK_COLUMNS)
            .eq("user_id", userId)
            .in("status", ["ACTIVE", "POSTPONED"])
            .gt("deadline", nowIso)
            .order("deadline", { ascending: true })
            .limit(300),

    ]);

    const firstError = [tasksResult, blocksResult, pickerResult].find((result) => result.error)?.error;
    if (firstError) return { error: firstError.message || "Could not load calendar." };

    const blocks = ((blocksResult.data as CalendarBlock[] | null) || []).map(normalizeBlock);
    const taskRows = new Map<string, TaskRow>();
    for (const row of (tasksResult.data as TaskRow[] | null) || []) taskRows.set(row.id, row);

    const missingTaskIds = [...new Set(blocks.map((block) => block.task_id).filter((id): id is string => Boolean(id) && !taskRows.has(id as string)))];
    if (missingTaskIds.length > 0) {
        const { data: extraTasks } = await db.from("tasks").select(TASK_COLUMNS).eq("user_id", userId).in("id", missingTaskIds);
        for (const row of (extraTasks as TaskRow[] | null) || []) taskRows.set(row.id, row);
    }

    const dailyTimezoneByRule = new Map<string, string>();
    const ruleIds = [...new Set([...taskRows.values(), ...((pickerResult.data as TaskRow[] | null) || [])].map((row) => row.recurrence_rule_id).filter((id): id is string => Boolean(id)))];
    if (ruleIds.length) {
        const { data: rules } = await db.from("recurrence_rules").select("id,rule_config,timezone").eq("user_id",userId).in("id",ruleIds);
        for (const rule of rules || []) if (rule.rule_config?.frequency === "DAILY") dailyTimezoneByRule.set(rule.id,rule.timezone || "UTC");
    }
    const withRuleInfo = (row: TaskRow): CalendarTask => ({
        ...row,
        deadline: new Date(row.deadline).toISOString(),
        daily_rule_timezone: row.recurrence_rule_id ? dailyTimezoneByRule.get(row.recurrence_rule_id) ?? null : null,
    });


    return {
        data: {
            tasks: [...taskRows.values()].map(withRuleInfo),
            blocks,
            pickerTasks: ((pickerResult.data as TaskRow[] | null) || []).map(withRuleInfo),
            showPastTasks: (profileResult.data as { show_past_tasks?: boolean | null } | null)?.show_past_tasks ?? true,
        },
    };
}

async function resolveTargetDeadline(
    db: SupabaseClient,
    userId: string,
    target: BlockTarget
): Promise<{ deadlineMs?: number; error?: string }> {
    const { data: task } = await db.from("tasks").select("id,status,deadline,is_strict").eq("id",target.taskId).eq("user_id",userId).maybeSingle();
    if (!task) return { error: "Event not found." };
    if (task.status !== "ACTIVE" && task.status !== "POSTPONED") return { error: "Only active events can be scheduled." };
    if (task.is_strict) return { error: "Strict events are locked." };
    return { deadlineMs: Date.parse(task.deadline) };
}

export async function createBlockForUser(
    db: SupabaseClient,
    userId: string,
    target: BlockTarget,
    startIso: string,
    endIso: string
): Promise<{ block?: CalendarBlock; error?: string }> {

    const resolved = await resolveTargetDeadline(db, userId, target);
    if (resolved.error || resolved.deadlineMs === undefined) return { error: resolved.error || "Task not found." };

    const startMs = parseIso(startIso);
    const endMs = parseIso(endIso);
    const rangeError = validateBlockRange(startMs, endMs, resolved.deadlineMs);
    if (rangeError) return { error: rangeError };

    const { data, error } = await db.from("task_time_blocks").insert({
        user_id: userId,
        task_id: target.taskId,
        recurrence_rule_id: null,
        occurrence_deadline: null,
        start_at: new Date(startMs).toISOString(),
        end_at: new Date(endMs).toISOString(),
    }).select(BLOCK_COLUMNS).single();
    if (error) return { error: error.message || "Could not create block." };
    return { block: normalizeBlock(data as CalendarBlock) };
}

export async function updateBlockForUser(
    db: SupabaseClient,
    userId: string,
    blockId: string,
    startIso: string,
    endIso: string
): Promise<{ block?: CalendarBlock; error?: string }> {

    const { data: existing } = await db.from("task_time_blocks").select(BLOCK_COLUMNS)
        .eq("id", blockId)
        .eq("user_id", userId)
        .maybeSingle();
    if (!existing) return { error: "Block not found." };

    if (!existing.task_id) return { error: "Reload this legacy interval before editing it." };
    const target: BlockTarget = { kind: "task", taskId: existing.task_id };
    const resolved = await resolveTargetDeadline(db, userId, target);
    if (resolved.error || resolved.deadlineMs === undefined) return { error: resolved.error || "Task not found." };

    const startMs = parseIso(startIso);
    const endMs = parseIso(endIso);
    const rangeError = validateBlockRange(startMs, endMs, resolved.deadlineMs);
    if (rangeError) return { error: rangeError };

    const { data, error } = await db.from("task_time_blocks")
        .update({ start_at: new Date(startMs).toISOString(), end_at: new Date(endMs).toISOString() })
        .eq("id", blockId)
        .eq("user_id", userId)
        .select(BLOCK_COLUMNS)
        .single();
    if (error) return { error: error.message || "Could not move block." };
    return { block: normalizeBlock(data as CalendarBlock) };
}

export async function deleteBlockForUser(db: SupabaseClient, userId: string, blockId: string): Promise<{ success?: true; error?: string }> {
    const { data, error } = await db.from("task_time_blocks")
        .delete()
        .eq("id", blockId)
        .eq("user_id", userId)
        .select("id");
    if (error) return { error: error.message || "Could not delete block." };
    if (!data || data.length === 0) return { error: "Block not found." };
    return { success: true };
}

export async function setBlockColorForUser(db: SupabaseClient, userId: string, blockId: string, color: string | null): Promise<{ block?: CalendarBlock; error?: string }> {
    if (color !== null && !BLOCK_COLORS.some((entry) => entry.name === color)) return { error: "Invalid color." };
    const { data, error } = await db.from("task_time_blocks").update({ color }).eq("id", blockId).eq("user_id", userId).select(BLOCK_COLUMNS).single();
    if (error || !data) return { error: error?.message || "Could not update color." };
    return { block: normalizeBlock(data as CalendarBlock) };
}

/** Change scheduling only; the accountability deadline and state stay intact. */
export async function updateEventRangeForUser(db: SupabaseClient, userId: string, eventId: string, startIso: string, endIso: string): Promise<{ error?: string }> {
    const startMs = parseIso(startIso);
    const endMs = parseIso(endIso);
    const rangeError = validateEventRange(startMs, endMs);
    if (rangeError) return { error: rangeError };
    const { data: event, error: readError } = await db.from("tasks").select("id,status,is_strict,deadline,event_end_at,google_sync_for_task")
        .eq("id", eventId).eq("user_id", userId).maybeSingle();
    if (readError || !event) return { error: readError?.message || "Event not found." };
    if (event.status !== "ACTIVE" && event.status !== "POSTPONED") return { error: "Only active events can be rescheduled." };
    if (event.is_strict) return { error: "Strict events are locked." };
    const limit = Math.max(Date.parse(event.deadline), Date.parse(event.event_end_at));
    if (endMs > limit) return { error: "Postpone the accountability deadline before moving this event later." };
    const times = { event_start_at: new Date(startMs).toISOString(), event_end_at: new Date(endMs).toISOString() };
    const values = event.google_sync_for_task ? { ...times, google_event_start_at: times.event_start_at, google_event_end_at: times.event_end_at } : times;
    const { data, error } = await db.from("tasks").update(values)
        .eq("id", eventId).eq("user_id", userId).eq("status", event.status).eq("deadline", event.deadline).eq("is_strict", false).select("id").maybeSingle();
    if (error || !data) return { error: error?.message || "The event changed. Refresh and try again." };
    return {};
}

export async function setEventColorForUser(db: SupabaseClient, userId: string, eventId: string, color: string | null): Promise<{ error?: string }> {
    if (color !== null && !BLOCK_COLORS.some((entry) => entry.name === color)) return { error: "Invalid color." };
    const { data, error } = await db.from("tasks").update({ event_color: color }).eq("id", eventId).eq("user_id", userId).select("id").maybeSingle();
    if (error || !data) return { error: error?.message || "Event not found." };
    return {};
}
